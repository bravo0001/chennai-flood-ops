"""Pre-build startup binary snapshot & random-access road feature store."""
from __future__ import annotations

import gc
import gzip
import json
import os
import pickle
import shutil
import time

from hydraulics import HydraulicsIndex
from router import FloodRouter
from drainage_manager import ManholeManager
from services.road_ward_index import RoadSpatialIndex
from services.road_feature_store import RoadFeatureStore
from engine.spatial_index import SpatialAssetIndex

ROADS_GEOJSON_PATH = "chennai_roads_elevated.geojson"
HOSPITALS_GEOJSON_PATH = "chennai_hospitals.geojson"
ROADS_GZ_PATH = os.path.join("cache", "roads_elevated.geojson.gz")
SNAPSHOT_PATH = os.path.join("cache", "startup_snapshot.pkl")


def ensure_gzipped_roads_cache() -> None:
    if not os.path.exists(ROADS_GEOJSON_PATH):
        return
    src_mtime = os.path.getmtime(ROADS_GEOJSON_PATH)
    if os.path.exists(ROADS_GZ_PATH) and os.path.getmtime(ROADS_GZ_PATH) >= src_mtime:
        return
    os.makedirs(os.path.dirname(ROADS_GZ_PATH), exist_ok=True)
    tmp_path = ROADS_GZ_PATH + ".tmp"
    with open(ROADS_GEOJSON_PATH, "rb") as f_in, gzip.open(tmp_path, "wb", compresslevel=6) as f_out:
        shutil.copyfileobj(f_in, f_out, length=1024 * 1024)
    os.replace(tmp_path, ROADS_GZ_PATH)


def build_all_caches(force: bool = False) -> tuple:
    t0 = time.perf_counter()
    os.makedirs("cache", exist_ok=True)
    ensure_gzipped_roads_cache()

    src_mtime = max(
        os.path.getmtime(ROADS_GEOJSON_PATH) if os.path.exists(ROADS_GEOJSON_PATH) else 0.0,
        os.path.getmtime(HOSPITALS_GEOJSON_PATH) if os.path.exists(HOSPITALS_GEOJSON_PATH) else 0.0,
    )

    if (
        not force
        and os.path.exists(SNAPSHOT_PATH)
        and os.path.getmtime(SNAPSHOT_PATH) >= src_mtime
    ):
        with open(SNAPSHOT_PATH, "rb") as f:
            snap = pickle.load(f)
        manhole_mgr = ManholeManager(
            ROADS_GEOJSON_PATH,
            base_snapshot=snap["mh_snapshot"],
        )
        road_store = RoadFeatureStore.ensure_built(ROADS_GEOJSON_PATH)
        return (
            snap["num_roads"],
            snap["hydraulics_index"],
            snap["road_spatial_index"],
            snap["router"],
            manhole_mgr,
            snap["spatial_index"],
            road_store,
        )

    with open(ROADS_GEOJSON_PATH, "r", encoding="utf-8") as f:
        roads_data = json.load(f)

    num_roads = len(roads_data.get("features", []))
    hydraulics_index = HydraulicsIndex(roads_data)
    road_spatial_index = RoadSpatialIndex(roads_data)
    router = FloodRouter(roads_data)
    manhole_mgr = ManholeManager(ROADS_GEOJSON_PATH, roads_data=roads_data)
    spatial_index = SpatialAssetIndex(
        manhole_mgr=manhole_mgr,
        hospitals_geojson_path=HOSPITALS_GEOJSON_PATH,
        road_spatial_index=road_spatial_index,
    )
    spatial_index.query_nearby_assets(13.0418, 80.2341, 2000.0, manhole_mgr=manhole_mgr)
    road_store = RoadFeatureStore.ensure_built(ROADS_GEOJSON_PATH, roads_data=roads_data)

    del roads_data
    gc.collect()

    snap = {
        "num_roads": num_roads,
        "hydraulics_index": hydraulics_index,
        "road_spatial_index": road_spatial_index,
        "router": router,
        "spatial_index": spatial_index,
        "mh_snapshot": manhole_mgr.export_base_snapshot(),
    }
    tmp_snap = SNAPSHOT_PATH + ".tmp"
    with open(tmp_snap, "wb") as f:
        pickle.dump(snap, f, protocol=pickle.HIGHEST_PROTOCOL)
    os.replace(tmp_snap, SNAPSHOT_PATH)

    print(f"Prebuilt FloodForge binary caches in {time.perf_counter() - t0:.2f}s")
    return (
        num_roads,
        hydraulics_index,
        road_spatial_index,
        router,
        manhole_mgr,
        spatial_index,
        road_store,
    )


if __name__ == "__main__":
    build_all_caches(force=True)
