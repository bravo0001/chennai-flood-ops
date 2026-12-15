from __future__ import annotations

import json
import math
import time
from typing import Any, Optional

import numpy as np
from scipy.spatial import cKDTree

EARTH_RADIUS_M = 6371000.0
DEG_TO_RAD = math.pi / 180.0
METERS_PER_DEG_LAT = 111320.0


def _haversine_vec_m(lat0: float, lon0: float, lats: np.ndarray, lons: np.ndarray) -> np.ndarray:
    """Vectorized Haversine distance in meters from (lat0, lon0) to arrays (lats, lons)."""
    lat0_r = lat0 * DEG_TO_RAD
    lon0_r = lon0 * DEG_TO_RAD
    lats_r = lats * DEG_TO_RAD
    lons_r = lons * DEG_TO_RAD
    dlat = lats_r - lat0_r
    dlon = lons_r - lon0_r
    a = np.sin(dlat * 0.5) ** 2 + math.cos(lat0_r) * np.cos(lats_r) * (np.sin(dlon * 0.5) ** 2)
    return 2.0 * EARTH_RADIUS_M * np.arcsin(np.minimum(1.0, np.sqrt(a)))


def _haversine_scalar_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    lat1_r = lat1 * DEG_TO_RAD
    lat2_r = lat2 * DEG_TO_RAD
    dlat = lat2_r - lat1_r
    dlon = (lon2 - lon1) * DEG_TO_RAD
    a = math.sin(dlat * 0.5) ** 2 + math.cos(lat1_r) * math.cos(lat2_r) * (math.sin(dlon * 0.5) ** 2)
    return 2.0 * EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(a)))


class SpatialAssetIndex:
    """In-memory cKDTree spatial index for 223k+ manholes and 1,224 healthcare facilities."""

    def __init__(
        self,
        manhole_mgr: Any,
        hospitals_geojson_path: str = "chennai_hospitals.geojson",
        road_spatial_index: Any = None,
        ref_lat: float = 13.0827,
        ref_lon: float = 80.2707,
    ) -> None:
        self.ref_lat = ref_lat
        self.ref_lon = ref_lon
        self.meters_per_deg_lon = METERS_PER_DEG_LAT * math.cos(math.radians(ref_lat))

        # 1. Manhole cKDTree built directly over ManholeManager's compact arrays
        self._mh_lats = np.asarray(manhole_mgr._lats, dtype=np.float64)
        self._mh_lons = np.asarray(manhole_mgr._lons, dtype=np.float64)
        self._mh_elevs = np.asarray(manhole_mgr._elevs, dtype=np.float32)
        self._mh_street_ids = manhole_mgr._street_ids
        self._mh_street_pool = manhole_mgr._street_pool
        self._mh_count = int(manhole_mgr._count)
        self._mh_tree = (
            cKDTree(self._to_xy(self._mh_lats, self._mh_lons))
            if self._mh_count > 0
            else None
        )

        # 2. Healthcare facilities cKDTree + one-time nearest-road linkage for live flood status
        self._h_ids: list[str] = []
        self._h_names: list[str] = []
        self._h_types: list[str] = []
        h_lats_list: list[float] = []
        h_lons_list: list[float] = []

        with open(hospitals_geojson_path, "r", encoding="utf-8") as f:
            hdata = json.load(f)

        for i, feat in enumerate(hdata.get("features", [])):
            coords = (feat.get("geometry") or {}).get("coordinates") or []
            if len(coords) < 2:
                continue
            props = feat.get("properties") or {}
            self._h_ids.append(f"HOSP-{i + 1:04d}")
            self._h_names.append(str(props.get("name") or "Healthcare Facility"))
            self._h_types.append(str(props.get("type") or "hospital"))
            h_lons_list.append(float(coords[0]))
            h_lats_list.append(float(coords[1]))

        self._h_lats = np.asarray(h_lats_list, dtype=np.float64)
        self._h_lons = np.asarray(h_lons_list, dtype=np.float64)
        self._h_count = len(self._h_ids)
        self._h_xy = self._to_xy(self._h_lats, self._h_lons) if self._h_count > 0 else np.empty((0, 2))
        self._h_tree = cKDTree(self._h_xy) if self._h_count > 0 else None

        # Precompute nearest road index for each hospital using a temporary road tree (freed right after)
        self._h_road_idx = np.full(self._h_count, -1, dtype=np.int32)
        src_lats = self._mh_lats
        src_lons = self._mh_lons
        if road_spatial_index is not None and road_spatial_index.count > 0:
            r_lats = np.asarray(road_spatial_index.mid_lats, dtype=np.float64)
            r_lons = np.asarray(road_spatial_index.mid_lons, dtype=np.float64)
            src_lats, src_lons = r_lats, r_lons
            if self._h_count > 0:
                tmp_road_tree = cKDTree(self._to_xy(r_lats, r_lons))
                dists, idxs = tmp_road_tree.query(self._h_xy, k=1)
                self._h_road_idx = np.where(dists <= 450.0, idxs, -1).astype(np.int32)
                del tmp_road_tree

        self.service_polygon, self.service_bounds = self._build_service_geofence(src_lats, src_lons)

    @staticmethod
    def _build_service_geofence(lats: np.ndarray, lons: np.ndarray) -> tuple[list[list[float]], dict[str, float]]:
        """48-sector perimeter polygon hugging the Chennai road coastline (excluding sea)."""
        if len(lats) == 0:
            poly = [[12.898, 80.118], [13.182, 80.118], [13.182, 80.316], [12.898, 80.316]]
            return poly, {"min_lat": 12.898, "max_lat": 13.182, "min_lon": 80.118, "max_lon": 80.316}

        clat, clon = float(np.mean(lats)), float(np.mean(lons))
        angs = np.arctan2(lats - clat, lons - clon)
        dists = np.hypot(lats - clat, lons - clon)
        n_sec = 48
        poly: list[list[float]] = []
        for k in range(n_sec):
            a0 = -math.pi + (2.0 * math.pi * k) / n_sec
            a1 = -math.pi + (2.0 * math.pi * (k + 1)) / n_sec
            mask = (angs >= a0) & (angs < a1)
            if np.any(mask):
                sub_d = dists[mask]
                idx = int(np.argmax(sub_d))
                plat = float(lats[mask][idx])
                plon = float(lons[mask][idx])
                d = float(sub_d[idx])
                scale = (d + 0.0025) / d if d > 0 else 1.0
                poly.append([round(clat + (plat - clat) * scale, 5), round(clon + (plon - clon) * scale, 5)])

        bounds = {
            "min_lat": round(min(p[0] for p in poly), 5),
            "max_lat": round(max(p[0] for p in poly), 5),
            "min_lon": round(min(p[1] for p in poly), 5),
            "max_lon": round(max(p[1] for p in poly), 5),
        }
        return poly, bounds

    def is_in_service_area(self, lat: float, lon: float) -> bool:
        """Ray-casting check restricting navigation & pins to Chennai land (excluding sea)."""
        b = self.service_bounds
        if lat < b["min_lat"] or lat > b["max_lat"] or lon < b["min_lon"] or lon > b["max_lon"]:
            return False
        poly = self.service_polygon
        n = len(poly)
        inside = False
        j = n - 1
        for i in range(n):
            yi, xi = poly[i][0], poly[i][1]
            yj, xj = poly[j][0], poly[j][1]
            if ((yi > lat) != (yj > lat)) and (
                lon < (xj - xi) * (lat - yi) / ((yj - yi) if abs(yj - yi) > 1e-12 else 1e-12) + xi
            ):
                inside = not inside
            j = i
        return inside

    def _to_xy(self, lats: np.ndarray, lons: np.ndarray) -> np.ndarray:
        x = (lons - self.ref_lon) * self.meters_per_deg_lon
        y = (lats - self.ref_lat) * METERS_PER_DEG_LAT
        return np.column_stack((x, y))

    def _point_xy(self, lat: float, lon: float) -> list[float]:
        return [
            (lon - self.ref_lon) * self.meters_per_deg_lon,
            (lat - self.ref_lat) * METERS_PER_DEG_LAT,
        ]

    def _hospital_access_status(
        self,
        hosp_idx: int,
        road_depths: Any,
        blocked_coords: list[list[float]],
    ) -> tuple[str, float]:
        depth_cm = 0.0
        r_idx = int(self._h_road_idx[hosp_idx])
        if road_depths is not None and 0 <= r_idx < len(road_depths):
            depth_cm = round(float(road_depths[r_idx]), 1)

        if blocked_coords:
            hx = float(self._h_xy[hosp_idx, 0])
            hy = float(self._h_xy[hosp_idx, 1])
            for bx, by in blocked_coords:
                dx = bx - hx
                dy = by - hy
                if dx * dx + dy * dy <= 14400.0:  # 120m radius
                    return "Blocked", max(depth_cm, 8.0)

        if depth_cm > 7.0:
            return "Blocked", depth_cm
        if depth_cm >= 1.5:
            return "Caution", depth_cm
        return "Clear", depth_cm

    def query_nearby_assets(
        self,
        lat: float,
        lon: float,
        radius_m: float = 2000.0,
        manhole_mgr: Any = None,
        road_depths: Any = None,
        limit_manholes: Optional[int] = 800,
    ) -> dict[str, Any]:
        """Return only manholes and healthcare facilities within radius_m sorted by distance (< 5 ms)."""
        t0 = time.perf_counter()
        if not self.is_in_service_area(lat, lon):
            return {
                "center": {"lat": round(lat, 6), "lon": round(lon, 6)},
                "radius_m": round(float(radius_m), 1),
                "in_service_area": False,
                "query_ms": round((time.perf_counter() - t0) * 1000.0, 2),
                "manholes": [],
                "hospitals": [],
                "counts": {
                    "manholes": 0,
                    "total_manholes_in_radius": 0,
                    "hospitals": 0,
                    "blocked_manholes": 0,
                },
            }
        radius_m = max(50.0, min(float(radius_m), 15000.0))
        q_xy = self._point_xy(lat, lon)
        search_r = radius_m * 1.02

        removed_ids = manhole_mgr.removed_manholes if manhole_mgr is not None else set()
        blocked_ids = manhole_mgr._blocked_ids if manhole_mgr is not None else set()
        incidents = manhole_mgr.incidents if manhole_mgr is not None else {}

        # Precompute XY of active blocked manholes once for hospital entry-risk check
        blocked_coords: list[list[float]] = []
        if manhole_mgr is not None and blocked_ids:
            for bid in blocked_ids:
                if bid in manhole_mgr.custom_manholes:
                    cm = manhole_mgr.custom_manholes[bid]
                    blocked_coords.append(self._point_xy(cm["lat"], cm["lon"]))
                else:
                    idx = manhole_mgr._idx_from_id(bid)
                    if idx is not None:
                        blocked_coords.append(
                            self._point_xy(float(self._mh_lats[idx]), float(self._mh_lons[idx]))
                        )

        # --- 1. Healthcare Facilities within radius_m ---
        hospitals: list[dict[str, Any]] = []
        if self._h_tree is not None:
            cand_h = self._h_tree.query_ball_point(q_xy, search_r)
            if cand_h:
                cand_arr = np.asarray(cand_h, dtype=np.int32)
                d_m = _haversine_vec_m(lat, lon, self._h_lats[cand_arr], self._h_lons[cand_arr])
                mask = d_m <= radius_m
                if np.any(mask):
                    valid_idx = cand_arr[mask]
                    valid_d = d_m[mask]
                    order = np.argsort(valid_d)
                    sorted_idx = valid_idx[order].tolist()
                    sorted_d = np.round(valid_d[order], 1).tolist()
                    sorted_dkm = np.round(valid_d[order] / 1000.0, 2).tolist()
                    sorted_lats = np.round(self._h_lats[valid_idx[order]], 6).tolist()
                    sorted_lons = np.round(self._h_lons[valid_idx[order]], 6).tolist()
                    h_names = self._h_names
                    h_types = self._h_types
                    h_ids = self._h_ids
                    for hi, dist_val, dist_km, h_lat, h_lon in zip(
                        sorted_idx, sorted_d, sorted_dkm, sorted_lats, sorted_lons
                    ):
                        status, depth_cm = self._hospital_access_status(
                            hi, road_depths, blocked_coords
                        )
                        hospitals.append(
                            {
                                "id": h_ids[hi],
                                "name": h_names[hi],
                                "type": h_types[hi],
                                "lat": h_lat,
                                "lon": h_lon,
                                "dist_m": dist_val,
                                "dist_km": dist_km,
                                "access_status": status,
                                "nearby_depth_cm": depth_cm,
                            }
                        )

        # --- 2. Manholes / Inlets within radius_m (O(N) argpartition for nearest cap + ALL blocked) ---
        manholes: list[dict[str, Any]] = []
        total_in_radius = 0
        blocked_count = 0
        included_blocked_ids: set[str] = set()

        if self._mh_tree is not None and limit_manholes != 0:
            cand_m = self._mh_tree.query_ball_point(q_xy, search_r)
            if cand_m:
                cand_arr = np.asarray(cand_m, dtype=np.int32)
                d_m = _haversine_vec_m(lat, lon, self._mh_lats[cand_arr], self._mh_lons[cand_arr])
                mask = d_m <= radius_m
                if np.any(mask):
                    valid_idx = cand_arr[mask]
                    valid_d = d_m[mask]
                    total_in_radius = int(len(valid_idx))

                    if limit_manholes is not None and total_in_radius > limit_manholes:
                        part = np.argpartition(valid_d, limit_manholes - 1)[:limit_manholes]
                        sub_order = part[np.argsort(valid_d[part])]
                    else:
                        sub_order = np.argsort(valid_d)

                    sel_idx = valid_idx[sub_order]
                    sel_idx_list = sel_idx.tolist()
                    sel_d_list = np.round(valid_d[sub_order], 1).tolist()
                    sel_lats = np.round(self._mh_lats[sel_idx], 6).tolist()
                    sel_lons = np.round(self._mh_lons[sel_idx], 6).tolist()
                    sel_elevs = np.round(self._mh_elevs[sel_idx].astype(np.float64), 1).tolist()
                    street_ids = self._mh_street_ids
                    street_pool = self._mh_street_pool

                    for mi, dm, mlat, mlon, melev in zip(
                        sel_idx_list, sel_d_list, sel_lats, sel_lons, sel_elevs
                    ):
                        mh_id = f"GCC-MH-{1001 + mi}"
                        if mh_id in removed_ids:
                            continue
                        is_blk = mh_id in blocked_ids
                        if is_blk:
                            blocked_count += 1
                            included_blocked_ids.add(mh_id)
                        item = {
                            "id": mh_id,
                            "lat": mlat,
                            "lon": mlon,
                            "dist_m": dm,
                            "status": "BLOCKED" if is_blk else "CLEAN",
                            "street": street_pool[street_ids[mi]],
                            "elevation_msl": melev,
                        }
                        if is_blk and mh_id in incidents:
                            item["report_notes"] = incidents[mh_id].get("notes", "")
                        manholes.append(item)

        # Ensure any blocked municipal manholes within radius_m beyond cap are still included
        if manhole_mgr is not None and blocked_ids and limit_manholes != 0:
            appended_blk = False
            for bid in blocked_ids:
                if bid in included_blocked_ids or bid in removed_ids or bid in manhole_mgr.custom_manholes:
                    continue
                idx = manhole_mgr._idx_from_id(bid)
                if idx is None:
                    continue
                mlat = float(self._mh_lats[idx])
                mlon = float(self._mh_lons[idx])
                d_val = _haversine_scalar_m(lat, lon, mlat, mlon)
                if d_val <= radius_m:
                    blocked_count += 1
                    included_blocked_ids.add(bid)
                    manholes.append(
                        {
                            "id": bid,
                            "lat": round(mlat, 6),
                            "lon": round(mlon, 6),
                            "dist_m": round(d_val, 1),
                            "status": "BLOCKED",
                            "street": self._mh_street_pool[self._mh_street_ids[idx]],
                            "elevation_msl": round(float(self._mh_elevs[idx]), 1),
                            "report_notes": incidents.get(bid, {}).get("notes", ""),
                        }
                    )
                    appended_blk = True
            if appended_blk:
                manholes.sort(key=lambda x: x["dist_m"])

        # Merge custom added manholes within radius_m
        if manhole_mgr is not None and manhole_mgr.custom_manholes and limit_manholes != 0:
            merged_custom = False
            for cm in manhole_mgr.custom_manholes.values():
                d_val = _haversine_scalar_m(lat, lon, float(cm["lat"]), float(cm["lon"]))
                if d_val <= radius_m:
                    is_blk = cm["id"] in blocked_ids or cm.get("status") == "BLOCKED"
                    if is_blk:
                        blocked_count += 1
                    manholes.append(
                        {
                            "id": cm["id"],
                            "lat": round(float(cm["lat"]), 6),
                            "lon": round(float(cm["lon"]), 6),
                            "dist_m": round(d_val, 1),
                            "status": "BLOCKED" if is_blk else "CLEAN",
                            "street": cm.get("street", "Custom Municipal Inlet"),
                            "elevation_msl": round(float(cm.get("elevation_msl", 4.0)), 1),
                            "is_custom": True,
                        }
                    )
                    total_in_radius += 1
                    merged_custom = True
            if merged_custom:
                manholes.sort(key=lambda x: x["dist_m"])

        query_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        return {
            "center": {"lat": round(lat, 6), "lon": round(lon, 6)},
            "radius_m": round(radius_m, 1),
            "in_service_area": True,
            "query_ms": query_ms,
            "manholes": manholes,
            "hospitals": hospitals,
            "counts": {
                "manholes": len(manholes),
                "total_manholes_in_radius": total_in_radius,
                "hospitals": len(hospitals),
                "blocked_manholes": blocked_count,
            },
        }

    def query_route_corridor(
        self,
        route_coords_lonlat: list[list[float]],
        end_lat: float,
        end_lon: float,
        buffer_m: float = 500.0,
        dest_radius_m: float = 1500.0,
        manhole_mgr: Any = None,
        road_depths: Any = None,
    ) -> dict[str, Any]:
        """Return blocked manholes within buffer_m of the route polyline & hospitals near destination."""
        t0 = time.perf_counter()
        dest_res = self.query_nearby_assets(
            end_lat,
            end_lon,
            radius_m=dest_radius_m,
            manhole_mgr=manhole_mgr,
            road_depths=road_depths,
            limit_manholes=0,
        )
        dest_hospitals = dest_res["hospitals"]

        blocked_along_route: list[dict[str, Any]] = []
        if manhole_mgr is not None and manhole_mgr._blocked_ids and route_coords_lonlat:
            # Sample route vertices so distance checks stay sub-millisecond even on long paths
            step = max(1, len(route_coords_lonlat) // 160)
            sampled = route_coords_lonlat[::step]
            if sampled[-1] != route_coords_lonlat[-1]:
                sampled.append(route_coords_lonlat[-1])
            r_lons = np.asarray([pt[0] for pt in sampled], dtype=np.float64)
            r_lats = np.asarray([pt[1] for pt in sampled], dtype=np.float64)
            route_xy = self._to_xy(r_lats, r_lons)
            buf_sq = buffer_m * buffer_m

            for mh_id in manhole_mgr._blocked_ids:
                if mh_id in manhole_mgr.custom_manholes:
                    cm = manhole_mgr.custom_manholes[mh_id]
                    m_lat, m_lon = float(cm["lat"]), float(cm["lon"])
                    street = cm.get("street", "Custom Municipal Inlet")
                    elev = float(cm.get("elevation_msl", 4.0))
                else:
                    idx = manhole_mgr._idx_from_id(mh_id)
                    if idx is None:
                        continue
                    m_lat = float(self._mh_lats[idx])
                    m_lon = float(self._mh_lons[idx])
                    street = self._mh_street_pool[self._mh_street_ids[idx]]
                    elev = float(self._mh_elevs[idx])

                m_xy = np.asarray(self._point_xy(m_lat, m_lon), dtype=np.float64)
                min_d2 = float(np.min(np.sum((route_xy - m_xy) ** 2, axis=1)))
                if min_d2 <= buf_sq:
                    inc = manhole_mgr.incidents.get(mh_id, {})
                    blocked_along_route.append(
                        {
                            "id": mh_id,
                            "lat": round(m_lat, 6),
                            "lon": round(m_lon, 6),
                            "dist_to_route_m": round(math.sqrt(min_d2), 1),
                            "status": "BLOCKED",
                            "street": street,
                            "elevation_msl": round(elev, 1),
                            "report_notes": inc.get("notes", ""),
                        }
                    )
            blocked_along_route.sort(key=lambda x: x["dist_to_route_m"])

        return {
            "buffer_m": buffer_m,
            "dest_radius_m": dest_radius_m,
            "query_ms": round((time.perf_counter() - t0) * 1000.0, 2),
            "blocked_manholes": blocked_along_route,
            "destination_hospitals": dest_hospitals,
        }
