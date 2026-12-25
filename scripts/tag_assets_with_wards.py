"""Pre-index all Chennai road midpoints and municipal manholes to real GCC Wards (1..200) using Shapely STRtree."""
from __future__ import annotations

import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import numpy as np
from prebuild_cache import build_all_caches
from services.gcc_wards_index import GccWardsIndex, WARD_ASSIGNMENTS_PATH, WARDS_GEOJSON_PATH


def main() -> None:
    if not os.path.exists(WARDS_GEOJSON_PATH):
        raise FileNotFoundError(f"{WARDS_GEOJSON_PATH} missing — run python scripts/fetch_gcc_wards.py first")

    t0 = time.perf_counter()
    _, _, road_spatial_index, _, manhole_mgr, _, _ = build_all_caches(force=False)
    road_lats = np.asarray(road_spatial_index.mid_lats, dtype=np.float64)
    road_lons = np.asarray(road_spatial_index.mid_lons, dtype=np.float64)
    mh_lats = np.asarray(manhole_mgr._lats, dtype=np.float64)
    mh_lons = np.asarray(manhole_mgr._lons, dtype=np.float64)

    road_w, mh_w = GccWardsIndex.build_assignments_from_arrays(
        WARDS_GEOJSON_PATH,
        road_lats,
        road_lons,
        mh_lats,
        mh_lons,
        out_npz_path=WARD_ASSIGNMENTS_PATH,
    )
    matched_roads = int(np.sum(road_w > 0))
    matched_mhs = int(np.sum(mh_w > 0))
    kb = os.path.getsize(WARD_ASSIGNMENTS_PATH) / 1024.0
    print(
        f"Tagged {matched_roads}/{len(road_w)} roads and {matched_mhs}/{len(mh_w)} manholes "
        f"into {WARD_ASSIGNMENTS_PATH} ({kb:.1f} KB) in {time.perf_counter() - t0:.2f}s"
    )


if __name__ == "__main__":
    main()
