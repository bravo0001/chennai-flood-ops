"""End-to-end verification for FloodForge 2km spatial radius filtering & payload reduction."""
from __future__ import annotations

import json
import os
import sys
import time
import requests

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from engine.spatial_index import _haversine_scalar_m

BASE_URL = "http://127.0.0.1:8000"


def main() -> None:
    s = requests.Session()
    s.trust_env = False

    # Sample Chennai coordinate: T. Nagar
    lat, lon, radius_m = 13.0418, 80.2341, 2000.0
    t0 = time.perf_counter()
    resp = s.get(f"{BASE_URL}/api/nearby-assets", params={"lat": lat, "lon": lon, "radius_m": radius_m}, timeout=10)
    http_ms = (time.perf_counter() - t0) * 1000.0
    assert resp.status_code == 200, f"Unexpected status {resp.status_code}"
    payload = resp.json()
    nearby_bytes = len(resp.content)

    assert payload["query_ms"] < 5.0, f"Expected < 5ms query, got {payload['query_ms']} ms"

    # Assert every returned manhole and hospital is strictly within 2.0 km and sorted by distance
    prev_d = -1.0
    for mh in payload["manholes"]:
        d = _haversine_scalar_m(lat, lon, mh["lat"], mh["lon"])
        assert d <= radius_m + 1.0, f"Manhole {mh['id']} out of 2km radius: {d:.1f}m"
        assert mh["dist_m"] >= prev_d - 0.2, "Manholes not sorted by distance"
        prev_d = mh["dist_m"]

    prev_hd = -1.0
    for h in payload["hospitals"]:
        d = _haversine_scalar_m(lat, lon, h["lat"], h["lon"])
        assert d <= radius_m + 1.0, f"Hospital {h['name']} out of 2km radius: {d:.1f}m"
        assert h["access_status"] in ("Clear", "Caution", "Blocked")
        assert h["dist_m"] >= prev_hd - 0.2, "Hospitals not sorted by distance"
        prev_hd = h["dist_m"]

    # Compare against full-city dump sizes
    full_mh = s.get(f"{BASE_URL}/api/manholes", timeout=60).content
    full_hosp = s.get(f"{BASE_URL}/api/hospitals", timeout=15).content
    full_bytes = len(full_mh) + len(full_hosp)
    reduction_pct = (1.0 - (nearby_bytes / full_bytes)) * 100.0
    assert reduction_pct > 98.0, f"Expected > 98% reduction, got {reduction_pct:.2f}%"

    # Verify /api/route includes corridor_assets
    route_resp = s.post(
        f"{BASE_URL}/api/route",
        json={"start_lat": 13.0827, "start_lon": 80.2707, "end_lat": 13.0418, "end_lon": 80.2341},
        timeout=15,
    )
    assert route_resp.status_code == 200
    route_json = route_resp.json()
    assert "corridor_assets" in route_json, "Missing corridor_assets on /api/route"
    ca = route_json["corridor_assets"]
    assert "blocked_manholes" in ca and "destination_hospitals" in ca

    # Verify Chennai geofence rejects Bay of Bengal sea points for nearby-assets and routing
    sa_resp = s.get(f"{BASE_URL}/api/service-area", timeout=5)
    assert sa_resp.status_code == 200 and len(sa_resp.json().get("polygon", [])) >= 20

    sea_assets = s.get(f"{BASE_URL}/api/nearby-assets", params={"lat": 13.35289, "lon": 81.35842}, timeout=5).json()
    assert sea_assets.get("in_service_area") is False and sea_assets["counts"]["manholes"] == 0

    sea_route = s.post(
        f"{BASE_URL}/api/route",
        json={"start_lat": 13.35289, "start_lon": 81.35842, "end_lat": 13.0418, "end_lon": 80.2341},
        timeout=5,
    ).json()
    assert sea_route.get("status") == "error", f"Expected sea route rejection, got {sea_route}"

    # Verify Cloud Nowcast still works over sea (exempt from Chennai land geofence)
    sea_nc = s.get(f"{BASE_URL}/api/nowcast", params={"lat": 13.35289, "lon": 81.35842}, timeout=10)
    assert sea_nc.status_code == 200 and "trajectory" in sea_nc.json()

    print(
        f"PASS: query_ms={payload['query_ms']}ms (HTTP {http_ms:.1f}ms), "
        f"manholes={len(payload['manholes'])}, hospitals={len(payload['hospitals'])}, "
        f"payload={nearby_bytes/1024:.1f}KB vs full={full_bytes/1024/1024:.1f}MB "
        f"({reduction_pct:.2f}% reduction), corridor_dest_hospitals={len(ca['destination_hospitals'])}, "
        f"geofence_sea_rejected=True, cloud_sea_exempt=True"
    )


if __name__ == "__main__":
    main()
