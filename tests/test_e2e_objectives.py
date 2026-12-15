"""Comprehensive SIH 2026 (SIH26085) E2E Objectives & Performance Benchmark Suite."""
from __future__ import annotations

import asyncio
import glob
import math
import os
import re
import statistics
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
    """Test Case 2: 0-3 hour (+180m) nowcast progression & <200ms graceful upstream failure fallback."""
    t0 = time.perf_counter()
    res = client.get("/api/nowcast", params={"lat": 13.0827, "lon": 80.2707})
    LATENCY_SAMPLES["nowcast_ms"].append((time.perf_counter() - t0) * 1000.0)
    assert res.status_code == 200
    data = res.json()
    horizons = [step["horizon_min"] for step in data["trajectory"]]
    assert 15 in horizons and 120 in horizons and 180 in horizons, f"Expected 0-3h (+180m) horizons, got {horizons}"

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

    try:
        client.post("/api/manhole/report", json={"id": choke_id, "notes": "Test E2E storm choke"})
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


def test_manhole_report_recalibration():
    """Test Case 4: Reporting a blocked manhole increases predicted flood depth on adjacent roads."""
    # Establish moderate storm baseline first
    client.post("/api/simulate", json={"rain_intensity": 35.0, "duration_min": 60.0, "drain_factor": 0.5})
    sample = client.get("/api/nearby-assets", params={"lat": 13.0418, "lon": 80.2341, "radius_m": 500}).json()
    clean_mhs = [m for m in sample["manholes"] if m["status"] == "CLEAN"]
    assert clean_mhs, "Expected clean manholes near T. Nagar"
    target = clean_mhs[0]

    before = client.get("/api/road-depth", params={"lat": target["lat"], "lon": target["lon"]}).json()
    try:
        rep = client.post(
            "/api/manhole/report",
            json={"id": target["id"], "notes": "Simulated E2E silt blockage"},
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


def test_citizen_2km_radius_filtering():
    """Test Case 5: /api/nearby-assets filters strictly <= 2.0 km and keeps payload < 250 KB."""
    lat, lon, radius_m = 13.0418, 80.2341, 2000.0
    for _ in range(3):
        t0 = time.perf_counter()
        resp = client.get("/api/nearby-assets", params={"lat": lat, "lon": lon, "radius_m": radius_m})
        LATENCY_SAMPLES["spatial_2km_ms"].append((time.perf_counter() - t0) * 1000.0)
        assert resp.status_code == 200

    data = resp.json()
    payload_kb = len(resp.content) / 1024.0
    assert payload_kb < 250.0, f"Payload too large: {payload_kb:.1f} KB"
    assert data["counts"]["manholes"] < 2000
    assert all(_haversine_scalar_m(lat, lon, m["lat"], m["lon"]) <= radius_m + 1.0 for m in data["manholes"])
    assert all(_haversine_scalar_m(lat, lon, h["lat"], h["lon"]) <= radius_m + 1.0 for h in data["hospitals"])


def test_frontend_routes_and_ui_contracts():
    """Test Case 6: Frontend routes load HTTP 200, zero GIS-editor bloat, and 100% DOM ID parity."""
    for path in ("/", "/admin", "/style.css", "/admin.css", "/img/floodforge-logo.png", "/js/app.js", "/js/cloudCanvasLayer.js", "/js/tourController.js", "/admin.js"):
        r = client.get(path)
        assert r.status_code == 200, f"{path} returned {r.status_code}"

    forbidden = re.compile(
        r"draw-ward|ward-from-road|add-manhole|add-marking|vertex-handle|midpoint-handle|edit-ward-controls|marking-palette|entity-dialog|findWardAt|renderWards|renderMarkings"
    )
    for fp in ["static/index.html", "static/admin.html", "static/admin.css", "static/admin.js"] + glob.glob("static/js/*.js"):
        txt = open(fp, encoding="utf-8").read()
        assert not forbidden.search(txt), f"Found leftover GIS editor bloat in {fp}"

    for html_path, js_paths in [
        ("static/index.html", glob.glob("static/js/*.js")),
        ("static/admin.html", ["static/admin.js"]),
    ]:
        html = open(html_path, encoding="utf-8").read()
        assert "driver.js@1.3.1/dist/driver.css" in html, f"{html_path} missing Driver.js CSS CDN"
        assert "driver.js@1.3.1/dist/driver.js.iife.js" in html, f"{html_path} missing Driver.js IIFE CDN"
        assert "cloudCanvasLayer.js" in html, f"{html_path} missing cloudCanvasLayer.js"
        assert 'rel="icon"' in html and "/img/floodforge-logo.png" in html, f"{html_path} missing logo or favicon"
        assert 'id="btn-interactive-tour"' in html, f"{html_path} missing #btn-interactive-tour button"
        ids = set(re.findall(r'id=["\']([^"\']+)["\']', html))
        for jp in js_paths:
            js = open(jp, encoding="utf-8").read()
            for ref in set(re.findall(r'getElementById\(["\']([^"\']+)["\']\)', js)):
                assert ref in ids, f"{jp} references missing DOM id '{ref}' not in {html_path}"

    citizen_html = open("static/index.html", encoding="utf-8").read()
    assert "Citizen Map" in citizen_html and "Municipal Admin" in citizen_html
    assert "Citizen Safe View" not in citizen_html, "Duplicate header role toggle must remain removed"
    assert "Layer &amp; Telemetry Matrix" not in citizen_html and "Test Mode" not in citizen_html
    assert 'id="citizen-area-status"' in citizen_html
    assert 'id="btn-open-report-modal"' in citizen_html
    assert 'id="btn-avoid-street"' in citizen_html
    assert 'id="btn-map-layers"' in citizen_html
    assert 'id="map-layers-popover"' in citizen_html
    for layer_key in ("roads", "manholes", "hospitals", "nowcast"):
        assert f'data-layer-toggle="{layer_key}"' in citizen_html

    assert 'data-bm="positron"' not in citizen_html and 'data-bm="dark"' not in citizen_html
    assert 'class="bm-btn active" data-bm="roadmap"' in citizen_html
    admin_html = open("static/admin.html", encoding="utf-8").read()
    assert 'data-bm="dark"' not in admin_html
    assert 'class="bm-btn active" data-bm="roadmap"' in admin_html

    assert 'id="coupling-chart-card"' in admin_html
    assert 'id="coupling-chart-canvas"' in admin_html
    assert 'id="coupling-cap-badge"' in admin_html

    tour_js = open("static/js/tourController.js", encoding="utf-8").read()
    assert "floodforge_tour_completed" in tour_js
    assert "Step {{current}} of {{total}}" in tour_js
    assert "btn-interactive-tour" in tour_js

    cloud_js = open("static/js/cloudCanvasLayer.js", encoding="utf-8").read()
    assert "156543.03392" in cloud_js
    assert "(15.5 - zoom) / 2.0" in cloud_js
    assert "altitudeAlpha <= 0.15" in cloud_js
