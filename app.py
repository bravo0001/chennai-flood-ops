from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel
import gc
import gzip
import json
import os
import shutil
import threading
from typing import Any, Optional
import uvicorn
from hydraulics import HydraulicsIndex
from router import FloodRouter
from drainage_manager import ManholeManager
from services.admin_gis_store import AdminGisStore, MARKING_CATEGORIES
from services.nowcast_orchestrator import NowcastOrchestrator
from services.road_ward_index import RoadSpatialIndex
from engine.spatial_index import SpatialAssetIndex

ROADS_GEOJSON_PATH = "chennai_roads_elevated.geojson"
HOSPITALS_GEOJSON_PATH = "chennai_hospitals.geojson"
ROADS_GZ_PATH = os.path.join("cache", "roads_elevated.geojson.gz")

app = FastAPI(title="Chennai Flood Early Warning & Emergency Navigation")
app.add_middleware(GZipMiddleware, minimum_size=1000)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def disable_static_ui_cache(request: Request, call_next):
    response = await call_next(request)
    path = request.url.path
    if path in ("/", "/admin") or path.endswith((".html", ".css", ".js")):
        response.headers["Cache-Control"] = "no-cache, must-revalidate"
    return response


def _ensure_gzipped_roads_cache():
    """Pre-compress the 37.8 MB roads GeoJSON to disk in 1 MB chunks (~0 MB RAM)."""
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


def safe_load_geojson(filepath: str, default_features: list = None):
    """Safely loads a GeoJSON file; falls back to default structure if empty or missing."""
    default = {"type": "FeatureCollection", "features": default_features or []}
    if os.path.exists(filepath) and os.path.getsize(filepath) > 0:
        try:
            with open(filepath, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception as e:
            print(f"Warning: Failed to parse {filepath}: {e}. Using fallback.")
            return default
    print(f"Warning: {filepath} is missing or 0 bytes. Using fallback.")
    return default

print("Initializing Chennai Geo-Data into Memory...")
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

# Release the 170+ MB parsed GeoJSON dict tree immediately after building compact indices
del roads_data
gc.collect()

_ensure_gzipped_roads_cache()

_sim_lock = threading.Lock()
_last_sim_params = (25.0, 60.0, 0.5)
nowcast_orchestrator = NowcastOrchestrator()
admin_gis_store = AdminGisStore()
admin_gis_store.sync_all_ward_road_stats(road_spatial_index)


def _sync_choked_manholes_and_recalibrate():
    blocked_coords = []
    for mh_id in manhole_mgr._blocked_ids:
        if mh_id in manhole_mgr.removed_manholes:
            continue
        if mh_id in manhole_mgr.custom_manholes:
            cm = manhole_mgr.custom_manholes[mh_id]
            blocked_coords.append((float(cm["lat"]), float(cm["lon"])))
        else:
            idx = manhole_mgr._idx_from_id(mh_id)
            if idx is not None:
                blocked_coords.append((float(manhole_mgr._lats[idx]), float(manhole_mgr._lons[idx])))

    affected = hydraulics_index.update_choked_roads(blocked_coords, radius_m=220.0)
    params = _last_sim_params or (25.0, 60.0, 0.5)
    depths = hydraulics_index.compute_depths(*params)
    router.update_flood_depths_array(depths)
    return affected


_sync_choked_manholes_and_recalibrate()

print(f"Loaded {num_roads} roads (compact CSR + array indices ready).")


# Endpoints for Frontend Map Layers (streamed from disk with zero Python heap retention)
@app.get("/api/roads")
def get_roads(request: Request):
    accept_enc = request.headers.get("accept-encoding", "").lower()
    if "gzip" in accept_enc and os.path.exists(ROADS_GZ_PATH):
        return FileResponse(
            ROADS_GZ_PATH,
            media_type="application/json",
            headers={
                "Content-Encoding": "gzip",
                "Vary": "Accept-Encoding",
                "Cache-Control": "public, max-age=3600",
            },
        )
    return FileResponse(
        ROADS_GEOJSON_PATH,
        media_type="application/json",
        headers={"Cache-Control": "public, max-age=3600"},
    )


@app.get("/api/hospitals")
def get_hospitals():
    return FileResponse(
        HOSPITALS_GEOJSON_PATH,
        media_type="application/json",
        headers={"Cache-Control": "public, max-age=3600"},
    )


# Real-Time Fused Weather & Cloud Advection Nowcasting (ISRO MOSDAC + Open-Meteo)
@app.get("/api/nowcast")
async def get_nowcast(lat: Optional[float] = None, lon: Optional[float] = None):
    return await nowcast_orchestrator.get_nowcast(lat=lat, lon=lon)


@app.get("/api/live-weather")
async def get_live_weather(lat: Optional[float] = None, lon: Optional[float] = None):
    """Backward-compatible telemetry adapter powered by the fused MOSDAC + Open-Meteo nowcaster."""
    nc = await nowcast_orchestrator.get_nowcast(lat=lat, lon=lon)
    om = nc["sources"]["open_meteo"]
    mosdac = nc["sources"]["mosdac"]
    fv = nc["fused_vector"]
    summary = nc["summary"]
    overall_status = (
        "success" if (om["status"] == "live" or mosdac["status"] == "live") else "fallback"
    )
    return {
        "status": overall_status,
        "temp": om["temp_c"],
        "rain_mm": summary["current_rain_mm_hr"],
        "peak_rain_mm_hr": summary["peak_rain_mm_hr"],
        "humidity": om["humidity_pct"],
        "wind_speed": fv["speed_kmh"],
        "wind_speed_ms": fv["speed_ms"],
        "wind_dir": fv["bearing_deg"],
        "next_arrival_eta_min": summary["next_arrival_eta_min"],
        "mosdac_status": mosdac["status"],
        "open_meteo_status": om["status"],
        "imd_status": (nc.get("imd_chennai") or {}).get("status", "unavailable"),
        "imd_warning_level": ((nc.get("imd_chennai") or {}).get("nowcast_bulletin") or {}).get("warning_level", "UNKNOWN"),
    }


# Data Models
class SimRequest(BaseModel):
    rain_intensity: float
    duration_min: float
    drain_factor: float
    use_nowcast: bool = False
    horizon_min: int = 0
    vehicle_profile: str = "ambulance"
    avoid_points: Optional[list[list[float]]] = None
    avoid_road_ids: Optional[list[int]] = None
    lat: Optional[float] = None
    lon: Optional[float] = None
    sparse: bool = False


class RouteRequest(BaseModel):
    start_lat: float
    start_lon: float
    end_lat: float
    end_lon: float
    rain_intensity: float = 25.0
    duration_min: float = 60.0
    drain_factor: float = 0.5
    use_nowcast: bool = False
    horizon_min: int = 0
    vehicle_profile: str = "ambulance"
    avoid_points: Optional[list[list[float]]] = None
    avoid_road_ids: Optional[list[int]] = None


def _resolve_nowcast_rain(nc: dict, horizon_min: int, fallback_rain: float) -> float:
    if horizon_min > 0:
        for step in nc.get("trajectory", []):
            if step["horizon_min"] == horizon_min:
                return float(step["est_rain_mm_hr"])
    return float(nc.get("summary", {}).get("peak_rain_mm_hr", fallback_rain))


def _sync_simulation_weights(rain_intensity, duration_min, drain_factor, force=False):
    global _last_sim_params
    params = (float(rain_intensity), float(duration_min), float(drain_factor))
    with _sim_lock:
        if not force and _last_sim_params == params:
            return None
        depths = hydraulics_index.compute_depths(*params)
        router.update_flood_depths_array(depths)
        _last_sim_params = params
        return depths


# Simulation Calculation Endpoint
@app.post("/api/simulate")
async def simulate(req: SimRequest):
    rain_intensity = req.rain_intensity
    nowcast_meta = None
    if req.use_nowcast:
        nc = await nowcast_orchestrator.get_nowcast(lat=req.lat, lon=req.lon)
        rain_intensity = _resolve_nowcast_rain(nc, req.horizon_min, req.rain_intensity)
        nowcast_meta = {
            "rain_intensity_mm_hr": rain_intensity,
            "horizon_min": req.horizon_min,
            "fused_speed_kmh": nc["fused_vector"]["speed_kmh"],
            "bearing_deg": nc["fused_vector"]["bearing_deg"],
        }

    depths = _sync_simulation_weights(
        rain_intensity, req.duration_min, req.drain_factor, force=True
    )
    if req.sparse:
        resp = {
            "depths": {str(i): round(float(depths[i]), 1) for i in range(len(depths)) if depths[i] >= 1.5},
            "sparse": True,
        }
    else:
        resp = {"depths": {str(i): round(depths[i], 1) for i in range(len(depths))}}
    if nowcast_meta is not None:
        resp["nowcast"] = nowcast_meta
    return resp


# Safe Routing Endpoint
@app.post("/api/route")
async def get_safe_route(req: RouteRequest):
    if not spatial_index.is_in_service_area(req.start_lat, req.start_lon) or not spatial_index.is_in_service_area(
        req.end_lat, req.end_lon
    ):
        return {
            "status": "error",
            "message": "Origin and Destination must be inside the Chennai geofence (sea and out-of-city areas excluded).",
        }

    rain_intensity = req.rain_intensity
    if req.use_nowcast:
        mid_lat = (req.start_lat + req.end_lat) * 0.5
        mid_lon = (req.start_lon + req.end_lon) * 0.5
        nc = await nowcast_orchestrator.get_nowcast(lat=mid_lat, lon=mid_lon)
        rain_intensity = _resolve_nowcast_rain(nc, req.horizon_min, req.rain_intensity)

    _sync_simulation_weights(rain_intensity, req.duration_min, req.drain_factor)
    avoid_fids: set[int] = set()
    for fid in req.avoid_road_ids or []:
        if 0 <= int(fid) < num_roads:
            avoid_fids.add(int(fid))
    for pt in req.avoid_points or []:
        if len(pt) >= 2:
            lat_a, lon_a = float(pt[0]), float(pt[1])
            nr = hydraulics_index.nearest_road(lat_a, lon_a)
            if nr >= 0:
                avoid_fids.add(nr)
            avoid_fids.update(hydraulics_index.find_roads_near(lat_a, lon_a, radius_m=100.0))
    route_res = router.find_safe_path(
        req.start_lat,
        req.start_lon,
        req.end_lat,
        req.end_lon,
        vehicle_profile=req.vehicle_profile,
        avoid_fids=avoid_fids or None,
    )
    if route_res.get("status") == "success":
        safe_coords = (route_res.get("safe_route") or {}).get("coordinates") or []
        route_res["corridor_assets"] = spatial_index.query_route_corridor(
            safe_coords,
            req.end_lat,
            req.end_lon,
            buffer_m=500.0,
            dest_radius_m=1500.0,
            manhole_mgr=manhole_mgr,
            road_depths=router._road_depths,
        )
    return route_res


@app.get("/api/service-area")
def get_service_area():
    return {
        "city": "Chennai",
        "polygon": spatial_index.service_polygon,
        "bounds": spatial_index.service_bounds,
    }


# Spatial Radius Asset Query (2km default radius for Citizen Safe View)
@app.get("/api/nearby-assets")
def get_nearby_assets(
    lat: float,
    lon: float,
    radius_m: float = 2000.0,
    limit: int = 800,
):
    return JSONResponse(
        content=spatial_index.query_nearby_assets(
            lat=lat,
            lon=lon,
            radius_m=radius_m,
            manhole_mgr=manhole_mgr,
            road_depths=router._road_depths,
            limit_manholes=limit,
        )
    )


# --- USP: Municipal Drainage Asset Endpoints ---
@app.get("/api/manholes/viewport")
def get_manholes_viewport(
    min_lat: float,
    min_lon: float,
    max_lat: float,
    max_lon: float,
    zoom: int = 12,
    limit: int = 3500,
):
    return JSONResponse(
        content=manhole_mgr.query_viewport(min_lat, min_lon, max_lat, max_lon, zoom=zoom, limit=limit)
    )


@app.get("/api/manholes/{mh_id}")
def get_manhole_detail(mh_id: str):
    detail = manhole_mgr.get_manhole_details(mh_id)
    if detail is None:
        return JSONResponse(status_code=404, content={"status": "error", "message": "Manhole not found"})
    return JSONResponse(content=detail)


@app.get("/api/manholes")
def get_manholes():
    return JSONResponse(content=manhole_mgr.get_manholes_geojson())


class ReportRequest(BaseModel):
    id: str
    notes: str = "Choked with plastic and silt"
    image_base64: str = ""


@app.get("/api/road-depth")
def get_road_depth_at(lat: float, lon: float):
    idx = hydraulics_index.nearest_road(lat, lon)
    if idx < 0:
        return JSONResponse(status_code=404, content={"status": "error", "message": "Road network empty"})
    depth_cm = round(float(router._road_depths[idx]), 1) if idx < len(router._road_depths) else 0.0
    return {
        "road_idx": idx,
        "name": road_spatial_index.name_pool[road_spatial_index.name_ids[idx]],
        "depth_cm": depth_cm,
        "choked": idx in hydraulics_index.choked_roads,
    }


@app.post("/api/manhole/report")
def report_manhole(req: ReportRequest):
    res = manhole_mgr.report_blockage(req.id, req.notes, req.image_base64)
    res["affected_roads"] = _sync_choked_manholes_and_recalibrate()
    return res


class ResolveRequest(BaseModel):
    id: str


@app.post("/api/manhole/resolve")
def resolve_manhole(req: ResolveRequest):
    res = manhole_mgr.resolve_blockage(req.id)
    res["affected_roads"] = _sync_choked_manholes_and_recalibrate()
    return res


# --- Admin GIS Studio & Command Center APIs ---
class ManholeCreateRequest(BaseModel):
    lat: float
    lon: float
    street: str = "Custom Municipal Inlet"
    elevation_msl: float = 4.0
    status: str = "CLEAN"
    notes: str = ""


class ManholeUpdateRequest(BaseModel):
    lat: Optional[float] = None
    lon: Optional[float] = None
    sparse: bool = False
    street: Optional[str] = None
    elevation_msl: Optional[float] = None
    status: Optional[str] = None
    notes: Optional[str] = None


class WardCreateRequest(BaseModel):
    name: str
    coordinates: list[list[float]]
    ward_no: str = ""
    zone: str = "Greater Chennai Corporation"
    risk_level: str = "watch"
    color: Optional[str] = None
    notes: str = ""


class WardUpdateRequest(BaseModel):
    name: Optional[str] = None
    coordinates: Optional[list[list[float]]] = None
    ward_no: Optional[str] = None
    zone: Optional[str] = None
    risk_level: Optional[str] = None
    color: Optional[str] = None
    notes: Optional[str] = None


class MarkingCreateRequest(BaseModel):
    title: str
    lat: float
    lon: float
    category: str = "pin"
    status: str = "active"
    notes: str = ""


class MarkingUpdateRequest(BaseModel):
    title: Optional[str] = None
    lat: Optional[float] = None
    lon: Optional[float] = None
    sparse: bool = False
    category: Optional[str] = None
    status: Optional[str] = None
    notes: Optional[str] = None


class GeoJsonImportRequest(BaseModel):
    type: str = "FeatureCollection"
    features: list[dict[str, Any]] = []


@app.get("/admin")
def serve_admin_dashboard():
    return FileResponse("static/admin.html", media_type="text/html")


@app.get("/api/wards")
def get_wards():
    return {"wards": admin_gis_store.list_wards()}


@app.get("/api/markings")
def get_markings():
    return {
        "markings": admin_gis_store.list_markings(),
        "categories": MARKING_CATEGORIES,
    }


@app.get("/api/admin/overview")
def get_admin_overview():
    mh_summary = manhole_mgr.get_admin_summary()
    return {
        "roads_count": num_roads,
        "manholes": mh_summary,
        "wards": admin_gis_store.list_wards(),
        "markings": admin_gis_store.list_markings(),
        "categories": MARKING_CATEGORIES,
    }


@app.post("/api/admin/manholes")
def admin_add_manhole(req: ManholeCreateRequest):
    return manhole_mgr.add_manhole(
        lat=req.lat,
        lon=req.lon,
        street=req.street,
        elevation_msl=req.elevation_msl,
        status=req.status,
        notes=req.notes,
    )


@app.patch("/api/admin/manholes/{mh_id}")
def admin_update_manhole(mh_id: str, req: ManholeUpdateRequest):
    res = manhole_mgr.update_manhole(
        mh_id=mh_id,
        lat=req.lat,
        lon=req.lon,
        street=req.street,
        elevation_msl=req.elevation_msl,
        status=req.status,
        notes=req.notes,
    )
    if res.get("status") == "error":
        return JSONResponse(status_code=404, content=res)
    res["affected_roads"] = _sync_choked_manholes_and_recalibrate()
    return res


@app.delete("/api/admin/manholes/{mh_id}")
def admin_remove_manhole(mh_id: str):
    res = manhole_mgr.remove_manhole(mh_id)
    if res.get("status") == "error":
        return JSONResponse(status_code=404, content=res)
    res["affected_roads"] = _sync_choked_manholes_and_recalibrate()
    return res


@app.post("/api/admin/manholes/{mh_id}/restore")
def admin_restore_manhole(mh_id: str):
    res = manhole_mgr.restore_manhole(mh_id)
    if res.get("status") == "error":
        return JSONResponse(status_code=404, content=res)
    return res


@app.post("/api/admin/manholes/{mh_id}/verify")
def admin_verify_manhole(mh_id: str):
    res = manhole_mgr.verify_manhole(mh_id)
    res["affected_roads"] = _sync_choked_manholes_and_recalibrate()
    return res


class WardFromRoadRequest(BaseModel):
    lat: float
    lon: float
    street_name: str = ""
    name: str
    ward_no: str = ""
    zone: str = "Greater Chennai Corporation"
    risk_level: str = "watch"
    notes: str = ""
    radius_deg: float = 0.0045


@app.post("/api/admin/wards")
def admin_create_ward(req: WardCreateRequest):
    try:
        road_stats = road_spatial_index.roads_in_polygon(req.coordinates)
        ward = admin_gis_store.create_ward(
            name=req.name,
            coordinates=req.coordinates,
            ward_no=req.ward_no,
            zone=req.zone,
            risk_level=req.risk_level,
            color=req.color,
            notes=req.notes,
            road_stats=road_stats,
        )
        return {"status": "success", "ward": ward}
    except ValueError as exc:
        return JSONResponse(status_code=400, content={"status": "error", "message": str(exc)})


@app.post("/api/admin/wards/from-road")
def admin_create_ward_from_road(req: WardFromRoadRequest):
    poly_coords = road_spatial_index.build_polygon_around_road_area(
        center_lat=req.lat,
        center_lon=req.lon,
        street_query=req.street_name,
        radius_deg=req.radius_deg,
    )
    road_stats = road_spatial_index.roads_in_polygon(poly_coords)
    ward = admin_gis_store.create_ward(
        name=req.name,
        coordinates=poly_coords,
        ward_no=req.ward_no,
        zone=req.zone,
        risk_level=req.risk_level,
        notes=req.notes or f"Mapped from road corridor: {req.street_name or 'Selected Area'}",
        road_stats=road_stats,
    )
    return {"status": "success", "ward": ward}


@app.put("/api/admin/wards/{ward_id}")
def admin_update_ward(ward_id: str, req: WardUpdateRequest):
    updates = req.model_dump(exclude_unset=True)
    road_stats = (
        road_spatial_index.roads_in_polygon(updates["coordinates"])
        if updates.get("coordinates")
        else None
    )
    try:
        ward = admin_gis_store.update_ward(ward_id, updates, road_stats=road_stats)
    except ValueError as exc:
        return JSONResponse(status_code=400, content={"status": "error", "message": str(exc)})
    if ward is None:
        return JSONResponse(status_code=404, content={"status": "error", "message": "Ward not found"})
    return {"status": "success", "ward": ward}


@app.delete("/api/admin/wards/{ward_id}")
def admin_delete_ward(ward_id: str):
    if not admin_gis_store.delete_ward(ward_id):
        return JSONResponse(status_code=404, content={"status": "error", "message": "Ward not found"})
    return {"status": "success", "message": f"Deleted ward {ward_id}"}


@app.post("/api/admin/markings")
def admin_create_marking(req: MarkingCreateRequest):
    mk = admin_gis_store.create_marking(
        title=req.title,
        lat=req.lat,
        lon=req.lon,
        category=req.category,
        status=req.status,
        notes=req.notes,
    )
    return {"status": "success", "marking": mk}


@app.put("/api/admin/markings/{mk_id}")
def admin_update_marking(mk_id: str, req: MarkingUpdateRequest):
    mk = admin_gis_store.update_marking(mk_id, req.model_dump(exclude_unset=True))
    if mk is None:
        return JSONResponse(status_code=404, content={"status": "error", "message": "Marking not found"})
    return {"status": "success", "marking": mk}


@app.delete("/api/admin/markings/{mk_id}")
def admin_delete_marking(mk_id: str):
    if not admin_gis_store.delete_marking(mk_id):
        return JSONResponse(status_code=404, content={"status": "error", "message": "Marking not found"})
    return {"status": "success", "message": f"Deleted marking {mk_id}"}


@app.get("/api/admin/export-geojson")
def admin_export_geojson():
    custom_mhs = manhole_mgr.get_admin_summary()["custom_manholes"]
    data = admin_gis_store.export_geojson(custom_mhs)
    return JSONResponse(
        content=data,
        headers={"Content-Disposition": 'attachment; filename="floodforge_admin_gis.geojson"'},
    )


@app.post("/api/admin/import-geojson")
def admin_import_geojson(req: GeoJsonImportRequest):
    summary = admin_gis_store.import_geojson(req.model_dump())
    added_manholes = 0
    for feat in req.features:
        props = feat.get("properties") or {}
        geom = feat.get("geometry") or {}
        if props.get("entity_type") == "custom_manhole" and geom.get("type") == "Point":
            coords = geom.get("coordinates") or []
            if len(coords) >= 2:
                manhole_mgr.add_manhole(
                    lat=float(coords[1]),
                    lon=float(coords[0]),
                    street=str(props.get("street", "Imported Inlet")),
                    elevation_msl=float(props.get("elevation_msl", 4.0)),
                    status=str(props.get("status", "CLEAN")),
                )
                added_manholes += 1
    summary["imported_manholes"] = added_manholes
    return {"status": "success", **summary}


# Mount Frontend static directory
app.mount("/", StaticFiles(directory="static", html=True), name="static")

if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8000))
    uvicorn.run("app:app", host="0.0.0.0", port=port, reload=False)