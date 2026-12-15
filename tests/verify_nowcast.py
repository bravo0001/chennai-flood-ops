"""End-to-end verification script for FloodForge ISRO MOSDAC + Open-Meteo nowcasting."""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import math
import os
from pathlib import Path
import socket
import sys
import threading
import time

import requests

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from engine.nowcast_fusion import (  # noqa: E402
    NowcastFusionEngine,
    advect_point,
    compute_time_decay_weights,
    correlate_steering_wind,
)
from services.mosdac_client import MosdacClient  # noqa: E402
from services.nowcast_orchestrator import NowcastOrchestrator  # noqa: E402
from services.open_meteo_client import (  # noqa: E402
    OpenMeteoClient,
    OpenMeteoSteeringData,
    WindVector,
    met_to_uv,
    uv_to_met,
)


def assert_legacy_removed() -> None:
    app_src = (ROOT_DIR / "app.py").read_text(encoding="utf-8")
    js_files = list((ROOT_DIR / "static").glob("*.js")) + list((ROOT_DIR / "static" / "js").glob("*.js"))
    js_src = "\n".join(p.read_text(encoding="utf-8") for p in js_files)

    forbidden = [
        ("app.py", app_src, "urllib.request"),
        ("app.py", app_src, "api.open-meteo.com"),
        ("static JS", js_src, "api.rainviewer.com"),
        ("static JS", js_src, "loadLiveRainViewerRadar"),
        ("static JS", js_src, "/api/live-weather"),
    ]
    for fname, src, token in forbidden:
        assert token not in src, f"Legacy reference '{token}' still present in {fname}"
    print("[PASS] Legacy weather/RainViewer API references cleanly removed.")


def assert_math_and_hdf5() -> None:
    # 1. Meteorological angle to U/V math
    u_n, v_n = met_to_uv(10.0, 0.0)   # Blowing from North -> Southward (v = -10)
    assert abs(u_n) < 1e-6 and abs(v_n + 10.0) < 1e-6, (u_n, v_n)
    u_e, v_e = met_to_uv(10.0, 90.0)  # Blowing from East -> Westward (u = -10)
    assert abs(u_e + 10.0) < 1e-6 and abs(v_e) < 1e-6, (u_e, v_e)
    spd, brg, hdg = uv_to_met(u_e, v_e)
    assert abs(spd - 10.0) < 1e-6 and abs(brg - 90.0) < 1e-4 and abs(hdg - 270.0) < 1e-4

    # 2. Time-decay blending weights
    assert compute_time_decay_weights(10.0) == (0.70, 0.30)
    w_mid_sat, w_mid_om = compute_time_decay_weights(75.0)
    assert abs(w_mid_sat - 0.35) < 1e-4 and abs(w_mid_om - 0.65) < 1e-4
    assert compute_time_decay_weights(130.0) == (0.0, 1.0)

    # 3. Altitude steering wind correlation
    steering = OpenMeteoSteeringData(
        lat=13.0827,
        lon=80.2707,
        fetched_at=datetime.now(timezone.utc),
        source_status="fallback",
        temp_c=28.0,
        humidity_pct=87.0,
        surface_precip_mm_hr=5.0,
        wind_80m=WindVector(5.0, 45.0, -3.5355, -3.5355),
        wind_850hpa=WindVector(10.0, 90.0, -10.0, 0.0),
        wind_500hpa=WindVector(20.0, 180.0, 0.0, 20.0),
        cloud_cover_low_pct=70.0,
        cloud_cover_mid_pct=60.0,
        cloud_cover_high_pct=40.0,
        minutely_15_precip_mm_hr={15: 6.0, 30: 8.0, 45: 10.0, 60: 9.0, 90: 7.0, 120: 4.0},
    )
    _, _, layer_low = correlate_steering_wind(850.0, steering)
    _, _, layer_high = correlate_steering_wind(500.0, steering)
    assert layer_low == "850hPa" and layer_high == "500hPa"

    # 4. Lagrangian advection check (moving East at 10 m/s for 3600s -> ~36km East)
    new_lat, new_lon = advect_point(13.0827, 80.2707, 10.0, 0.0, 3600.0)
    assert new_lat == 13.0827 and new_lon > 80.55

    # 5. MOSDAC HDF5 generation + h5py/xarray parsing
    mosdac_client = MosdacClient(username="", password="")
    h5_bytes = mosdac_client._build_simulated_hdf5(13.0827, 80.2707)
    cells = mosdac_client.parse_insat_bytes(
        h5_bytes,
        bbox=(10.5827, 77.7707, 15.5827, 82.7707),
        observed_at=datetime.now(timezone.utc),
        source_status="fallback",
        dataset_id="TEST_H5",
    )
    assert len(cells) == 8
    print(f"[PASS] Vector math, time-decay, advection, and HDF5 parser verified ({len(cells)} cells).")


async def run_orchestrator_dry_run() -> dict:
    orchestrator = NowcastOrchestrator(
        open_meteo_client=OpenMeteoClient(),
        mosdac_client=MosdacClient(),
        fusion_engine=NowcastFusionEngine(),
    )
    chennai_nc = await orchestrator.get_nowcast(13.0827, 80.2707)
    indore_nc = await orchestrator.get_nowcast(22.7196, 75.8577)

    assert chennai_nc["location"]["lat"] == 13.0827
    assert indore_nc["location"]["lat"] == 22.7196
    assert [s["horizon_min"] for s in chennai_nc["trajectory"]] == [15, 30, 45, 60, 90, 120, 180]
    print("[PASS] Async NowcastOrchestrator verified for Chennai & Indore (city-agnostic).")
    return chennai_nc


def verify_fastapi_routes() -> None:
    import uvicorn
    import app as flood_app

    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()

    server = uvicorn.Server(uvicorn.Config(flood_app.app, host="127.0.0.1", port=port, log_level="error"))
    t = threading.Thread(target=server.run, daemon=True)
    t.start()
    for _ in range(100):
        if server.started:
            break
        time.sleep(0.05)

    sess = requests.Session()
    sess.trust_env = False
    base = f"http://127.0.0.1:{port}"

    r_nc = sess.get(f"{base}/api/nowcast?lat=13.0827&lon=80.2707")
    assert r_nc.status_code == 200, r_nc.text
    nc = r_nc.json()
    assert len(nc["trajectory"]) == 7

    r_lw = sess.get(f"{base}/api/live-weather?lat=13.0827&lon=80.2707")
    assert r_lw.status_code == 200
    lw = r_lw.json()
    assert "wind_speed" in lw and "wind_dir" in lw and "mosdac_status" in lw

    r_sim = sess.post(
        f"{base}/api/simulate",
        json={"rain_intensity": 25, "duration_min": 60, "drain_factor": 0.5, "use_nowcast": True, "horizon_min": 30},
    )
    assert r_sim.status_code == 200
    sim = r_sim.json()
    assert "nowcast" in sim and len(sim["depths"]) == flood_app.num_roads

    r_rt = sess.post(
        f"{base}/api/route",
        json={
            "start_lat": 13.0418,
            "start_lon": 80.2341,
            "end_lat": 13.0630,
            "end_lon": 80.2518,
            "use_nowcast": True,
            "horizon_min": 30,
        },
    )
    assert r_rt.status_code == 200 and r_rt.json()["status"] == "success"

    server.should_exit = True
    t.join(timeout=2)
    print("[PASS] FastAPI /api/nowcast, /api/live-weather, /api/simulate, and /api/route verified.")


def print_trajectory_report(nc: dict) -> None:
    fv = nc["fused_vector"]
    src = nc["sources"]
    summary = nc["summary"]
    print("\n=== FloodForge Fused 15-120 Min Nowcast Trajectory (Chennai Pilot) ===")
    print(
        f"Target: ({nc['location']['lat']}, {nc['location']['lon']}) | "
        f"MOSDAC: {src['mosdac']['status']} (w={src['mosdac']['weight']}, age={src['mosdac']['age_minutes']}m) | "
        f"Open-Meteo: {src['open_meteo']['status']} (w={src['open_meteo']['weight']})"
    )
    print(
        f"Fused Vector: {fv['speed_ms']} m/s ({fv['speed_kmh']} km/h) | "
        f"Bearing: {fv['bearing_deg']} deg ({fv['compass']}) | Heading: {fv['heading_deg']} deg | "
        f"Peak Rain: {summary['peak_rain_mm_hr']} mm/hr | Next ETA: {summary['next_arrival_eta_min']} min"
    )
    print("-" * 92)
    print(f"{'Horizon':>8} | {'UTC Time':>25} | {'Est Rain':>11} | {'Arriving':>8} | {'Lead Cell (Lat, Lon)':>24}")
    print("-" * 92)
    for step in nc["trajectory"]:
        lead = step["projected_cells"][0] if step["projected_cells"] else None
        lead_str = f"({lead['lat']:.4f}, {lead['lon']:.4f})" if lead else "N/A"
        print(
            f"+{step['horizon_min']:>3} min | {step['eta_utc'][:25]:>25} | "
            f"{step['est_rain_mm_hr']:>6.2f} mm/h | {step['arriving_cells_count']:>8} | {lead_str:>24}"
        )


def main() -> None:
    assert_legacy_removed()
    assert_math_and_hdf5()
    nc = asyncio.run(run_orchestrator_dry_run())
    verify_fastapi_routes()
    print_trajectory_report(nc)


if __name__ == "__main__":
    main()
