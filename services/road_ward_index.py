from __future__ import annotations

from array import array
from collections import defaultdict
import math
from typing import Any

GRID_CELL_DEG = 0.005


def _point_in_polygon(lat: float, lon: float, polygon: list[list[float]]) -> bool:
    """Ray-casting point-in-polygon check on [[lat, lon], ...]."""
    n = len(polygon)
    if n < 3:
        return False
    inside = False
    j = n - 1
    for i in range(n):
        yi, xi = polygon[i][0], polygon[i][1]
        yj, xj = polygon[j][0], polygon[j][1]
        if ((yi > lat) != (yj > lat)) and (
            lon < (xj - xi) * (lat - yi) / ((yj - yi) if abs(yj - yi) > 1e-12 else 1e-12) + xi
        ):
            inside = not inside
        j = i
    return inside


def _convex_hull(points: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """Andrew's monotone chain 2D convex hull on unique (lat, lon) points."""
    pts = sorted(set(points))
    if len(pts) <= 2:
        return pts

    def cross(o: tuple[float, float], a: tuple[float, float], b: tuple[float, float]) -> float:
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    lower: list[tuple[float, float]] = []
    for p in pts:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], p) <= 0:
            lower.pop()
        lower.append(p)

    upper: list[tuple[float, float]] = []
    for p in reversed(pts):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], p) <= 0:
            upper.pop()
        upper.append(p)

    return lower[:-1] + upper[:-1]


class RoadSpatialIndex:
    """Compact (~1.5 MB) spatial index mapping 74k road segments to Ward boundaries."""

    def __init__(self, roads_data: dict[str, Any]) -> None:
        features = roads_data.get("features", [])
        n = len(features)
        self.count = n
        self.mid_lats = array("f", [0.0]) * n
        self.mid_lons = array("f", [0.0]) * n
        self.elevs = array("f", [4.0]) * n
        self.name_ids = array("I", [0]) * n
        self.name_pool: list[str] = ["Urban Corridor"]
        name_map = {"Urban Corridor": 0}
        tmp_grid: dict[tuple[int, int], list[int]] = defaultdict(list)

        for idx, feat in enumerate(features):
            props = feat.get("properties", {})
            coords = feat.get("geometry", {}).get("coordinates", [])
            name = (props.get("name") or props.get("highway") or "Urban Corridor").strip()
            nid = name_map.get(name)
            if nid is None:
                nid = len(self.name_pool)
                name_map[name] = nid
                self.name_pool.append(name)
            self.name_ids[idx] = nid
            self.elevs[idx] = float(props.get("elevation_msl", 4.0))

            if coords:
                mid = coords[len(coords) // 2]
                lon = float(mid[0])
                lat = float(mid[1])
            else:
                lat, lon = 0.0, 0.0
            self.mid_lats[idx] = lat
            self.mid_lons[idx] = lon
            cell = (math.floor(lat / GRID_CELL_DEG), math.floor(lon / GRID_CELL_DEG))
            tmp_grid[cell].append(idx)

        self._grid = {cell: array("I", fids) for cell, fids in tmp_grid.items()}

    def roads_in_polygon(self, polygon: list[list[float]]) -> dict[str, Any]:
        if len(polygon) < 3:
            return {"road_count": 0, "road_fids": [], "sample_streets": [], "avg_elevation_msl": 4.0}

        lats = [pt[0] for pt in polygon]
        lons = [pt[1] for pt in polygon]
        min_lat, max_lat = min(lats), max(lats)
        min_lon, max_lon = min(lons), max(lons)

        r0 = math.floor(min_lat / GRID_CELL_DEG)
        r1 = math.floor(max_lat / GRID_CELL_DEG)
        c0 = math.floor(min_lon / GRID_CELL_DEG)
        c1 = math.floor(max_lon / GRID_CELL_DEG)

        road_fids: list[int] = []
        street_seen: set[str] = set()
        sample_streets: list[str] = []
        elev_sum = 0.0

        mid_lats = self.mid_lats
        mid_lons = self.mid_lons
        elevs = self.elevs
        name_ids = self.name_ids
        name_pool = self.name_pool

        for r in range(r0, r1 + 1):
            for c in range(c0, c1 + 1):
                fids = self._grid.get((r, c))
                if not fids:
                    continue
                for fid in fids:
                    lat = mid_lats[fid]
                    lon = mid_lons[fid]
                    if min_lat <= lat <= max_lat and min_lon <= lon <= max_lon:
                        if _point_in_polygon(lat, lon, polygon):
                            road_fids.append(fid)
                            elev_sum += elevs[fid]
                            st = name_pool[name_ids[fid]]
                            if st not in street_seen and len(sample_streets) < 8:
                                street_seen.add(st)
                                sample_streets.append(st)

        avg_elev = round(elev_sum / len(road_fids), 2) if road_fids else 4.0
        return {
            "road_count": len(road_fids),
            "road_fids": road_fids,
            "sample_streets": sample_streets,
            "avg_elevation_msl": avg_elev,
        }

    def build_polygon_around_road_area(
        self,
        center_lat: float,
        center_lon: float,
        street_query: str = "",
        radius_deg: float = 0.0045,
    ) -> list[list[float]]:
        """
        Build a Ward polygon wrapping matching street segments near (center_lat, center_lon).
        Falls back to a neat hexagonal ward boundary around the selected road if isolated.
        """
        pts: list[tuple[float, float]] = []
        q = street_query.strip().lower()
        r0 = math.floor((center_lat - radius_deg) / GRID_CELL_DEG)
        r1 = math.floor((center_lat + radius_deg) / GRID_CELL_DEG)
        c0 = math.floor((center_lon - radius_deg) / GRID_CELL_DEG)
        c1 = math.floor((center_lon + radius_deg) / GRID_CELL_DEG)

        for r in range(r0, r1 + 1):
            for c in range(c0, c1 + 1):
                for fid in self._grid.get((r, c), ()):
                    lat = float(self.mid_lats[fid])
                    lon = float(self.mid_lons[fid])
                    if abs(lat - center_lat) <= radius_deg and abs(lon - center_lon) <= radius_deg:
                        name = self.name_pool[self.name_ids[fid]].lower()
                        if not q or q in name:
                            pts.append((lat, lon))

        hull = _convex_hull(pts) if len(pts) >= 3 else []
        if len(hull) < 3:
            # Clean buffered hex boundary around the selected road point (~350m radius)
            rad = 0.0032
            return [
                [round(center_lat + rad * math.sin(a), 6), round(center_lon + rad * math.cos(a), 6)]
                for a in (0, math.pi / 3, 2 * math.pi / 3, math.pi, 4 * math.pi / 3, 5 * math.pi / 3)
            ]

        # Expand hull slightly outward (~120m) from its centroid so boundary roads are cleanly enclosed
        c_lat = sum(p[0] for p in hull) / len(hull)
        c_lon = sum(p[1] for p in hull) / len(hull)
        padded: list[list[float]] = []
        for lat, lon in hull:
            dlat = lat - c_lat
            dlon = lon - c_lon
            dist = math.hypot(dlat, dlon) or 1e-6
            pad = 0.0012 / dist
            padded.append([round(lat + dlat * min(pad, 0.45), 6), round(lon + dlon * min(pad, 0.45), 6)])
        return padded
