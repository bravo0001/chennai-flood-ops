"""Comprehensive SIH 2026 (SIH26085) E2E Objectives & Performance Benchmark Suite."""
from __future__ import annotations

import asyncio
import glob
import math
import os
from pathlib import Path
import re
import sys
import time
from typing import Any
from unittest.mock import patch

import httpx
import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import app as flood_app
from engine.spatial_index import _haversine_scalar_m
from services.imd_chennai_client import IMDChennaiClient
from services.mosdac_client import MosdacClient
from services.nowcast_orchestrator import NowcastOrchestrator
from services.open_meteo_client import OpenMeteoClient

client = TestClient(flood_app.app)

LATENCY_SAMPLES: dict[str, list[float]] = {
    "nowcast_ms": [],
    "spatial_2km_ms": [],
    "hydraulic_sim_ms": [],
    "astar_route_ms": [],
}


def _percentile(samples: list[float], pct: float) -> float:
    if not samples:
        return 0.0
    ordered = sorted(samples)
    idx = min(len(ordered) - 1, max(0, math.ceil((pct / 100.0) * len(ordered)) - 1))
    return round(ordered[idx], 2)


@pytest.fixture(scope="session", autouse=True)
def print_readiness_report():
    yield
    print("\n" + "=" * 76)
    print("SIH 2026 (SIH26085) DEMO READINESS & LATENCY REPORT")
    print("=" * 76)
    for key, label in [
        ("nowcast_ms", "Nowcast Fusion + IMD Calibration"),
        ("spatial_2km_ms", "Spatial 2km Radius Query (/api/nearby-assets)"),
        ("hydraulic_sim_ms", "74k-Road Hydraulic Simulation (/api/simulate)"),
        ("astar_route_ms", "A* Safe Rerouting (/api/route)"),
    ]:
        vals = LATENCY_SAMPLES[key]
        print(
            f"  {label:<46s} | n={len(vals):2d} | "
            f"p50={_percentile(vals, 50):6.2f} ms | p95={_percentile(vals, 95):6.2f} ms"
        )
    print("=" * 76)


def test_drainage_rainfall_coupling():
    """Test Case 1: Monotonic runoff/depth increase with rainfall & drainage silt choke."""
    for rain in (0.0, 30.0, 100.0):
        t0 = time.perf_counter()
        r = client.post(
            "/api/simulate",
            json={"rain_intensity": rain, "duration_min": 60.0, "drain_factor": 0.5},
        )
        LATENCY_SAMPLES["hydraulic_sim_ms"].append((time.perf_counter() - t0) * 1000.0)
        assert r.status_code == 200

    d_dry = flood_app.hydraulics_index.compute_depths(0.0, 60.0, 1.0)
    d_mod_clean = flood_app.hydraulics_index.compute_depths(30.0, 60.0, 1.0)
    d_mod_clog = flood_app.hydraulics_index.compute_depths(30.0, 60.0, 0.2)  # 80% silt choke
    d_ext_clean = flood_app.hydraulics_index.compute_depths(100.0, 60.0, 1.0)
    d_ext_clog = flood_app.hydraulics_index.compute_depths(100.0, 60.0, 0.2)

    mean_dry = sum(d_dry) / len(d_dry)
    mean_mod_clean = sum(d_mod_clean) / len(d_mod_clean)
    mean_mod_clog = sum(d_mod_clog) / len(d_mod_clog)
    mean_ext_clean = sum(d_ext_clean) / len(d_ext_clean)
    mean_ext_clog = sum(d_ext_clog) / len(d_ext_clog)

    assert mean_dry == 0.0
    assert mean_mod_clean < mean_mod_clog, "Clogged drains (80% silt) must produce greater flood depth at 30 mm/hr"
    assert mean_mod_clean < mean_ext_clean < mean_ext_clog, "Depth must increase monotonically with rainfall & choke"
    flooded_mod_clean = sum(1 for x in d_mod_clean if x > 7.0)
    flooded_mod_clog = sum(1 for x in d_mod_clog if x > 7.0)
    assert flooded_mod_clog >= flooded_mod_clean


def test_nowcast_timeline_and_fallback():
    """Test Case 2: 0-3h (+180m) spatial grid nowcast, clear-sky zero-fake-clouds check & <200ms fallback."""
    t0 = time.perf_counter()
    res = client.get("/api/nowcast", params={"lat": 13.0827, "lon": 80.2707})
    LATENCY_SAMPLES["nowcast_ms"].append((time.perf_counter() - t0) * 1000.0)
    assert res.status_code == 200
    data = res.json()
    assert data.get("fetched_at_ist"), "Expected explicit fetched_at_ist timestamp"
    assert "data_source" in data and "cloud_cells" in data
    horizons = [step["horizon_min"] for step in data["trajectory"]]
    assert 15 in horizons and 120 in horizons and 180 in horizons, f"Expected 0-3h (+180m) horizons, got {horizons}"

    # Verify true clear-sky behavior on 36-point spatial grid (zero fake static ocean clouds)
    async def run_clear_vs_cloudy_grid() -> tuple[dict[str, Any], dict[str, Any]]:
        om = OpenMeteoClient()
        mosdac = MosdacClient(username="", password="")
        imd = IMDChennaiClient()
        orch = NowcastOrchestrator(open_meteo_client=om, mosdac_client=mosdac, imd_client=imd)
        now_iso = time.strftime("%Y-%m-%dT%H:00")

        class _FakeResp:
            def __init__(self, payload: Any) -> None:
                self.status_code = 200
                self._payload = payload

            def raise_for_status(self) -> None:
                return None

            def json(self) -> Any:
                return self._payload

        def make_grid_handler(cloud_pct: float, precip: float):
            async def _fake_get(self_client: Any, url: str, *args: Any, **kwargs: Any):
                params = kwargs.get("params") or {}
                lats_param = str(params.get("latitude", ""))
                if "," in lats_param:
                    n = len(lats_param.split(","))
                    return _FakeResp([
                        {
                            "latitude": 12.75 + (i // 6) * 0.14,
                            "longitude": 79.95 + (i % 6) * 0.14,
                            "hourly": {
                                "time": [now_iso],
                                "cloud_cover": [cloud_pct],
                                "cloud_cover_low": [cloud_pct],
                                "cloud_cover_mid": [0.0],
                                "cloud_cover_high": [0.0],
                                "precipitation": [precip],
                                "rain": [precip],
                                "wind_speed_10m": [3.5],
                                "wind_direction_10m": [55.0],
                                "wind_speed_850hPa": [5.2],
                                "wind_direction_850hPa": [58.0],
                            },
                        }
                        for i in range(n)
                    ])
                if "open-meteo" in url:
                    return _FakeResp({
                        "current": {"temperature_2m": 28.0, "relative_humidity_2m": 75.0, "precipitation": precip},
                        "minutely_15": {"time": [now_iso], "wind_speed_80m": [4.0], "wind_direction_80m": [55.0], "precipitation": [precip / 4.0]},
                        "hourly": {"time": [now_iso], "cloud_cover": [cloud_pct], "cloud_cover_low": [cloud_pct], "cloud_cover_mid": [0.0], "cloud_cover_high": [0.0], "wind_speed_850hPa": [5.2], "wind_direction_850hPa": [58.0], "wind_speed_500hPa": [8.1], "wind_direction_500hPa": [68.0]},
                    })
                raise httpx.ConnectTimeout("Skip external IMD/RainViewer")
            return _fake_get

        with patch.object(httpx.AsyncClient, "get", new=make_grid_handler(0.0, 0.0)):
            clear_out = await orch.get_nowcast(13.0827, 80.2707, bypass_cache=True)

        om._spatial_cache.clear()
        with patch.object(httpx.AsyncClient, "get", new=make_grid_handler(72.0, 6.4)):
            cloudy_out = await orch.get_nowcast(13.0827, 80.2707, bypass_cache=True)

        return clear_out, cloudy_out

    clear_out, cloudy_out = asyncio.run(run_clear_vs_cloudy_grid())
    assert clear_out["cloud_cells"] == [] and clear_out["active_cells"] == [], "Clear sky must return empty cloud_cells"
    assert clear_out["data_source"].startswith("Clear Sky")
    assert clear_out["spatial_grid_summary"]["grid_points"] == 36
    assert len(cloudy_out["cloud_cells"]) == 36
    assert cloudy_out["data_source"].startswith("Live Open-Meteo Spatial Grid")

    # Simulate upstream API timeouts across Open-Meteo, MOSDAC, and IMD Chennai
    async def run_timeout_fallback() -> tuple[dict[str, Any], float]:
        om = OpenMeteoClient()
        mosdac = MosdacClient(username="demo", password="bad")
        imd = IMDChennaiClient()
        orch = NowcastOrchestrator(open_meteo_client=om, mosdac_client=mosdac, imd_client=imd)

        async def fail_get(*args: Any, **kwargs: Any):
            raise httpx.ConnectTimeout("Simulated upstream timeout")

        with patch.object(httpx.AsyncClient, "get", side_effect=fail_get), patch.object(
            httpx.AsyncClient, "post", side_effect=fail_get
        ):
            ts = time.perf_counter()
            out = await orch.get_nowcast(13.0827, 80.2707, bypass_cache=True)
            elapsed_ms = (time.perf_counter() - ts) * 1000.0
            return out, elapsed_ms

    fb_out, fb_ms = asyncio.run(run_timeout_fallback())
    LATENCY_SAMPLES["nowcast_ms"].append(fb_ms)
    assert fb_ms < 200.0, f"Fallback exceeded 200ms budget: {fb_ms:.2f}ms"
    assert fb_out["sources"]["open_meteo"]["status"] == "fallback"
    assert fb_out["sources"]["mosdac"]["status"] == "fallback"
    assert fb_out["cloud_cells"] == []
    assert 0.0 <= fb_out["fused_vector"]["bearing_deg"] < 360.0
    assert fb_out["trajectory"][-1]["horizon_min"] == 180


def test_astar_dynamic_flood_rerouting():
    """Test Case 3: Extreme storm + choked drain causes A* detour keeping depth safe in <150ms."""
    orig = (13.0418, 80.2341)  # T. Nagar
    dest = (13.060131, 80.252366)  # Apollo Childrens Hospital (Greams Road)

    dry_res = client.post(
        "/api/route",
        json={
            "start_lat": orig[0],
            "start_lon": orig[1],
            "end_lat": dest[0],
            "end_lon": dest[1],
            "rain_intensity": 0.0,
            "duration_min": 60.0,
            "drain_factor": 0.5,
            "vehicle_profile": "passenger_car",
        },
    ).json()
    assert dry_res["status"] == "success"
    dry_coords = dry_res["safe_route"]["coordinates"]
    mid_lon, mid_lat = dry_coords[len(dry_coords) // 2]

    # Pick a manhole right along the baseline route and choke it + trigger 95 mm/hr storm
    nearby = client.get("/api/nearby-assets", params={"lat": mid_lat, "lon": mid_lon, "radius_m": 400}).json()
    assert nearby["manholes"], "Expected a manhole along T. Nagar -> Apollo corridor"
    choke_id = nearby["manholes"][0]["id"]
    was_blocked = choke_id in flood_app.manhole_mgr._blocked_ids

    rewards_path = Path(flood_app.rewards_store.store_path)
    rewards_snapshot = rewards_path.read_bytes() if rewards_path.exists() else None
    try:
        client.post(
            "/api/manhole/report",
            json={
                "id": choke_id,
                "notes": "Test E2E storm choke",
                "citizen_id": "CIT-ARJUN-2026",
                "citizen_name": "Arjun K.",
            },
        )
        t0 = time.perf_counter()
        storm_res = client.post(
            "/api/route",
            json={
                "start_lat": orig[0],
                "start_lon": orig[1],
                "end_lat": dest[0],
                "end_lon": dest[1],
                "rain_intensity": 95.0,
                "duration_min": 60.0,
                "drain_factor": 0.4,
                "vehicle_profile": "passenger_car",
            },
        ).json()
        route_ms = (time.perf_counter() - t0) * 1000.0
        LATENCY_SAMPLES["astar_route_ms"].append(route_ms)

        assert storm_res["status"] == "success"
        assert route_ms < 150.0, f"A* route took {route_ms:.1f}ms (>= 150ms)"
        safe = storm_res["safe_route"]
        norm = storm_res["normal_route"]
        assert safe["coordinates"] != dry_coords, "Safe route must actively detour around flooded roads"
        assert safe["max_depth_cm"] <= 12.0, f"Passenger car route exceeded 12cm safety threshold: {safe['max_depth_cm']}cm"
        assert safe["max_depth_cm"] <= norm["max_depth_cm"]
    finally:
        if not was_blocked:
            client.post("/api/manhole/resolve", json={"id": choke_id})
        client.post("/api/simulate", json={"rain_intensity": 25.0, "duration_min": 60.0, "drain_factor": 0.5})
        if rewards_snapshot is not None:
            rewards_path.write_bytes(rewards_snapshot)
            flood_app.rewards_store._load_or_seed()


def test_manhole_report_recalibration():
    """Test Case 4: Reporting a blocked manhole increases predicted flood depth on adjacent roads."""
    # Establish moderate storm baseline first
    client.post("/api/simulate", json={"rain_intensity": 35.0, "duration_min": 60.0, "drain_factor": 0.5})
    sample = client.get("/api/nearby-assets", params={"lat": 13.0418, "lon": 80.2341, "radius_m": 500}).json()
    clean_mhs = [m for m in sample["manholes"] if m["status"] == "CLEAN"]
    assert clean_mhs, "Expected clean manholes near T. Nagar"
    target = clean_mhs[0]

    before = client.get("/api/road-depth", params={"lat": target["lat"], "lon": target["lon"]}).json()
    rewards_path = Path(flood_app.rewards_store.store_path)
    rewards_snapshot = rewards_path.read_bytes() if rewards_path.exists() else None
    try:
        rep = client.post(
            "/api/manhole/report",
            json={
                "id": target["id"],
                "notes": "Simulated E2E silt blockage",
                "citizen_id": "CIT-ARJUN-2026",
                "citizen_name": "Arjun K.",
            },
        ).json()
        assert rep["status"] == "success" and rep["affected_roads"] > 0

        after = client.get("/api/road-depth", params={"lat": target["lat"], "lon": target["lon"]}).json()
        assert after["choked"] is True
        assert after["depth_cm"] > before["depth_cm"], (
            f"Expected adjacent road depth to rise after manhole choke: before={before['depth_cm']}, after={after['depth_cm']}"
        )
    finally:
        client.post("/api/manhole/resolve", json={"id": target["id"]})
        client.post("/api/simulate", json={"rain_intensity": 25.0, "duration_min": 60.0, "drain_factor": 0.5})
        if rewards_snapshot is not None:
            rewards_path.write_bytes(rewards_snapshot)
            flood_app.rewards_store._load_or_seed()


def test_citizen_2km_radius_filtering():
    """Test Case 5: /api/nearby-assets filters strictly <= 2.0 km and keeps payload < 250 KB."""
    lat, lon, radius_m = 13.0418, 80.2341, 2000.0
    resp = None
    for _ in range(3):
        t0 = time.perf_counter()
        resp = client.get("/api/nearby-assets", params={"lat": lat, "lon": lon, "radius_m": radius_m})
        LATENCY_SAMPLES["spatial_2km_ms"].append((time.perf_counter() - t0) * 1000.0)
        assert resp.status_code == 200
    assert resp is not None

    data = resp.json()
    payload_kb = len(resp.content) / 1024.0
    assert payload_kb < 250.0, f"Payload too large: {payload_kb:.1f} KB"
    assert data["counts"]["manholes"] < 2000
    assert all(_haversine_scalar_m(lat, lon, m["lat"], m["lon"]) <= radius_m + 1.0 for m in data["manholes"])
    assert all(_haversine_scalar_m(lat, lon, h["lat"], h["lon"]) <= radius_m + 1.0 for h in data["hospitals"])


def test_50m_geofence_and_live_camera_proof():
    """Test Case 6: Enforce 50m GPS geofence, camera-only capture, and Before/After proof storage."""
    sample = client.get("/api/nearby-assets", params={"lat": 13.0418, "lon": 80.2341, "radius_m": 500}).json()
    clean_mhs = [m for m in sample["manholes"] if m["status"] == "CLEAN"]
    assert clean_mhs, "Expected clean manholes near T. Nagar"
    target = clean_mhs[0]

    incidents_path = Path("manhole_incidents.json")
    incidents_snapshot = incidents_path.read_bytes() if incidents_path.exists() else None
    rewards_path = Path(flood_app.rewards_store.store_path)
    rewards_snapshot = rewards_path.read_bytes() if rewards_path.exists() else None

    # Tiny valid 1x1 PNG data URI
    tiny_img = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
    created_files: list[str] = []

    try:
        # 1. Reject gallery uploads
        bad_mode = client.post(
            "/api/manhole/report",
            json={
                "id": target["id"],
                "notes": "Gallery test",
                "citizen_id": "CIT-ARJUN-2026",
                "citizen_name": "Arjun K.",
                "reporter_lat": target["lat"],
                "reporter_lon": target["lon"],
                "capture_mode": "gallery",
                "proof_image_base64": tiny_img,
            },
        )
        assert bad_mode.status_code == 400

        # 2. Reject citizen > 50m away (~280m offset) without demo_override
        too_far = client.post(
            "/api/manhole/report",
            json={
                "id": target["id"],
                "notes": "Far away report",
                "citizen_id": "CIT-ARJUN-2026",
                "citizen_name": "Arjun K.",
                "reporter_lat": target["lat"] + 0.0025,
                "reporter_lon": target["lon"],
                "capture_mode": "live_camera",
                "demo_override": False,
                "proof_image_base64": tiny_img,
            },
        )
        assert too_far.status_code == 400

        # 3. Accept on-site <= 50m live camera report & record PENDING credits
        ok_rep = client.post(
            "/api/manhole/report",
            json={
                "id": target["id"],
                "notes": "Verified on-site silt blockage",
                "citizen_id": "CIT-ARJUN-2026",
                "citizen_name": "Arjun K.",
                "reporter_lat": target["lat"] + 0.0001,
                "reporter_lon": target["lon"],
                "capture_mode": "live_camera",
                "demo_override": False,
                "proof_image_base64": tiny_img,
            },
        )
        assert ok_rep.status_code == 200, ok_rep.text
        rep_data = ok_rep.json()
        assert rep_data["credits_status"] == "PENDING"
        assert rep_data["reward_unlocked"] is False
        assert rep_data["before_photo_url"].startswith("/uploads/proofs/")
        before_disk = os.path.join("static", rep_data["before_photo_url"].lstrip("/"))
        assert os.path.exists(before_disk)
        created_files.append(before_disk)

        # 4. Reject Admin resolution > 50m away without demo_override
        bad_res = client.post(
            "/api/manhole/resolve",
            json={
                "id": target["id"],
                "notes": "Remote clear attempt",
                "reporter_lat": target["lat"] + 0.003,
                "reporter_lon": target["lon"],
                "capture_mode": "live_camera",
                "demo_override": False,
                "proof_image_base64": tiny_img,
            },
        )
        assert bad_res.status_code == 400

        # 5. Accept Admin Demo GPS Override + After-Fix proof
        ok_res = client.post(
            "/api/manhole/resolve",
            json={
                "id": target["id"],
                "notes": "Debris cleared on site",
                "reporter_lat": target["lat"],
                "reporter_lon": target["lon"],
                "distance_m": 11.4,
                "capture_mode": "live_camera",
                "demo_override": True,
                "proof_image_base64": tiny_img,
            },
        )
        assert ok_res.status_code == 200, ok_res.text
        res_data = ok_res.json()
        assert res_data["after_photo_url"].startswith("/uploads/proofs/")
        after_disk = os.path.join("static", res_data["after_photo_url"].lstrip("/"))
        assert os.path.exists(after_disk)
        created_files.append(after_disk)
    finally:
        client.post("/api/manhole/resolve", json={"id": target["id"]})
        if incidents_snapshot is not None:
            incidents_path.write_bytes(incidents_snapshot)
            flood_app.manhole_mgr.incidents.pop(target["id"], None)
        if rewards_snapshot is not None:
            rewards_path.write_bytes(rewards_snapshot)
            flood_app.rewards_store._load_or_seed()
        for fpath in created_files:
            if os.path.exists(fpath):
                try:
                    os.remove(fpath)
                except OSError:
                    pass


def test_civic_rewards_2km_unlock_and_redeem():
    """Test Case 7: Verified citizen report -> +50 credit award -> 2 km store voucher redemption under citizen name."""
    sample = client.get("/api/nearby-assets", params={"lat": 13.0418, "lon": 80.2341, "radius_m": 500}).json()
    clean_mhs = [m for m in sample["manholes"] if m["status"] == "CLEAN"]
    assert clean_mhs, "Expected clean manholes near T. Nagar"
    target = clean_mhs[0]

    incidents_path = Path("manhole_incidents.json")
    incidents_snapshot = incidents_path.read_bytes() if incidents_path.exists() else None
    rewards_path = Path(flood_app.rewards_store.store_path)
    rewards_snapshot = rewards_path.read_bytes() if rewards_path.exists() else None

    try:
        # 1. Unauthenticated report rejected (401) while map/routing stay open
        unauth = client.post(
            "/api/manhole/report",
            json={"id": target["id"], "notes": "Unauthenticated test"},
        )
        assert unauth.status_code == 401
        assert unauth.json()["code"] == "CITIZEN_AUTH_REQUIRED"

        # 2. Verified Citizen Sign-In
        sess = client.post(
            "/api/citizen/session",
            json={"citizen_id": "CIT-PRIYA-2026", "citizen_name": "Priya Nair", "mobile": "+91 98400 11223"},
        )
        assert sess.status_code == 200
        assert sess.json()["citizen"]["available_credits"] == 0

        # 3. Citizen report (demo_override=False) records +50 Pending Verification
        rep = client.post(
            "/api/manhole/report",
            json={
                "id": target["id"],
                "notes": "Verified camera drain choke",
                "citizen_id": "CIT-PRIYA-2026",
                "citizen_name": "Priya Nair",
                "reporter_lat": target["lat"],
                "reporter_lon": target["lon"],
                "capture_mode": "live_camera",
                "demo_override": False,
            },
        )
        assert rep.status_code == 200, rep.text
        assert rep.json()["credits_status"] == "PENDING"
        assert rep.json()["pending_credits"] == 50
        assert rep.json()["available_credits"] == 0

        # 4. Admin verify awards +50 Civic Credits to Priya Nair
        ver = client.post("/api/manhole/verify", json={"id": target["id"]})
        assert ver.status_code == 200, ver.text
        awarded = ver.json().get("awarded_credits") or []
        assert awarded and awarded[0]["citizen_name"] == "Priya Nair" and awarded[0]["available_credits"] == 50

        # 5. GET /api/rewards/store returns 50 credits + <= 2 km offers
        store = client.get(
            "/api/rewards/store",
            params={"lat": 13.0418, "lon": 80.2341, "citizen_id": "CIT-PRIYA-2026", "citizen_name": "Priya Nair"},
        )
        assert store.status_code == 200
        sdata = store.json()
        assert sdata["citizen"]["available_credits"] == 50
        assert sdata["citizen"]["pending_credits"] == 0
        partners = sdata["partners"]
        assert partners and all(p["distance_km"] <= 2.0 for p in partners)
        affordable = next(p for p in partners if p["credit_cost"] <= 50)

        # 6. Redeem 50 Credit offer -> named ACTIVE coupon issued
        red = client.post(
            "/api/rewards/redeem",
            json={
                "citizen_id": "CIT-PRIYA-2026",
                "citizen_name": "Priya Nair",
                "partner_id": affordable["id"],
                "lat": 13.0418,
                "lon": 80.2341,
            },
        )
        assert red.status_code == 200, red.text
        voucher = red.json()["voucher"]
        assert voucher["issued_to"] == "Priya Nair"
        assert voucher["status"] == "ACTIVE"
        assert red.json()["citizen"]["available_credits"] == 50 - affordable["credit_cost"]
        code = voucher["voucher_code"]
        assert re.match(r"^FF-[A-Z0-9]{4}-2026$", code), f"Unexpected code format: {code}"

        # 7. Shopkeeper marks coupon USED; double-use rejected with HTTP 409
        use1 = client.post("/api/rewards/use-voucher", json={"voucher_code": code, "citizen_id": "CIT-PRIYA-2026"})
        assert use1.status_code == 200, use1.text
        assert use1.json()["voucher"]["status"] == "USED"

        use2 = client.post("/api/rewards/use-voucher", json={"voucher_code": code, "citizen_id": "CIT-PRIYA-2026"})
        assert use2.status_code == 409
        assert use2.json()["code"] == "ALREADY_USED"
    finally:
        client.post("/api/manhole/resolve", json={"id": target["id"]})
        if incidents_snapshot is not None:
            incidents_path.write_bytes(incidents_snapshot)
            flood_app.manhole_mgr.incidents.pop(target["id"], None)
        if rewards_snapshot is not None:
            rewards_path.write_bytes(rewards_snapshot)
            flood_app.rewards_store._load_or_seed()


def test_frontend_routes_and_ui_contracts():
    """Test Case 7: Frontend routes load HTTP 200, zero GIS-editor bloat, and 100% DOM ID parity."""
    for path in (
        "/",
        "/admin",
        "/style.css",
        "/admin.css",
        "/img/floodforge-logo.png",
        "/js/app.js",
        "/js/cloudCanvasLayer.js",
        "/js/cameraProof.js",
        "/js/tourController.js",
        "/admin.js",
        "/api/rewards/store",
        "/api/rewards",
    ):
        r = client.get(path)
        assert r.status_code == 200, f"{path} returned {r.status_code}"

    forbidden = re.compile(
        r"draw-ward|ward-from-road|add-manhole|add-marking|vertex-handle|midpoint-handle|edit-ward-controls|marking-palette|entity-dialog|findWardAt|renderWards|renderMarkings"
    )
    for fp in ["static/index.html", "static/admin.html", "static/admin.css", "static/admin.js"] + glob.glob("static/js/*.js"):
        txt = Path(fp).read_text(encoding="utf-8")
        assert not forbidden.search(txt), f"Found leftover GIS editor bloat in {fp}"

    for html_path, js_paths in [
        ("static/index.html", glob.glob("static/js/*.js")),
        ("static/admin.html", ["static/admin.js"]),
    ]:
        html = Path(html_path).read_text(encoding="utf-8")
        assert '<input type="file"' not in html and "<input type='file'" not in html, f"{html_path} must not contain static file/gallery input"
        assert "driver.js@1.3.1/dist/driver.css" in html, f"{html_path} missing Driver.js CSS CDN"
        assert "driver.js@1.3.1/dist/driver.js.iife.js" in html, f"{html_path} missing Driver.js IIFE CDN"
        assert "cloudCanvasLayer.js" in html, f"{html_path} missing cloudCanvasLayer.js"
        assert "cameraProof.js" in html, f"{html_path} missing cameraProof.js"
        assert 'rel="icon"' in html and "/img/floodforge-logo.png" in html, f"{html_path} missing logo or favicon"
        assert 'id="btn-interactive-tour"' in html, f"{html_path} missing #btn-interactive-tour button"
        ids = set(re.findall(r'id=["\']([^"\']+)["\']', html))
        for jp in js_paths:
            js = Path(jp).read_text(encoding="utf-8")
            for ref in set(re.findall(r'getElementById\(["\']([^"\']+)["\']\)', js)):
                assert ref in ids, f"{jp} references missing DOM id '{ref}' not in {html_path}"

    citizen_html = Path("static/index.html").read_text(encoding="utf-8")
    assert "Citizen Map" in citizen_html and "Municipal Admin" in citizen_html
    assert "Citizen Safe View" not in citizen_html, "Duplicate header role toggle must remain removed"
    assert "Layer &amp; Telemetry Matrix" not in citizen_html and "Test Mode" not in citizen_html
    assert 'id="citizen-area-status"' in citizen_html
    assert 'id="btn-open-report-modal"' in citizen_html
    assert 'id="report-geofence-badge"' in citizen_html
    assert 'id="chk-citizen-demo-gps"' in citizen_html
    assert 'id="citizen-auth-modal"' in citizen_html
    assert 'id="btn-demo-citizen-login"' in citizen_html
    assert 'id="btn-rewards-wallet"' in citizen_html
    rewards_html = Path("static/rewards.html").read_text(encoding="utf-8")
    for rw_id in (
        'id="rw-tab-store"',
        'id="rw-tab-coupons"',
        'id="rw-deals-grid"',
        'id="rw-tickets-grid"',
        'id="rw-ledger-list"',
    ):
        assert rw_id in rewards_html, f"Missing dedicated /rewards storefront element {rw_id}"
    for audit_id in (
        'id="street-card"',
        'id="disp-name"',
        'id="disp-elev"',
        'id="disp-flow"',
        'id="disp-surface"',
        'id="disp-intake"',
        'id="disp-depth"',
        'id="disp-clearance"',
        'id="disp-status"',
        'id="btn-avoid-street"',
        'id="btn-report-street-drain"',
        'id="btn-brand-welcome"',
        'id="btn-welcome-guide"',
        'id="welcome-overview-backdrop"',
        'id="welcome-overview-modal"',
        'id="btn-welcome-start-tour"',
        'id="btn-welcome-continue"',
    ):
        assert audit_id in citizen_html, f"Missing Citizen Overview / Street Audit DOM element {audit_id}"
    assert "floodforge_welcome_seen" in Path("static/js/tourController.js").read_text(encoding="utf-8")
    assert 'id="btn-map-layers"' in citizen_html
    assert 'id="map-layers-popover"' in citizen_html
    for layer_key in ("roads", "manholes", "hospitals", "nowcast"):
        assert f'data-layer-toggle="{layer_key}"' in citizen_html

    assert 'data-bm="positron"' not in citizen_html and 'data-bm="dark"' not in citizen_html
    assert 'class="bm-btn active" data-bm="roadmap"' in citizen_html
    admin_html = Path("static/admin.html").read_text(encoding="utf-8")
    assert 'data-bm="dark"' not in admin_html
    assert 'class="bm-btn active" data-bm="roadmap"' in admin_html

    assert 'id="coupling-chart-card"' in admin_html
    assert 'id="coupling-chart-canvas"' in admin_html
    assert 'id="coupling-cap-badge"' in admin_html
    assert 'id="admin-resolve-modal"' in admin_html
    assert 'id="adm-resolve-geofence-badge"' in admin_html
    assert 'id="chk-adm-demo-gps"' in admin_html
    assert 'id="list-resolved-audits"' in admin_html
    admin_js = Path("static/admin.js").read_text(encoding="utf-8")
    assert "+50 Civic Credits on Verify" in admin_js

    tour_js = Path("static/js/tourController.js").read_text(encoding="utf-8")
    assert "floodforge_tour_completed" in tour_js
    assert "Step {{current}} of {{total}}" in tour_js
    assert "btn-interactive-tour" in tour_js

    cloud_js = Path("static/js/cloudCanvasLayer.js").read_text(encoding="utf-8")
    assert "156543.03392" in cloud_js
    assert "(15.5 - zoom) / 2.0" in cloud_js
    assert "altitudeAlpha <= 0.15" in cloud_js


def test_community_backing_activity_and_privacy():
    """Verify community upvotes ('I See This Too'), duplicate guard, activity/reject/delete & photo privacy hook."""
    from services.photo_privacy import scrub_photo_privacy

    assert scrub_photo_privacy(b"") == b""
    assert isinstance(scrub_photo_privacy(b"not-an-image"), bytes)

    sample = flood_app.manhole_mgr.query_viewport(13.035, 80.228, 13.048, 80.240, zoom=16, limit=50)
    clean_mhs = [m for m in sample.get("manholes", []) if m.get("status") == "CLEAN"]
    assert clean_mhs, "Expected clean manhole in T. Nagar for community test"
    mh_id = clean_mhs[0]["id"]
    mh_lat, mh_lon = clean_mhs[0]["lat"], clean_mhs[0]["lon"]

    # Save & restore incident/reward state + clean test proof file
    inc_path = Path("manhole_incidents.json")
    inc_snap = inc_path.read_bytes() if inc_path.exists() else None
    rewards_path = Path(flood_app.rewards_store.store_path)
    rewards_snap = rewards_path.read_bytes() if rewards_path.exists() else None
    flood_app.manhole_mgr.incidents.pop(mh_id, None)
    flood_app.manhole_mgr._blocked_ids.discard(mh_id)
    proof_url = ""
    try:
        proof_b64 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="
        # User A submits report (50m geofence passes via demo_override)
        r_a = client.post(
            "/api/manhole/report",
            json={
                "id": mh_id,
                "notes": "[Blocked Drain] Silt accumulation",
                "citizen_id": "CIT-USER-A",
                "citizen_name": "User A",
                "proof_image_base64": proof_b64,
                "reporter_lat": mh_lat,
                "reporter_lon": mh_lon,
                "capture_mode": "live_camera",
                "demo_override": True,
            },
        )
        assert r_a.status_code == 200
        d_a = r_a.json()
        proof_url = d_a.get("before_photo_url", "")
        assert d_a["community_status"] == "PENDING"
        assert d_a["confirmations"] == 1

        # Duplicate vote by User A must be blocked (409)
        dup = client.post(f"/api/manhole/{mh_id}/confirm", json={"citizen_id": "CIT-USER-A", "citizen_name": "User A"})
        assert dup.status_code == 409
        assert dup.json()["code"] == "ALREADY_CONFIRMED"

        # User B confirms -> 2/3 PENDING
        c_b = client.post(f"/api/manhole/{mh_id}/confirm", json={"citizen_id": "CIT-USER-B", "citizen_name": "User B"})
        assert c_b.status_code == 200
        assert c_b.json()["confirmations"] == 2
        assert c_b.json()["community_status"] == "PENDING"

        # Duplicate vote by User B must be blocked (409)
        dup_b = client.post(f"/api/manhole/{mh_id}/confirm", json={"citizen_id": "CIT-USER-B", "citizen_name": "User B"})
        assert dup_b.status_code == 409

        # User C confirms -> 3/3 upgrades to COMMUNITY_VERIFIED
        c_c = client.post(f"/api/manhole/{mh_id}/confirm", json={"citizen_id": "CIT-USER-C", "citizen_name": "User C"})
        assert c_c.status_code == 200
        c_c_json = c_c.json()
        assert c_c_json["confirmations"] == 3
        assert c_c_json["community_status"] == "COMMUNITY_VERIFIED"
        assert c_c_json["verified"] is True

        # Non-owner cannot delete; verified cannot be deleted; owner can delete PENDING/REJECTED after reject
        del_non_owner = client.delete(f"/api/manhole/{mh_id}", params={"citizen_id": "CIT-USER-B"})
        assert del_non_owner.status_code == 403

        rej = client.post(f"/api/admin/manholes/{mh_id}/reject", json={"reason": "Photo unclear"})
        assert rej.status_code == 200
        assert rej.json()["community_status"] == "REJECTED"

        act = client.get("/api/citizen/activity", params={"citizen_id": "CIT-USER-A"})
        assert act.status_code == 200
        match = [it for it in act.json()["activities"] if it["id"] == mh_id]
        assert match and match[0]["status"] == "REJECTED" and match[0]["rejection_reason"] == "Photo unclear"

        del_owner = client.delete(f"/api/manhole/{mh_id}", params={"citizen_id": "CIT-USER-A"})
        assert del_owner.status_code == 200
    finally:
        if proof_url.startswith("/uploads/proofs/"):
            p = Path("static") / proof_url.lstrip("/")
            if p.exists():
                p.unlink()
        if inc_snap is not None:
            inc_path.write_bytes(inc_snap)
            flood_app.manhole_mgr.load_incidents()
            flood_app._sync_choked_manholes_and_recalibrate()
        if rewards_snap is not None:
            rewards_path.write_bytes(rewards_snap)
            flood_app.rewards_store._load_or_seed()


def test_manhole_complaint_history_and_resolution_avg():
    """Verify full per-manhole complaint history preservation across multiple report->resolve cycles."""
    sample = flood_app.manhole_mgr.query_viewport(13.035, 80.228, 13.048, 80.240, zoom=16, limit=50)
    clean_mhs = [m for m in sample.get("manholes", []) if m.get("status") == "CLEAN"]
    assert clean_mhs
    mh_id = clean_mhs[0]["id"]
    mh_lat, mh_lon = clean_mhs[0]["lat"], clean_mhs[0]["lon"]

    inc_path = Path("manhole_incidents.json")
    inc_snap = inc_path.read_bytes() if inc_path.exists() else None
    rewards_path = Path(flood_app.rewards_store.store_path)
    rewards_snap = rewards_path.read_bytes() if rewards_path.exists() else None
    flood_app.manhole_mgr.incidents.pop(mh_id, None)
    flood_app.manhole_mgr._blocked_ids.discard(mh_id)

    try:
        # Cycle 1: Report -> Confirm -> Resolve
        r1 = client.post(
            "/api/manhole/report",
            json={
                "id": mh_id,
                "notes": "Cycle 1 blockage",
                "citizen_id": "CIT-HIST-1",
                "citizen_name": "Hist One",
                "reporter_lat": mh_lat,
                "reporter_lon": mh_lon,
                "demo_override": True,
            },
        )
        assert r1.status_code == 200
        client.post(f"/api/manhole/{mh_id}/confirm", json={"citizen_id": "CIT-HIST-2", "citizen_name": "Hist Two"})
        client.post(f"/api/manhole/{mh_id}/confirm", json={"citizen_id": "CIT-HIST-3", "citizen_name": "Hist Three"})
        res1 = client.post(
            "/api/manhole/resolve",
            json={"id": mh_id, "notes": "Desilted cycle 1", "demo_override": True},
        )
        assert res1.status_code == 200

        # Cycle 2: Re-report same manhole without losing Cycle 1 history
        r2 = client.post(
            "/api/manhole/report",
            json={
                "id": mh_id,
                "notes": "Cycle 2 blockage",
                "citizen_id": "CIT-HIST-2",
                "citizen_name": "Hist Two",
                "reporter_lat": mh_lat,
                "reporter_lon": mh_lon,
                "demo_override": True,
            },
        )
        assert r2.status_code == 200

        hist_resp = client.get(f"/api/manholes/{mh_id}/history")
        assert hist_resp.status_code == 200
        h = hist_resp.json()
        assert h["id"] == mh_id
        assert h["total_complaints"] == 2
        assert h["last_reported_at"]
        assert h["avg_resolution_hours"] is not None and h["avg_resolution_hours"] >= 0.0
        event_types = [ev["event_type"] for ev in h["history"]]
        assert event_types.count("REPORTED") == 2
        assert "CONFIRMED" in event_types
        assert "COMMUNITY_VERIFIED" in event_types
        assert "RESOLVED" in event_types
    finally:
        if inc_snap is not None:
            inc_path.write_bytes(inc_snap)
            flood_app.manhole_mgr.load_incidents()
            flood_app._sync_choked_manholes_and_recalibrate()
        if rewards_snap is not None:
            rewards_path.write_bytes(rewards_snap)
            flood_app.rewards_store._load_or_seed()


def test_research_realtime_sync_and_simulation_modes():
    """Verify Research Lab /api/research/area-brief supports both live Chennai sync and custom simulation."""
    r_live = client.get(
        "/api/research/area-brief",
        params={"lat": 13.0418, "lon": 80.2341, "rain_intensity": 95, "sync_live": "true"},
    )
    assert r_live.status_code == 200
    d_live = r_live.json()
    assert d_live["parameters"]["mode"] == "realtime"
    assert d_live["parameters"]["sync_live"] is True
    assert d_live["parameters"]["rain_intensity"] == d_live["nowcast_meta"]["live_rain_mm_hr"]

    r_sim = client.get(
        "/api/research/area-brief",
        params={"lat": 13.0418, "lon": 80.2341, "rain_intensity": 95, "drain_factor": 0.2, "sync_live": "false"},
    )
    assert r_sim.status_code == 200
    d_sim = r_sim.json()
    assert d_sim["parameters"]["mode"] == "simulation"
    assert d_sim["parameters"]["sync_live"] is False
    assert d_sim["parameters"]["rain_intensity"] == 95.0
    assert d_sim["impact"]["flooded_roads"] > 0

    research_html = Path("static/research.html").read_text(encoding="utf-8")
    assert 'id="rs-sync-live"' in research_html
    assert 'id="rs-sync-btn"' in research_html
    assert 'id="rs-mode-pill"' in research_html
