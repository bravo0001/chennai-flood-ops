"""Unit & API integration tests for services/hydraulics_physics.py."""
from __future__ import annotations

import math

import numpy as np
from fastapi.testclient import TestClient

from app import app
from services.hydraulics_physics import (
    ROAD_WIDTH_M,
    compute_physics_depths,
    compute_segment_geometry,
    mannings_pipe_capacity_lps,
    orifice_overflow_lps,
    scs_cn_excess_runoff_mm,
)


def test_segment_geometry_and_width_mapping():
    lengths = np.array([100.0, 10.0, 250.0])
    types = ["primary", "service", "residential"]
    e_start = np.array([5.0, 4.0, 6.0])
    e_end = np.array([5.0, 4.0, 3.5])

    area, slope = compute_segment_geometry(lengths, types, e_start, e_end)
    assert math.isclose(area[0], 100.0 * ROAD_WIDTH_M["primary"], rel_tol=1e-6)
    assert math.isclose(area[1], 100.0, rel_tol=1e-6)  # 10*6=60 clamped to >= 100
    assert math.isclose(slope[0], 0.001, rel_tol=1e-6)  # 0 drop clamped to 0.001
    assert math.isclose(slope[2], 2.5 / 250.0, rel_tol=1e-6)


def test_scs_cn_runoff_behavior():
    # Light rain below Ia on park (CN=60) produces 0 runoff, whereas CN=98 asphalt runs off
    rain = np.array([10.0, 10.0, 80.0])
    cn = np.array([60.0, 98.0, 98.0])
    ex = scs_cn_excess_runoff_mm(rain, cn)
    assert ex[0] == 0.0
    assert ex[1] > 0.0
    assert ex[2] > 70.0


def test_mannings_and_orifice_equations():
    cap_clean = mannings_pipe_capacity_lps(np.array([900.0]), np.array([0.005]), silt_choke_ratio=0.0)[0]
    cap_silted = mannings_pipe_capacity_lps(np.array([900.0]), np.array([0.005]), silt_choke_ratio=0.5)[0]
    assert cap_clean > cap_silted > 0.0

    # Verify exact Manning value for 0.9m clean concrete pipe @ 0.5% slope
    d_m = 0.9
    expected = (1.0 / 0.013) * (math.pi * d_m ** 2 / 4.0) * ((d_m / 4.0) ** (2.0 / 3.0)) * math.sqrt(0.005) * 1000.0
    assert math.isclose(cap_clean, expected, rel_tol=1e-6)

    ov_zero = orifice_overflow_lps(np.array([0.0, -0.1]))
    assert np.all(ov_zero == 0.0)
    ov_pos = orifice_overflow_lps(np.array([0.25]))[0]
    expected_ov = 0.62 * 0.28 * math.sqrt(2.0 * 9.81 * 0.25) * 1000.0
    assert math.isclose(ov_pos, expected_ov, rel_tol=1e-6)


def test_integrated_physics_depths_runner():
    area = np.array([1500.0, 1200.0])
    slope = np.array([0.001, 0.015])
    cn = np.array([96.0, 75.0])
    dia = np.array([350.0, 900.0])
    silt = np.array([0.5, 0.0])
    head = np.array([0.25, 0.0])

    out = compute_physics_depths(80.0, 60.0, area, slope, cn, dia, silt, head)
    for k in ("excess_runoff_mm", "q_in_lps", "q_out_lps", "q_overflow_lps", "depth_cm", "clearance_mins"):
        assert k in out and len(out[k]) == 2
    assert out["depth_cm"][0] > out["depth_cm"][1] >= 0.0
    assert out["q_overflow_lps"][0] > 0.0 and out["q_overflow_lps"][1] == 0.0
    assert out["clearance_mins"][1] == 0.0 if out["depth_cm"][1] == 0.0 else out["clearance_mins"][1] > 0.0


def test_api_simulate_physics_mode_optional_flag():
    client = TestClient(app)

    # Default legacy mode unchanged
    res_legacy = client.post(
        "/api/simulate",
        json={"rain_intensity": 50.0, "duration_min": 60.0, "drain_factor": 0.5, "sparse": True},
    )
    assert res_legacy.status_code == 200
    d_leg = res_legacy.json()
    assert "depths" in d_leg and "engine_mode" not in d_leg

    # Physics mode via JSON payload
    res_phys = client.post(
        "/api/simulate",
        json={
            "rain_intensity": 50.0,
            "duration_min": 60.0,
            "drain_factor": 0.5,
            "sparse": True,
            "engine_mode": "physics",
        },
    )
    assert res_phys.status_code == 200
    d_phys = res_phys.json()
    assert d_phys["engine_mode"] == "physics"
    assert isinstance(d_phys["depths"], dict) and len(d_phys["depths"]) > 0
    assert d_phys["physics_summary"]["mean_q_in_lps"] > 0.0
    assert d_phys["physics_summary"]["mean_q_out_lps"] > 0.0

    # Reset simulation depths cleanly to baseline
    client.post(
        "/api/simulate",
        json={"rain_intensity": 25.0, "duration_min": 60.0, "drain_factor": 0.5, "sparse": True},
    )


def test_api_simulate_ward_wise_vs_city():
    client = TestClient(app)

    city_res = client.post(
        "/api/simulate",
        json={"rain_intensity": 60.0, "duration_min": 60.0, "drain_factor": 0.5, "sparse": True},
    )
    assert city_res.status_code == 200
    city_json = city_res.json()
    assert city_json["ward_id"] is None
    city_flooded_count = len(city_json["depths"])
    assert city_flooded_count > 100

    # Ward 119 simulation should isolate rain depths strictly to Ward 119
    ward_res = client.post(
        "/api/simulate",
        json={"rain_intensity": 60.0, "duration_min": 60.0, "drain_factor": 0.5, "sparse": True, "ward_id": 119},
    )
    assert ward_res.status_code == 200
    ward_json = ward_res.json()
    assert ward_json["ward_id"] == 119
    ward_flooded_count = len(ward_json["depths"])
    assert 0 < ward_flooded_count < city_flooded_count

    # Summary endpoint should show Ward 119 flooded while other wards stay dry (0.0 cm)
    sum_res = client.get("/api/wards/summary")
    assert sum_res.status_code == 200
    wards_map = sum_res.json().get("wards", {})
    assert wards_map["119"]["avg_depth_cm"] > 0.0
    assert wards_map["1"]["avg_depth_cm"] == 0.0

    # Reset simulation cleanly back to full city baseline
    client.post(
        "/api/simulate",
        json={"rain_intensity": 25.0, "duration_min": 60.0, "drain_factor": 0.5, "sparse": True, "ward_id": None},
    )
