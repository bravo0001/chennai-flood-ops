"""Fast cached loader & vectorized aggregator for GCC 200 Wards (data/chennai_wards.geojson)."""
from __future__ import annotations

import json
import os
from typing import Any

import numpy as np

WARDS_GEOJSON_PATH = os.path.join("data", "chennai_wards.geojson")
WARD_ASSIGNMENTS_PATH = os.path.join("data", "ward_assignments.npz")


class GccWardsIndex:
    """In-memory index mapping 74k road midpoints & 223k manholes to GCC Ward IDs (1..200)."""

    def __init__(
        self,
        geojson_bytes: bytes,
        wards_meta: dict[int, dict[str, Any]],
        road_ward_ids: np.ndarray,
        manhole_ward_ids: np.ndarray,
    ) -> None:
        self.geojson_bytes = geojson_bytes
        self.wards_meta = wards_meta
        self.road_ward_ids = np.asarray(road_ward_ids, dtype=np.uint16)
        self.manhole_ward_ids = np.asarray(manhole_ward_ids, dtype=np.uint16)
        self.max_ward_id = max(wards_meta.keys()) if wards_meta else 200
        # Precompute road counts per ward once using bincount
        if len(self.road_ward_ids):
            self._road_counts = np.bincount(self.road_ward_ids, minlength=self.max_ward_id + 1)
        else:
            self._road_counts = np.zeros(self.max_ward_id + 1, dtype=np.int64)

    @classmethod
    def build_assignments_from_arrays(
        cls,
        wards_geojson_path: str,
        road_lats: np.ndarray,
        road_lons: np.ndarray,
        mh_lats: np.ndarray,
        mh_lons: np.ndarray,
        out_npz_path: str = WARD_ASSIGNMENTS_PATH,
    ) -> tuple[np.ndarray, np.ndarray]:
        """Vectorized Shapely 2.x STRtree point-in-polygon assignment for roads & manholes."""
        from shapely import points as shp_points
        from shapely.geometry import shape
        from shapely.strtree import STRtree

        with open(wards_geojson_path, "r", encoding="utf-8") as f:
            wdata = json.load(f)

        feats = wdata.get("features") or []
        geoms = [shape(feat["geometry"]) for feat in feats]
        w_ids = [int(feat["properties"]["ward_id"]) for feat in feats]
        tree = STRtree(geoms)

        def _match_points(lats: np.ndarray, lons: np.ndarray) -> np.ndarray:
            n = len(lats)
            assigned = np.zeros(n, dtype=np.uint16)
            if n == 0 or not geoms:
                return assigned
            pts = shp_points(np.asarray(lons, dtype=np.float64), np.asarray(lats, dtype=np.float64))
            pt_idxs, poly_idxs = tree.query(pts, predicate="intersects")
            for p_i, g_i in zip(pt_idxs.tolist(), poly_idxs.tolist()):
                if assigned[p_i] == 0:
                    assigned[p_i] = w_ids[g_i]
            return assigned

        road_w = _match_points(road_lats, road_lons)
        mh_w = _match_points(mh_lats, mh_lons)

        os.makedirs(os.path.dirname(out_npz_path), exist_ok=True)
        tmp = out_npz_path + ".tmp.npz"
        np.savez_compressed(tmp, road_ward_ids=road_w, manhole_ward_ids=mh_w)
        os.replace(tmp, out_npz_path)
        return road_w, mh_w

    @classmethod
    def load_or_build(
        cls,
        road_spatial_index: Any,
        manhole_mgr: Any,
        wards_geojson_path: str = WARDS_GEOJSON_PATH,
        assignments_path: str = WARD_ASSIGNMENTS_PATH,
    ) -> "GccWardsIndex":
        if not os.path.exists(wards_geojson_path):
            return cls(b'{"type":"FeatureCollection","features":[]}', {}, np.empty(0, dtype=np.uint16), np.empty(0, dtype=np.uint16))

        with open(wards_geojson_path, "rb") as f:
            raw_bytes = f.read()
        wdata = json.loads(raw_bytes.decode("utf-8"))
        wards_meta: dict[int, dict[str, Any]] = {}
        for feat in wdata.get("features") or []:
            p = feat.get("properties") or {}
            wid = int(p["ward_id"])
            wards_meta[wid] = {
                "ward_id": wid,
                "ward_name": str(p.get("ward_name") or f"Ward {wid}"),
                "zone_id": int(p.get("zone_id") or 0),
                "zone_name": str(p.get("zone_name") or "Chennai"),
            }

        need_build = True
        if os.path.exists(assignments_path):
            npz = np.load(assignments_path)
            road_w = npz["road_ward_ids"]
            mh_w = npz["manhole_ward_ids"]
            if len(road_w) == road_spatial_index.count and len(mh_w) == manhole_mgr._count:
                need_build = False

        if need_build:
            try:
                road_lats = np.asarray(road_spatial_index.mid_lats, dtype=np.float64)
                road_lons = np.asarray(road_spatial_index.mid_lons, dtype=np.float64)
                mh_lats = np.asarray(manhole_mgr._lats, dtype=np.float64)
                mh_lons = np.asarray(manhole_mgr._lons, dtype=np.float64)
                road_w, mh_w = cls.build_assignments_from_arrays(
                    wards_geojson_path, road_lats, road_lons, mh_lats, mh_lons, assignments_path
                )
            except Exception as exc:
                print(f"Warning: GCC ward spatial join skipped ({exc}); using empty ward mapping.")
                road_w = np.zeros(road_spatial_index.count, dtype=np.uint16)
                mh_w = np.zeros(manhole_mgr._count, dtype=np.uint16)

        return cls(raw_bytes, wards_meta, road_w, mh_w)

    def compute_summary(self, road_depths: Any, manhole_mgr: Any) -> dict[str, Any]:
        """Aggregate flooded roads, avg/max depth (cm), and open blocked drains per ward (< 3 ms)."""
        n_w = self.max_ward_id + 1
        depths_np = np.asarray(road_depths, dtype=np.float64) if road_depths is not None else np.zeros(len(self.road_ward_ids), dtype=np.float64)

        if len(depths_np) == len(self.road_ward_ids) and len(self.road_ward_ids) > 0:
            sum_depths = np.bincount(self.road_ward_ids, weights=depths_np, minlength=n_w)
            flooded_mask = (depths_np > 7.0).astype(np.int64)
            flooded_counts = np.bincount(self.road_ward_ids, weights=flooded_mask, minlength=n_w)
            max_depths = np.zeros(n_w, dtype=np.float64)
            np.maximum.at(max_depths, self.road_ward_ids, depths_np)
        else:
            sum_depths = np.zeros(n_w, dtype=np.float64)
            flooded_counts = np.zeros(n_w, dtype=np.int64)
            max_depths = np.zeros(n_w, dtype=np.float64)

        # Count active blocked manholes per ward
        blocked_counts = np.zeros(n_w, dtype=np.int64)
        if manhole_mgr is not None and manhole_mgr._blocked_ids:
            removed = manhole_mgr.removed_manholes
            for mh_id in manhole_mgr._blocked_ids:
                if mh_id in removed:
                    continue
                idx = manhole_mgr._idx_from_id(mh_id)
                if idx is not None and idx < len(self.manhole_ward_ids):
                    wid = int(self.manhole_ward_ids[idx])
                    if wid > 0:
                        blocked_counts[wid] += 1

        wards_out: dict[str, dict[str, Any]] = {}
        total_flooded = 0
        total_blocked = 0
        for wid, meta in self.wards_meta.items():
            r_cnt = int(self._road_counts[wid]) if wid < len(self._road_counts) else 0
            f_cnt = int(flooded_counts[wid]) if wid < len(flooded_counts) else 0
            b_cnt = int(blocked_counts[wid]) if wid < len(blocked_counts) else 0
            avg_d = round(float(sum_depths[wid]) / r_cnt, 1) if r_cnt > 0 else 0.0
            max_d = round(float(max_depths[wid]), 1)
            total_flooded += f_cnt
            total_blocked += b_cnt
            wards_out[str(wid)] = {
                **meta,
                "road_count": r_cnt,
                "flooded_roads": f_cnt,
                "avg_depth_cm": avg_d,
                "max_depth_cm": max_d,
                "blocked_manholes": b_cnt,
            }

        return {
            "wards": wards_out,
            "totals": {
                "ward_count": len(self.wards_meta),
                "flooded_roads": total_flooded,
                "blocked_manholes": total_blocked,
            },
        }
