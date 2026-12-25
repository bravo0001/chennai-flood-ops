"""Scientific & Hydrological Area Analytics Engine for FloodForge /research."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import math
import time
from typing import Any

import httpx
import numpy as np

IST_TZ = timezone(timedelta(hours=5, minutes=30))
DEFAULT_OPEN_METEO_URL = "https://api.open-meteo.com/v1/forecast"
_HISTORY_CACHE: dict[tuple[float, float], tuple[float, dict[str, Any]]] = {}
_HISTORY_TTL_SEC = 900.0  # 15-minute cache per coordinate

METERS_PER_DEG_LAT = 111320.0

LOCALITY_PRESETS = [
    {"id": "tnagar", "name": "T. Nagar", "lat": 13.0418, "lon": 80.2341},
    {"id": "velachery", "name": "Velachery", "lat": 12.9815, "lon": 80.2180},
    {"id": "annanagar", "name": "Anna Nagar", "lat": 13.0850, "lon": 80.2101},
    {"id": "adyar", "name": "Adyar", "lat": 13.0012, "lon": 80.2565},
    {"id": "guindy", "name": "Guindy", "lat": 13.0067, "lon": 80.2206},
    {"id": "mylapore", "name": "Mylapore", "lat": 13.0368, "lon": 80.2676},
    {"id": "perambur", "name": "Perambur", "lat": 13.1187, "lon": 80.2337},
    {"id": "sholinganallur", "name": "Sholinganallur", "lat": 12.9010, "lon": 80.2279},
    {"id": "tambaram", "name": "Tambaram", "lat": 12.9249, "lon": 80.1000},
]


async def fetch_past_and_outlook(lat: float, lon: float) -> dict[str, Any]:
    """Fetch 7-day observed past weather + next 24h outlook from Open-Meteo."""
    key = (round(lat, 2), round(lon, 2))
    now_mono = time.monotonic()
    cached = _HISTORY_CACHE.get(key)
    if cached and (now_mono - cached[0]) < _HISTORY_TTL_SEC:
        return cached[1]

    params = {
        "latitude": round(lat, 4),
        "longitude": round(lon, 4),
        "hourly": "precipitation,rain,temperature_2m,relative_humidity_2m,wind_speed_10m",
        "daily": "precipitation_sum,precipitation_hours,wind_speed_10m_max",
        "past_days": 7,
        "forecast_days": 2,
        "timezone": "Asia/Kolkata",
    }

    try:
        async with httpx.AsyncClient(timeout=6.0) as client:
            resp = await client.get(DEFAULT_OPEN_METEO_URL, params=params)
            resp.raise_for_status()
            raw = resp.json()

        daily = raw.get("daily") or {}
        d_dates = daily.get("time") or []
        d_sums = daily.get("precipitation_sum") or []
        d_hrs = daily.get("precipitation_hours") or []
        d_winds = daily.get("wind_speed_10m_max") or []

        hourly = raw.get("hourly") or {}
        h_times = hourly.get("time") or []
        h_precip = hourly.get("precipitation") or []
        h_temp = hourly.get("temperature_2m") or []
        h_hum = hourly.get("relative_humidity_2m") or []

        now_ist = datetime.now(IST_TZ)
        today_str = now_ist.strftime("%Y-%m-%d")

        past_days: list[dict[str, Any]] = []
        future_days: list[dict[str, Any]] = []
        for i, dt_str in enumerate(d_dates):
            entry = {
                "date": dt_str,
                "precip_mm": round(float(d_sums[i] or 0.0), 1) if i < len(d_sums) else 0.0,
                "rain_hours": int(d_hrs[i] or 0) if i < len(d_hrs) else 0,
                "max_wind_kmh": round(float(d_winds[i] or 0.0), 1) if i < len(d_winds) else 0.0,
            }
            if dt_str < today_str:
                past_days.append(entry)
            else:
                future_days.append(entry)

        # Past 24h + next 24h hourly window around current IST hour
        now_hour_key = now_ist.strftime("%Y-%m-%dT%H:00")
        cur_idx = 0
        for idx, ts in enumerate(h_times):
            if ts >= now_hour_key:
                cur_idx = idx
                break

        lo_idx = max(0, cur_idx - 24)
        hi_idx = min(len(h_times), cur_idx + 24)
        hourly_window = [
            {
                "time": h_times[i],
                "precip_mm": round(float(h_precip[i] or 0.0), 2) if i < len(h_precip) else 0.0,
                "temp_c": round(float(h_temp[i] or 0.0), 1) if i < len(h_temp) else 28.0,
                "humidity_pct": int(h_hum[i] or 0) if i < len(h_hum) else 75,
                "is_future": i >= cur_idx,
            }
            for i in range(lo_idx, hi_idx)
        ]

        past_7d_total = round(sum(d["precip_mm"] for d in past_days), 1)
        past_7d_peak_day = max(past_days, key=lambda d: d["precip_mm"]) if past_days else {"date": today_str, "precip_mm": 0.0}
        next_24h_total = round(
            sum(h["precip_mm"] for h in hourly_window if h["is_future"]),
            1,
        )

        payload = {
            "source": "live_open_meteo_archive_forecast",
            "fetched_at_ist": now_ist.strftime("%d %b %Y, %H:%M IST"),
            "past_7d_total_mm": past_7d_total,
            "past_7d_peak_day": past_7d_peak_day,
            "next_24h_total_mm": next_24h_total,
            "daily_past": past_days,
            "daily_future": future_days,
            "hourly_window": hourly_window,
        }
        _HISTORY_CACHE[key] = (now_mono, payload)
        return payload
    except Exception:
        now_ist = datetime.now(IST_TZ)
        days = [(now_ist - timedelta(days=d)).strftime("%Y-%m-%d") for d in range(7, 0, -1)]
        return {
            "source": "offline_baseline",
            "fetched_at_ist": now_ist.strftime("%d %b %Y, %H:%M IST"),
            "past_7d_total_mm": 0.0,
            "past_7d_peak_day": {"date": days[-1], "precip_mm": 0.0},
            "next_24h_total_mm": 0.0,
            "daily_past": [{"date": d, "precip_mm": 0.0, "rain_hours": 0, "max_wind_kmh": 14.0} for d in days],
            "daily_future": [{"date": now_ist.strftime("%Y-%m-%d"), "precip_mm": 0.0, "rain_hours": 0, "max_wind_kmh": 16.0}],
            "hourly_window": [],
        }


def _compute_local_depths_np(
    runoff: np.ndarray,
    drain_base: np.ndarray,
    pooling: np.ndarray,
    choked_mask: np.ndarray,
    rain_intensity: float,
    duration_min: float,
    drain_factor: float,
) -> np.ndarray:
    if len(runoff) == 0 or rain_intensity <= 0.0 or duration_min <= 0.0:
        return np.zeros(len(runoff), dtype=np.float32)

    rain_rate_lps = np.float32((rain_intensity / 3600.0) * 1200.0)
    scale = np.float32((duration_min * 60.0) / 12000.0)

    net = rain_rate_lps * runoff - drain_base * np.float32(drain_factor)
    depths = np.maximum(np.float32(0.0), net) * scale * pooling
    if np.any(choked_mask):
        c_drain = np.float32(min(drain_factor, 0.08))
        c_net = rain_rate_lps * runoff[choked_mask] - drain_base[choked_mask] * c_drain
        c_base = np.maximum(np.float32(0.0), c_net) * scale * pooling[choked_mask] * np.float32(1.45)
        depths[choked_mask] = c_base + np.float32(4.5)
    return np.round(depths, 1)


async def build_area_research_brief(
    lat: float,
    lon: float,
    radius_m: float,
    rain_intensity: float,
    duration_min: float,
    drain_factor: float,
    hydraulics_index: Any,
    road_spatial_index: Any,
    spatial_index: Any,
    manhole_mgr: Any,
    nowcast_orchestrator: Any,
    sync_live: bool = False,
) -> dict[str, Any]:
    nowcast = await nowcast_orchestrator.get_nowcast(lat=lat, lon=lon)
    nc_summary = nowcast.get("summary") or {}
    live_rain_mm_hr = round(
        float(nc_summary.get("current_rain_mm_hr", nc_summary.get("peak_rain_mm_hr", 0.0)) or 0.0),
        2,
    )
    live_peak_mm_hr = round(float(nc_summary.get("peak_rain_mm_hr", live_rain_mm_hr) or 0.0), 2)
    if sync_live:
        rain_intensity = live_rain_mm_hr

    radius_clamped = min(max(radius_m, 500.0), 6000.0)
    local_fids = hydraulics_index.find_roads_near(lat, lon, radius_m=radius_clamped)
    if not local_fids:
        nearest = hydraulics_index.nearest_road(lat, lon)
        if nearest >= 0:
            local_fids = [nearest]

    fids_np = np.asarray(local_fids, dtype=np.int32)
    elevs_all = np.asarray(road_spatial_index.elevs, dtype=np.float32)
    mid_lats_all = np.asarray(road_spatial_index.mid_lats, dtype=np.float64)
    mid_lons_all = np.asarray(road_spatial_index.mid_lons, dtype=np.float64)

    local_elevs = elevs_all[fids_np] if len(fids_np) else np.asarray([4.0], dtype=np.float32)
    local_lats = mid_lats_all[fids_np] if len(fids_np) else np.asarray([lat], dtype=np.float64)
    local_lons = mid_lons_all[fids_np] if len(fids_np) else np.asarray([lon], dtype=np.float64)
    local_runoff = hydraulics_index._np_runoff[fids_np] if len(fids_np) else np.asarray([0.75], dtype=np.float32)
    local_drain = hydraulics_index._np_drain_bases[fids_np] if len(fids_np) else np.asarray([4.5], dtype=np.float32)
    local_pool = hydraulics_index._np_pooling_mults[fids_np] if len(fids_np) else np.asarray([1.73], dtype=np.float32)
    local_choked = hydraulics_index._choked_mask[fids_np] if len(fids_np) else np.asarray([False], dtype=bool)

    depths_now = _compute_local_depths_np(
        local_runoff, local_drain, local_pool, local_choked, rain_intensity, duration_min, drain_factor
    )

    n_roads = int(len(fids_np))
    clear_cnt = int(np.sum(depths_now < 1.5))
    caution_cnt = int(np.sum((depths_now >= 1.5) & (depths_now <= 7.0)))
    flooded_cnt = int(np.sum(depths_now > 7.0))
    impassable_cnt = int(np.sum(depths_now > 25.0))

    # Elevation-band vulnerability breakdown
    bands = []
    for label, mask in [
        ("< 3.5m", local_elevs < 3.5),
        ("3.5–6.5m", (local_elevs >= 3.5) & (local_elevs < 6.5)),
        (">= 6.5m", local_elevs >= 6.5),
    ]:
        cnt = int(np.sum(mask))
        bands.append(
            {
                "band": label,
                "road_count": cnt,
                "pct_roads": round((cnt / max(1, n_roads)) * 100.0, 1),
                "mean_depth_cm": round(float(np.mean(depths_now[mask])), 1) if cnt > 0 else 0.0,
                "flooded_count": int(np.sum(depths_now[mask] > 7.0)) if cnt > 0 else 0,
            }
        )

    # 2D Rainfall x Silt Phase Regime Matrix (for iso-contour heatmap)
    rain_axis = [0, 15, 30, 45, 60, 75, 95, 115, 135, 150]
    silt_axis = [0, 15, 30, 50, 65, 80, 90]
    phase_matrix: list[list[float]] = []
    for sp in silt_axis:
        df = max(0.08, 1.0 - sp / 100.0)
        row_vals = []
        for rm in rain_axis:
            d_cell = _compute_local_depths_np(local_runoff, local_drain, local_pool, local_choked, rm, duration_min, df)
            row_vals.append(round(float(np.mean(d_cell)), 2) if n_roads else 0.0)
        phase_matrix.append(row_vals)

    # 1D sensitivity curve across 0..150 mm/hr
    rain_grid = [0, 15, 30, 50, 75, 100, 125, 150]
    sensitivity_curve = []
    for r_mm in rain_grid:
        d_clean = _compute_local_depths_np(local_runoff, local_drain, local_pool, local_choked, r_mm, duration_min, 1.0)
        d_mod = _compute_local_depths_np(local_runoff, local_drain, local_pool, local_choked, r_mm, duration_min, 0.5)
        d_silt = _compute_local_depths_np(local_runoff, local_drain, local_pool, local_choked, r_mm, duration_min, 0.15)
        sensitivity_curve.append(
            {
                "rain_mm_hr": r_mm,
                "mean_depth_clean_cm": round(float(np.mean(d_clean)), 1) if n_roads else 0.0,
                "mean_depth_50silt_cm": round(float(np.mean(d_mod)), 1) if n_roads else 0.0,
                "mean_depth_85silt_cm": round(float(np.mean(d_silt)), 1) if n_roads else 0.0,
            }
        )

    # Worked equation sample: prefer lowest-elevation named street (avoid raw OSM type tags when possible)
    sample_idx = int(np.argmin(local_elevs)) if n_roads else 0
    if n_roads:
        elev_order = np.argsort(local_elevs)
        generic_tags = {"service", "residential", "unclassified", "tertiary", "secondary", "primary", "footway", "living_street", "track", ""}
        for cand_i in elev_order[:40]:
            cand_fid = int(fids_np[int(cand_i)])
            cand_name = str(road_spatial_index.name_pool[road_spatial_index.name_ids[cand_fid]] or "").strip()
            if cand_name.lower() not in generic_tags:
                sample_idx = int(cand_i)
                break
    sample_fid = int(fids_np[sample_idx]) if n_roads else 0
    raw_sname = str(road_spatial_index.name_pool[road_spatial_index.name_ids[sample_fid]] or "").strip() if n_roads else "Urban Corridor"
    sample_name = f"Local Corridor ({raw_sname})" if raw_sname.lower() in {"service", "residential", "unclassified"} else raw_sname
    s_elev = round(float(local_elevs[sample_idx]), 2) if n_roads else 4.0
    s_cr = round(float(local_runoff[sample_idx]), 2) if n_roads else 0.75
    s_drain_base = round(float(local_drain[sample_idx]), 2) if n_roads else 4.5
    s_pool = round(float(local_pool[sample_idx]), 3) if n_roads else 1.73
    s_choked = bool(local_choked[sample_idx]) if n_roads else False
    s_eff_factor = min(drain_factor, 0.08) if s_choked else drain_factor
    s_qin = round((rain_intensity / 3600.0) * 1200.0 * s_cr, 2)
    s_qout = round(s_drain_base * s_eff_factor, 2)
    s_depth = round(float(depths_now[sample_idx]), 2) if n_roads else 0.0

    # Full road depths vector (zero outside zone) so hospital access checks include simulated flood depth
    total_city_roads = int(getattr(road_spatial_index, "count", 0) or 0)
    full_depths = None
    if total_city_roads > 0 and len(fids_np) > 0:
        full_depths = np.zeros(total_city_roads, dtype=np.float32)
        full_depths[fids_np] = depths_now

    # Nearby assets & healthcare impact from live SpatialAssetIndex
    nearby = spatial_index.query_nearby_assets(
        lat=lat,
        lon=lon,
        radius_m=radius_clamped,
        manhole_mgr=manhole_mgr,
        road_depths=full_depths,
        limit_manholes=400,
    )
    hosps = nearby.get("hospitals") or []
    h_clear = sum(1 for h in hosps if h.get("access_status") == "Clear")
    h_warn = len(hosps) - h_clear
    mh_counts = nearby.get("counts") or {}
    manholes_total = int(mh_counts.get("total_manholes_in_radius", mh_counts.get("manholes", 0)))
    blocked_local = int(mh_counts.get("blocked_manholes", 0))

    # Build local XY spatial scatter points (meters from center) for QGIS-style Topographic Vector Plot
    m_per_lon = METERS_PER_DEG_LAT * math.cos(math.radians(lat))
    dx_all = (local_lons - lon) * m_per_lon
    dy_all = (local_lats - lat) * METERS_PER_DEG_LAT

    max_pts = 1400
    if n_roads > max_pts:
        # Keep all flooded segments + stratified sample of remaining corridors
        flood_idx = np.where(depths_now > 7.0)[0]
        other_idx = np.where(depths_now <= 7.0)[0]
        remain = max(200, max_pts - len(flood_idx))
        if len(flood_idx) > max_pts - 200:
            step_f = max(1, len(flood_idx) // (max_pts - 200))
            flood_idx = flood_idx[::step_f]
            remain = max_pts - len(flood_idx)
        step_o = max(1, len(other_idx) // max(1, remain))
        pick = np.concatenate([other_idx[::step_o][:remain], flood_idx])
    else:
        pick = np.arange(n_roads)

    # Sort low depth first so high-depth flooded roads draw cleanly on top
    pick = pick[np.argsort(depths_now[pick])] if len(pick) else pick
    spatial_roads = [
        [round(float(dx_all[i]), 0), round(float(dy_all[i]), 0), round(float(local_elevs[i]), 1), round(float(depths_now[i]), 1)]
        for i in pick
    ]
    spatial_hospitals = [
        [
            round((float(h["lon"]) - lon) * m_per_lon, 0),
            round((float(h["lat"]) - lat) * METERS_PER_DEG_LAT, 0),
            h.get("name", "Hospital"),
            h.get("access_status", "Clear"),
        ]
        for h in sorted(hosps, key=lambda x: (0 if x.get("access_status") != "Clear" else 1, x.get("distance_m", 9999)))[:24]
    ]
    spatial_blocked = [
        [
            round((float(m["lon"]) - lon) * m_per_lon, 0),
            round((float(m["lat"]) - lat) * METERS_PER_DEG_LAT, 0),
        ]
        for m in (nearby.get("manholes") or [])
        if m.get("blocked")
    ]

    quadrants = []
    if n_roads:
        for q_label, q_mask in [
            ("NW", (dx_all < 0) & (dy_all >= 0)),
            ("NE", (dx_all >= 0) & (dy_all >= 0)),
            ("SW", (dx_all < 0) & (dy_all < 0)),
            ("SE", (dx_all >= 0) & (dy_all < 0)),
        ]:
            q_cnt = int(np.sum(q_mask))
            quadrants.append(
                {
                    "sector": q_label,
                    "roads": q_cnt,
                    "flooded_pct": round((float(np.sum(depths_now[q_mask] > 7.0)) / max(1, q_cnt)) * 100.0, 1) if q_cnt else 0.0,
                    "mean_depth_cm": round(float(np.mean(depths_now[q_mask])), 1) if q_cnt else 0.0,
                    "mean_elev_m": round(float(np.mean(local_elevs[q_mask])), 1) if q_cnt else 0.0,
                }
            )

    history = await fetch_past_and_outlook(lat, lon)

    # 0..180m coupled comparison: Live Weather vs. Active Scenario progression
    nowcast_curve = []
    traj = nowcast.get("trajectory") or []
    step_list = [{"horizon_min": 0, "est_rain_mm_hr": nowcast.get("summary", {}).get("peak_rain_mm_hr", 0.0)}] + traj
    for st in step_list:
        hm = int(st.get("horizon_min", 0))
        r_est = float(st.get("est_rain_mm_hr", 0.0))
        eval_dur = float(max(15, hm if hm > 0 else 15))
        d_live = _compute_local_depths_np(
            local_runoff, local_drain, local_pool, local_choked, r_est, max(30.0, duration_min), drain_factor
        )
        d_scen = _compute_local_depths_np(
            local_runoff, local_drain, local_pool, local_choked, rain_intensity, eval_dur, drain_factor
        )
        nowcast_curve.append(
            {
                "horizon_min": hm,
                "rain_mm_hr": round(r_est, 1),
                "mean_depth_cm": round(float(np.mean(d_live)), 1) if n_roads else 0.0,
                "max_depth_cm": round(float(np.max(d_live)), 1) if n_roads else 0.0,
                "scenario_mean_cm": round(float(np.mean(d_scen)), 1) if n_roads else 0.0,
                "scenario_max_cm": round(float(np.max(d_scen)), 1) if n_roads else 0.0,
                "flooded_roads": int(np.sum(d_scen > 7.0)) if n_roads else 0,
            }
        )

    # Concise visual action tags (short metric + punchy directive, minimal prose)
    low_pct = bands[0]["pct_roads"]
    suggestions = []
    if low_pct >= 25.0 or float(np.min(local_elevs)) < 3.5:
        suggestions.append(
            {
                "priority": "HIGH",
                "tag": f"{low_pct}% Lowland (<3.5m)",
                "action": "Pre-monsoon sump desilting & backflow flap-valve check",
            }
        )
    if blocked_local > 0:
        suggestions.append(
            {
                "priority": "HIGH",
                "tag": f"{blocked_local} Blocked Drain(s)",
                "action": "Dispatch jetting unit (220 m radius capacity drops to 8%)",
            }
        )
    if h_warn > 0:
        suggestions.append(
            {
                "priority": "HIGH",
                "tag": f"{h_warn} Hospital Approach(es)",
                "action": "Enable A* emergency ambulance flood detours (>7 cm threshold)",
            }
        )
    if history["past_7d_total_mm"] >= 40.0 or history["next_24h_total_mm"] >= 25.0:
        suggestions.append(
            {
                "priority": "MEDIUM",
                "tag": f"{history['past_7d_total_mm']} mm Past 7d",
                "action": "Elevated runoff saturation; pre-stage mobile dewatering pumps",
            }
        )
    if flooded_cnt > 0 and drain_factor < 0.7:
        suggestions.append(
            {
                "priority": "MEDIUM",
                "tag": f"{round((1.0 - drain_factor) * 100)}% Silt Load",
                "action": "Storm inlet maintenance cuts peak surface ponding sharply",
            }
        )
    if not suggestions:
        suggestions.append(
            {
                "priority": "ADVISORY",
                "tag": f"{clear_cnt}/{n_roads} Clear",
                "action": "Normal stormwater conveyance; routine gully inspection only",
            }
        )

    matched_loc = min(
        LOCALITY_PRESETS,
        key=lambda loc: math.hypot(loc["lat"] - lat, loc["lon"] - lon),
    )

    om_src = (nowcast.get("sources") or {}).get("open_meteo") or {}

    return {
        "area": {
            "label": matched_loc["name"],
            "lat": round(lat, 5),
            "lon": round(lon, 5),
            "radius_m": round(radius_clamped, 0),
        },
        "presets": LOCALITY_PRESETS,
        "parameters": {
            "mode": "realtime" if sync_live else "simulation",
            "sync_live": bool(sync_live),
            "rain_intensity": rain_intensity,
            "duration_min": duration_min,
            "drain_factor": drain_factor,
            "silt_pct": round((1.0 - drain_factor) * 100.0),
        },
        "terrain_drainage": {
            "corridors_count": n_roads,
            "manholes_in_zone": manholes_total,
            "blocked_manholes": blocked_local,
            "elev_min_msl": round(float(np.min(local_elevs)), 2),
            "elev_mean_msl": round(float(np.mean(local_elevs)), 2),
            "elev_max_msl": round(float(np.max(local_elevs)), 2),
            "avg_runoff_coeff": round(float(np.mean(local_runoff)), 3),
            "avg_drain_base_lps": round(float(np.mean(local_drain)), 2),
            "elevation_bands": bands,
        },
        "impact": {
            "clear_roads": clear_cnt,
            "caution_roads": caution_cnt,
            "flooded_roads": flooded_cnt,
            "impassable_roads": impassable_cnt,
            "flooded_pct": round((flooded_cnt / max(1, n_roads)) * 100.0, 1),
            "max_depth_cm": round(float(np.max(depths_now)), 1) if n_roads else 0.0,
            "mean_depth_cm": round(float(np.mean(depths_now)), 1) if n_roads else 0.0,
            "hospitals_total": len(hosps),
            "hospitals_clear": h_clear,
            "hospitals_at_risk": h_warn,
        },
        "worked_sample": {
            "street": sample_name,
            "road_area_m2": 1200.0,
            "elevation_msl": s_elev,
            "runoff_coeff": s_cr,
            "drain_base_lps": s_drain_base,
            "effective_drain_factor": round(s_eff_factor, 2),
            "choked_within_220m": s_choked,
            "inflow_q_in_lps": s_qin,
            "outflow_q_out_lps": s_qout,
            "pooling_multiplier": s_pool,
            "surcharge_cm": 4.5 if (s_choked and rain_intensity > 0) else 0.0,
            "resulting_depth_cm": s_depth,
        },
        "spatial_plot": {
            "radius_m": round(radius_clamped, 0),
            "roads": spatial_roads,
            "hospitals": spatial_hospitals,
            "blocked": spatial_blocked,
            "quadrants": quadrants,
        },
        "phase_grid": {
            "rain_axis": rain_axis,
            "silt_axis": silt_axis,
            "mean_depth_matrix": phase_matrix,
        },
        "sensitivity_curve": sensitivity_curve,
        "nowcast_curve": nowcast_curve,
        "nowcast_meta": {
            "data_source": nowcast.get("data_source"),
            "fetched_at_ist": nowcast.get("fetched_at_ist"),
            "live_rain_mm_hr": live_rain_mm_hr,
            "live_peak_mm_hr": live_peak_mm_hr,
            "cloud_cover_pct": nowcast.get("cloud_cover_pct"),
            "cloud_layers": om_src.get("cloud_cover_pct") or {},
            "steering_winds": om_src.get("steering_winds_ms") or {},
            "fused_vector": nowcast.get("fused_vector"),
            "imd_warning": (nowcast.get("imd_chennai") or {}).get("nowcast_bulletin", {}).get("warning_level", "GREEN"),
        },
        "history_and_outlook": history,
        "suggestions": suggestions,
    }
