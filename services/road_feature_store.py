from __future__ import annotations

from array import array
import json
import math
import os
from typing import Any, Optional

ROADS_FEATURES_BIN = os.path.join("cache", "roads_features.bin")
ROADS_OFFSETS_BIN = os.path.join("cache", "roads_offsets.bin")
GRID_CELL_DEG = 0.005


class RoadFeatureStore:
    """
    Random-access binary GeoJSON feature store (< 1 MB RAM).
    Serves spatial /api/roads/nearby and /api/roads/viewport subsets in < 10 ms
    instead of streaming the entire 39.6 MB / 74,425-road GeoJSON file.
    """

    def __init__(
        self,
        bin_path: str = ROADS_FEATURES_BIN,
        offsets_path: str = ROADS_OFFSETS_BIN,
    ) -> None:
        self.bin_path = bin_path
        self.offsets_path = offsets_path
        self.offsets = array("Q")
        self.count = 0
        self._fh = None
        if os.path.exists(bin_path) and os.path.exists(offsets_path):
            self._load_offsets()

    def _load_offsets(self) -> None:
        raw = array("Q")
        with open(self.offsets_path, "rb") as f:
            raw.frombytes(f.read())
        self.offsets = raw
        self.count = max(0, len(raw) - 1)

    @classmethod
    def ensure_built(
        cls,
        roads_geojson_path: str,
        roads_data: Optional[dict[str, Any]] = None,
        bin_path: str = ROADS_FEATURES_BIN,
        offsets_path: str = ROADS_OFFSETS_BIN,
    ) -> "RoadFeatureStore":
        need_build = True
        if os.path.exists(bin_path) and os.path.exists(offsets_path) and os.path.exists(roads_geojson_path):
            src_mtime = os.path.getmtime(roads_geojson_path)
            if os.path.getmtime(bin_path) >= src_mtime and os.path.getmtime(offsets_path) >= src_mtime:
                need_build = False

        if need_build:
            if roads_data is None:
                with open(roads_geojson_path, "r", encoding="utf-8") as f:
                    roads_data = json.load(f)
            os.makedirs(os.path.dirname(bin_path), exist_ok=True)
            offsets = array("Q", [0])
            tmp_bin = bin_path + ".tmp"
            tmp_off = offsets_path + ".tmp"
            pos = 0
            with open(tmp_bin, "wb") as fb:
                for idx, feat in enumerate(roads_data.get("features", [])):
                    compact_feat = {
                        "type": "Feature",
                        "id": idx,
                        "properties": feat.get("properties") or {},
                        "geometry": feat.get("geometry") or {},
                    }
                    chunk = json.dumps(compact_feat, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
                    fb.write(chunk)
                    pos += len(chunk)
                    offsets.append(pos)
            with open(tmp_off, "wb") as fo:
                fo.write(offsets.tobytes())
            os.replace(tmp_bin, bin_path)
            os.replace(tmp_off, offsets_path)

        return cls(bin_path=bin_path, offsets_path=offsets_path)

    def _get_file(self):
        if self._fh is None or self._fh.closed:
            self._fh = open(self.bin_path, "rb")
        return self._fh

    def read_feature_collection_bytes(self, fids: list[int]) -> bytes:
        if not fids or self.count == 0 or not os.path.exists(self.bin_path):
            return b'{"type":"FeatureCollection","features":[]}'
        fh = self._get_file()
        offsets = self.offsets
        parts: list[bytes] = []
        n = self.count
        for fid in fids:
            if 0 <= fid < n:
                start = offsets[fid]
                end = offsets[fid + 1]
                if end > start:
                    fh.seek(start)
                    parts.append(fh.read(end - start))
        return b'{"type":"FeatureCollection","features":[' + b",".join(parts) + b"]}"

    def query_nearby_bytes(
        self,
        hydraulics_index: Any,
        road_depths: Any,
        lat: float,
        lon: float,
        radius_m: float = 2800.0,
        max_local: int = 3200,
        include_flooded: bool = True,
        max_flooded: int = 600,
    ) -> bytes:
        local_fids = hydraulics_index.find_roads_near(lat, lon, radius_m=min(max(radius_m, 300.0), 8000.0))
        if len(local_fids) > max_local:
            local_fids = local_fids[:max_local]
        seen = set(local_fids)
        ordered = list(local_fids)

        if include_flooded and road_depths is not None and max_flooded > 0:
            flooded_pairs: list[tuple[float, int]] = []
            limit_scan = min(self.count, len(road_depths))
            for fid in range(limit_scan):
                d = float(road_depths[fid])
                if d >= 1.5 and fid not in seen:
                    flooded_pairs.append((d, fid))
            if flooded_pairs:
                flooded_pairs.sort(reverse=True)
                for _, fid in flooded_pairs[:max_flooded]:
                    ordered.append(fid)

        return self.read_feature_collection_bytes(ordered)

    def query_viewport_bytes(
        self,
        road_spatial_index: Any,
        road_depths: Any,
        min_lat: float,
        max_lat: float,
        min_lon: float,
        max_lon: float,
        zoom: int = 13,
        max_features: int = 3500,
        include_flooded: bool = True,
    ) -> bytes:
        r0 = math.floor(min_lat / GRID_CELL_DEG)
        r1 = math.floor(max_lat / GRID_CELL_DEG)
        c0 = math.floor(min_lon / GRID_CELL_DEG)
        c1 = math.floor(max_lon / GRID_CELL_DEG)

        mid_lats = road_spatial_index.mid_lats
        mid_lons = road_spatial_index.mid_lons
        grid = road_spatial_index._grid

        selected: list[int] = []
        seen: set[int] = set()

        # Priority 1: flooded corridors in viewport (depth >= 1.5cm)
        if road_depths is not None:
            for r in range(r0, r1 + 1):
                for c in range(c0, c1 + 1):
                    for fid in grid.get((r, c), ()):
                        if float(road_depths[fid]) >= 1.5:
                            la, lo = mid_lats[fid], mid_lons[fid]
                            if min_lat <= la <= max_lat and min_lon <= lo <= max_lon and fid not in seen:
                                seen.add(fid)
                                selected.append(fid)
                                if len(selected) >= max_features:
                                    break
                    if len(selected) >= max_features:
                        break
                if len(selected) >= max_features:
                    break

        # Priority 2: all streets inside viewport when zoomed in (zoom >= 13)
        if zoom >= 13 and len(selected) < max_features:
            for r in range(r0, r1 + 1):
                for c in range(c0, c1 + 1):
                    for fid in grid.get((r, c), ()):
                        la, lo = mid_lats[fid], mid_lons[fid]
                        if min_lat <= la <= max_lat and min_lon <= lo <= max_lon and fid not in seen:
                            seen.add(fid)
                            selected.append(fid)
                            if len(selected) >= max_features:
                                break
                    if len(selected) >= max_features:
                        break
                if len(selected) >= max_features:
                    break

        # Priority 3: top city-wide severe flooded corridors so zoomed-out view stays complete
        if include_flooded and road_depths is not None and len(selected) < max_features:
            flooded_extra: list[tuple[float, int]] = []
            for fid in range(min(self.count, len(road_depths))):
                d = float(road_depths[fid])
                if d >= 7.0 and fid not in seen:
                    flooded_extra.append((d, fid))
            if flooded_extra:
                flooded_extra.sort(reverse=True)
                rem = min(600, max_features - len(selected))
                for _, fid in flooded_extra[:rem]:
                    selected.append(fid)

        return self.read_feature_collection_bytes(selected)
