"""Physics-based Hydrology & Hydraulics Engine for FloodForge (SCS-CN, Manning, Orifice)."""
from __future__ import annotations

from array import array
import json
import math
import os
from typing import Any, Optional

import numpy as np

ROAD_WIDTH_M: dict[str, float] = {
    "motorway": 24.0,
    "trunk": 20.0,
    "primary": 18.0,
    "secondary": 12.0,
    "tertiary": 10.0,
    "residential": 8.0,
    "service": 6.0,
}

PHYSICS_CACHE_PATH = os.path.join("cache", "physics_geom.npz")


def compute_segment_geometry(
    lengths_m: np.ndarray,
    road_types: list[str],
    elev_start_m: np.ndarray,
    elev_end_m: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    """Compute true catchment area (m^2) and clamped longitudinal slope from geometry & DEM."""
    lengths = np.asarray(lengths_m, dtype=np.float64)
    es = np.asarray(elev_start_m, dtype=np.float64)
    ee = np.asarray(elev_end_m, dtype=np.float64)
    widths_m = np.array([ROAD_WIDTH_M.get(rt, 8.0) for rt in road_types], dtype=np.float64)
    area_m2 = np.maximum(lengths * widths_m, 100.0)
    slope = np.maximum(0.001, np.abs(es - ee) / np.maximum(lengths, 1.0))
    return area_m2, slope


def scs_cn_excess_runoff_mm(rain_mm: np.ndarray, cn: np.ndarray) -> np.ndarray:
    """
    Computes cumulative direct runoff depth (mm) using SI SCS-CN equations.
    cn: Curve Number (e.g., 98 asphalt, 90 dense urban, 75 semi-paved, 60 parks)
    """
    rain = np.asarray(rain_mm, dtype=np.float64)
    cn_clamped = np.clip(np.asarray(cn, dtype=np.float64), 30.0, 99.5)
    S = (25400.0 / cn_clamped) - 254.0  # Maximum potential retention (mm)
    Ia = 0.2 * S  # Initial abstraction (mm)
    excess = np.where(
        rain > Ia,
        ((rain - Ia) ** 2) / (rain + 0.8 * S),
        0.0,
    )
    return excess


def mannings_pipe_capacity_lps(
    pipe_dia_mm: np.ndarray,
    slope: np.ndarray,
    manning_n: np.ndarray | float = 0.013,
    silt_choke_ratio: np.ndarray | float = 0.0,
) -> np.ndarray:
    """
    Circular storm-drain full-flow capacity via Manning's equation.
    manning_n: ~0.013 clean concrete; rises toward ~0.030 when silted.
    """
    dia = np.asarray(pipe_dia_mm, dtype=np.float64)
    slp = np.asarray(slope, dtype=np.float64)
    silt = np.clip(np.asarray(silt_choke_ratio, dtype=np.float64), 0.0, 1.0)

    d_m = np.maximum(dia / 1000.0, 0.15)
    area_m2 = (np.pi * (d_m ** 2)) / 4.0
    hyd_radius_m = d_m / 4.0
    effective_n = np.asarray(manning_n, dtype=np.float64) + (0.017 * silt)
    q_m3s = (1.0 / effective_n) * area_m2 * (hyd_radius_m ** (2.0 / 3.0)) * np.sqrt(np.maximum(slp, 0.001))
    effective_area_factor = np.clip(1.0 - silt, 0.05, 1.0)
    return q_m3s * 1000.0 * effective_area_factor


def orifice_overflow_lps(
    head_diff_m: np.ndarray,
    grate_area_m2: float = 0.28,
    cd: float = 0.62,
) -> np.ndarray:
    """
    Computes surcharge overflow rate (L/sec) when pipe hydraulic head exceeds street elevation.
    head_diff_m: z_pipe - z_street (positive = spilling onto street).
    """
    g = 9.81
    hd = np.asarray(head_diff_m, dtype=np.float64)
    q_m3s = np.where(
        hd > 0.0,
        cd * grate_area_m2 * np.sqrt(2.0 * g * np.abs(hd)),
        0.0,
    )
    return q_m3s * 1000.0


def compute_physics_depths(
    rain_mm_hr: np.ndarray | float,
    duration_min: float,
    area_m2: np.ndarray,
    slope: np.ndarray,
    cn: np.ndarray,
    pipe_dia_mm: np.ndarray,
    silt_choke_ratio: np.ndarray | float,
    blocked_head_m: np.ndarray | float,
) -> dict[str, np.ndarray]:
    """
    Integrated vectorized physics runner coupling SCS-CN runoff, Manning's pipe capacity,
    orifice surcharge overflow, surface water depth (cm), and drain clearance time (mins).
    """
    area = np.maximum(np.asarray(area_m2, dtype=np.float64), 1.0)
    dur_min = float(duration_min)
    dur_sec = dur_min * 60.0

    rain_rate = np.maximum(np.asarray(rain_mm_hr, dtype=np.float64), 0.0)
    cumulative_rain_mm = rain_rate * (max(0.0, dur_min) / 60.0)

    excess_runoff_mm = scs_cn_excess_runoff_mm(cumulative_rain_mm, cn)

    if dur_sec <= 0.0:
        zeros = np.zeros_like(area, dtype=np.float64)
        q_out_zero = mannings_pipe_capacity_lps(pipe_dia_mm, slope, silt_choke_ratio=silt_choke_ratio)
        return {
            "excess_runoff_mm": np.zeros_like(area, dtype=np.float64),
            "q_in_lps": zeros,
            "q_out_lps": q_out_zero,
            "q_overflow_lps": zeros,
            "depth_cm": zeros,
            "clearance_mins": zeros,
        }

    # 1 mm over 1 m^2 = 1 liter
    q_in_lps = (excess_runoff_mm * area) / dur_sec
    q_out_lps = mannings_pipe_capacity_lps(pipe_dia_mm, slope, silt_choke_ratio=silt_choke_ratio)
    q_overflow_lps = orifice_overflow_lps(np.asarray(blocked_head_m, dtype=np.float64))

    net_rate_lps = q_in_lps + q_overflow_lps - q_out_lps
    residual_liters = np.maximum(0.0, net_rate_lps) * dur_sec

    depth_cm = np.maximum(0.0, (residual_liters / area) * 0.1)
    clearance_mins = np.where(
        depth_cm > 0.0,
        residual_liters / (np.maximum(0.4, q_out_lps) * 60.0),
        0.0,
    )

    return {
        "excess_runoff_mm": excess_runoff_mm,
        "q_in_lps": q_in_lps,
        "q_out_lps": q_out_lps,
        "q_overflow_lps": q_overflow_lps,
        "depth_cm": depth_cm,
        "clearance_mins": clearance_mins,
    }


def _polyline_length_m(coords: list[list[float]]) -> float:
    if len(coords) < 2:
        return 40.0
    total = 0.0
    r_m = 6371000.0
    for i in range(len(coords) - 1):
        lon1, lat1 = float(coords[i][0]), float(coords[i][1])
        lon2, lat2 = float(coords[i + 1][0]), float(coords[i + 1][1])
        phi1 = math.radians(lat1)
        phi2 = math.radians(lat2)
        dphi = phi2 - phi1
        dlon = math.radians(lon2 - lon1)
        a = math.sin(dphi * 0.5) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlon * 0.5) ** 2
        total += 2.0 * r_m * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))
    return max(10.0, total)


def _infer_cn(props: dict[str, Any], road_type: str) -> float:
    if "cn" in props and props["cn"] is not None:
        return float(props["cn"])
    rc = float(props.get("runoff_coeff", 0.75))
    surface = str(props.get("surface", "")).lower()
    if surface in ("asphalt", "concrete", "paved"):
        return 98.0
    if road_type in ("motorway", "trunk", "primary", "secondary"):
        return 96.0
    # Smoothly map repo runoff_coeff (~0.5..0.9) into SI SCS-CN (~75..96)
    return float(np.clip(50.0 + rc * 50.0, 60.0, 98.0))


class PhysicsHydraulicsIndex:
    """Compact array index supplying per-road physics geometry for engine_mode='physics'."""

    def __init__(
        self,
        area_m2: np.ndarray,
        slope: np.ndarray,
        cn: np.ndarray,
        pipe_dia_mm: np.ndarray,
    ) -> None:
        self.area_m2 = np.asarray(area_m2, dtype=np.float32)
        self.slope = np.asarray(slope, dtype=np.float32)
        self.cn = np.asarray(cn, dtype=np.float32)
        self.pipe_dia_mm = np.asarray(pipe_dia_mm, dtype=np.float32)
        self.count = len(self.area_m2)

    @classmethod
    def load_or_build(
        cls,
        roads_geojson_path: str = "chennai_roads_elevated.geojson",
        cache_path: str = PHYSICS_CACHE_PATH,
    ) -> "PhysicsHydraulicsIndex":
        if os.path.exists(cache_path) and os.path.exists(roads_geojson_path):
            if os.path.getmtime(cache_path) >= os.path.getmtime(roads_geojson_path):
                npz = np.load(cache_path)
                return cls(npz["area_m2"], npz["slope"], npz["cn"], npz["pipe_dia_mm"])

        if not os.path.exists(roads_geojson_path):
            empty = np.empty(0, dtype=np.float32)
            return cls(empty, empty, empty, empty)

        with open(roads_geojson_path, "r", encoding="utf-8") as f:
            feats = (json.load(f) or {}).get("features", [])

        n = len(feats)
        lengths_m = np.zeros(n, dtype=np.float64)
        elev_start_m = np.zeros(n, dtype=np.float64)
        elev_end_m = np.zeros(n, dtype=np.float64)
        cn = np.zeros(n, dtype=np.float64)
        pipe_dia_mm = np.zeros(n, dtype=np.float64)
        road_types: list[str] = [""] * n

        for i, feat in enumerate(feats):
            p = feat.get("properties") or {}
            coords = (feat.get("geometry") or {}).get("coordinates") or []
            hw_raw = p.get("highway", "residential")
            if isinstance(hw_raw, list):
                hw = str(hw_raw[0] if hw_raw else "residential").lower()
            else:
                hw = str(hw_raw or "residential").lower()
            road_types[i] = hw

            lengths_m[i] = _polyline_length_m(coords)
            e0 = float(p.get("elevation_msl", 4.0))
            drop = float(p.get("flow_slope", 0.0) or 0.0)
            elev_start_m[i] = e0
            elev_end_m[i] = e0 - drop
            cn[i] = _infer_cn(p, hw)
            pipe_dia_mm[i] = float(p.get("pipe_dia_mm", 350) or 350)

        area_m2, slope = compute_segment_geometry(lengths_m, road_types, elev_start_m, elev_end_m)

        os.makedirs(os.path.dirname(cache_path), exist_ok=True)
        tmp_path = cache_path + ".tmp.npz"
        np.savez(
            tmp_path,
            area_m2=area_m2.astype(np.float32),
            slope=slope.astype(np.float32),
            cn=cn.astype(np.float32),
            pipe_dia_mm=pipe_dia_mm.astype(np.float32),
        )
        os.replace(tmp_path, cache_path)
        return cls(area_m2, slope, cn, pipe_dia_mm)

    def simulate(
        self,
        rain_intensity: float,
        duration_min: float,
        drain_factor: float,
        choked_mask: Optional[np.ndarray] = None,
    ) -> tuple[array, dict[str, Any]]:
        if self.count == 0 or rain_intensity <= 0.0 or duration_min <= 0.0:
            zeros = array("f", [0.0]) * self.count
            return zeros, {
                "mean_depth_cm": 0.0,
                "max_depth_cm": 0.0,
                "mean_q_in_lps": 0.0,
                "mean_q_out_lps": 0.0,
                "mean_clearance_mins": 0.0,
                "flooded_roads": 0,
            }

        base_silt = max(0.0, min(0.95, 1.0 - float(drain_factor)))
        silt_arr = np.full(self.count, base_silt, dtype=np.float64)
        head_arr = np.zeros(self.count, dtype=np.float64)
        if choked_mask is not None and len(choked_mask) == self.count and np.any(choked_mask):
            silt_arr[choked_mask] = np.maximum(silt_arr[choked_mask], 0.90)
            head_arr[choked_mask] = 0.25  # +25 cm surcharged manhole hydraulic head

        res = compute_physics_depths(
            rain_mm_hr=float(rain_intensity),
            duration_min=float(duration_min),
            area_m2=self.area_m2,
            slope=self.slope,
            cn=self.cn,
            pipe_dia_mm=self.pipe_dia_mm,
            silt_choke_ratio=silt_arr,
            blocked_head_m=head_arr,
        )

        depths_f32 = np.round(res["depth_cm"], 1).astype(np.float32)
        out = array("f")
        out.frombytes(depths_f32.tobytes())

        summary = {
            "mean_depth_cm": round(float(np.mean(res["depth_cm"])), 2),
            "max_depth_cm": round(float(np.max(res["depth_cm"])), 2),
            "mean_q_in_lps": round(float(np.mean(res["q_in_lps"])), 2),
            "mean_q_out_lps": round(float(np.mean(res["q_out_lps"])), 2),
            "mean_clearance_mins": round(float(np.mean(res["clearance_mins"])), 1),
            "flooded_roads": int(np.sum(depths_f32 > 7.0)),
        }
        return out, summary
