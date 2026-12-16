from __future__ import annotations

from datetime import datetime, timedelta, timezone
import math
from typing import Any

from services.mosdac_client import CloudMotionCell, MosdacCloudPayload
from services.open_meteo_client import OpenMeteoSteeringData, uv_to_met

EARTH_RADIUS_M = 6371000.0
FORECAST_HORIZONS_MIN = (15, 30, 45, 60, 90, 120, 180)
COMPASS_DIRS = ("N", "NE", "E", "SE", "S", "SW", "W", "NW")


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = phi2 - phi1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dphi * 0.5) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dl * 0.5) ** 2
    a = min(1.0, max(0.0, a))
    return (2.0 * EARTH_RADIUS_M * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))) / 1000.0


def compute_time_decay_weights(age_minutes: float) -> tuple[float, float]:
    """
    Blend MOSDAC AMV (70%) and Open-Meteo steering winds (30%) when fresh (<30 min),
    decaying smoothly to 100% Open-Meteo as satellite observation ages toward 120 min.
    """
    if age_minutes <= 30.0:
        return 0.70, 0.30
    if age_minutes >= 120.0:
        return 0.0, 1.0
    decay = 1.0 - ((age_minutes - 30.0) / 90.0)
    w_mosdac = round(0.70 * decay, 4)
    w_meteo = round(1.0 - w_mosdac, 4)
    return w_mosdac, w_meteo


def correlate_steering_wind(
    altitude_hpa: float, steering: OpenMeteoSteeringData
) -> tuple[float, float, str]:
    """
    Altitude-based steering correlation:
    - Low clouds (>700 hPa) -> weighted heavily toward 850 hPa
    - Mid/High clouds (<=700 hPa) -> weighted heavily toward 500 hPa
    """
    if altitude_hpa > 700.0:
        u = 0.85 * steering.wind_850hpa.u_ms + 0.15 * steering.wind_500hpa.u_ms
        v = 0.85 * steering.wind_850hpa.v_ms + 0.15 * steering.wind_500hpa.v_ms
        return u, v, "850hPa"
    u = 0.85 * steering.wind_500hpa.u_ms + 0.15 * steering.wind_850hpa.u_ms
    v = 0.85 * steering.wind_500hpa.v_ms + 0.15 * steering.wind_850hpa.v_ms
    return u, v, "500hPa"


def advect_point(lat: float, lon: float, u_ms: float, v_ms: float, dt_seconds: float) -> tuple[float, float]:
    """Lagrangian advection forward step over spherical Earth (R = 6,371,000 m)."""
    rad_to_deg = 180.0 / math.pi
    dlat = ((v_ms * dt_seconds) / EARTH_RADIUS_M) * rad_to_deg
    cos_lat = max(0.05, math.cos(math.radians(lat)))
    dlon = ((u_ms * dt_seconds) / (EARTH_RADIUS_M * cos_lat)) * rad_to_deg
    return round(lat + dlat, 5), round(lon + dlon, 5)


def _ir1_rain_rate_mm_hr(ir1_bt_k: float) -> float:
    """Empirical convective rain-rate proxy from INSAT IR1 cloud-top brightness temp (K)."""
    if ir1_bt_k >= 250.0:
        return 1.0
    if ir1_bt_k <= 200.0:
        return 52.0
    # Exponential intensification for colder/deeper convective tops
    return round(1.5 + 50.0 * ((250.0 - ir1_bt_k) / 50.0) ** 1.8, 2)


def _estimate_arrival_eta_min(
    cell_lat: float,
    cell_lon: float,
    u_ms: float,
    v_ms: float,
    target_lat: float,
    target_lon: float,
    impact_radius_km: float = 18.0,
) -> float | None:
    """Compute earliest arrival ETA (minutes in 0..120) if cell passes within impact_radius_km."""
    cos_lat = max(0.05, math.cos(math.radians(target_lat)))
    dx_m = (cell_lon - target_lon) * (math.pi / 180.0) * EARTH_RADIUS_M * cos_lat
    dy_m = (cell_lat - target_lat) * (math.pi / 180.0) * EARTH_RADIUS_M
    speed_sq = u_ms * u_ms + v_ms * v_ms
    if speed_sq < 0.05:
        return 0.0 if math.hypot(dx_m, dy_m) <= impact_radius_km * 1000.0 else None

    # Closest approach time t* = -(r0 . v) / |v|^2
    t_star_sec = -((dx_m * u_ms + dy_m * v_ms) / speed_sq)
    t_clamped = max(0.0, min(180.0 * 60.0, t_star_sec))
    closest_km = math.hypot(dx_m + u_ms * t_clamped, dy_m + v_ms * t_clamped) / 1000.0
    if closest_km > impact_radius_km:
        return None
    if math.hypot(dx_m, dy_m) / 1000.0 <= impact_radius_km:
        return 0.0
    return round(t_clamped / 60.0, 1)


class NowcastFusionEngine:
    """Fuses MOSDAC INSAT cloud motion vectors with Open-Meteo steering winds."""

    def fuse_and_advect(
        self,
        mosdac: MosdacCloudPayload,
        steering: OpenMeteoSteeringData,
        horizons_min: tuple[int, ...] = FORECAST_HORIZONS_MIN,
    ) -> dict[str, Any]:
        now_utc = datetime.now(timezone.utc)
        target_lat = steering.lat
        target_lon = steering.lon

        w_mosdac, w_meteo = compute_time_decay_weights(mosdac.age_minutes)
        if not mosdac.cells:
            w_mosdac, w_meteo = 0.0, 1.0

        grid_pts = steering.spatial_grid_points or []
        avg_cloud_pct = (
            round(sum(p.cloud_cover_pct for p in grid_pts) / len(grid_pts), 1)
            if grid_pts
            else round(
                max(
                    steering.cloud_cover_total_pct,
                    0.5 * steering.cloud_cover_low_pct
                    + 0.35 * steering.cloud_cover_mid_pct
                    + 0.15 * steering.cloud_cover_high_pct,
                ),
                1,
            )
        )
        max_cloud_pct = (
            round(max(p.cloud_cover_pct for p in grid_pts), 1) if grid_pts else avg_cloud_pct
        )

        fused_cells: list[dict[str, Any]] = []
        weighted_u_sum = 0.0
        weighted_v_sum = 0.0
        total_cell_weight = 0.0

        # 1. Prefer live MOSDAC INSAT cells when live telemetry exists
        for cell in mosdac.cells:
            steer_u, steer_v, steer_layer = correlate_steering_wind(cell.altitude_hpa, steering)
            u_fused = (w_mosdac * cell.u_ms) + (w_meteo * steer_u)
            v_fused = (w_mosdac * cell.v_ms) + (w_meteo * steer_v)
            f_speed_ms, f_bearing, f_heading = uv_to_met(u_fused, v_fused)

            dist0_km = haversine_km(cell.lat, cell.lon, target_lat, target_lon)
            eta_min = _estimate_arrival_eta_min(
                cell.lat, cell.lon, u_fused, v_fused, target_lat, target_lon
            )

            spatial_w = 1.0 / (1.0 + (dist0_km / 25.0) ** 2)
            weighted_u_sum += u_fused * spatial_w
            weighted_v_sum += v_fused * spatial_w
            total_cell_weight += spatial_w

            fused_cells.append(
                {
                    "cell": cell,
                    "u_fused": u_fused,
                    "v_fused": v_fused,
                    "speed_ms": round(f_speed_ms, 2),
                    "speed_kmh": round(f_speed_ms * 3.6, 1),
                    "bearing_deg": round(f_bearing, 1),
                    "heading_deg": round(f_heading, 1),
                    "steering_layer": steer_layer,
                    "initial_dist_km": round(dist0_km, 2),
                    "arrival_eta_min": eta_min,
                    "convective_rain_mm_hr": _ir1_rain_rate_mm_hr(cell.ir1_bt_k),
                    "density": round(max(0.25, avg_cloud_pct / 100.0), 3),
                    "density_pct": round(avg_cloud_pct, 1),
                    "rain_mm_hr": round(steering.surface_precip_mm_hr, 2),
                    "radius_m": 10500.0,
                }
            )

        # 2. Construct real spatial cloud cells from the 36-point Open-Meteo grid (ONLY where cloud_cover >= 15% or rain > 0)
        cloudy_grid_pts = [
            p for p in grid_pts if p.cloud_cover_pct >= 15.0 or p.precipitation_mm_hr > 0.0
        ]
        if not fused_cells and cloudy_grid_pts:
            for p in cloudy_grid_pts:
                if p.altitude_hpa > 700.0:
                    u_fused = 0.85 * p.wind_850hpa.u_ms + 0.15 * steering.wind_500hpa.u_ms
                    v_fused = 0.85 * p.wind_850hpa.v_ms + 0.15 * steering.wind_500hpa.v_ms
                    steer_layer = "850hPa"
                else:
                    u_fused = 0.70 * steering.wind_500hpa.u_ms + 0.30 * p.wind_850hpa.u_ms
                    v_fused = 0.70 * steering.wind_500hpa.v_ms + 0.30 * p.wind_850hpa.v_ms
                    steer_layer = "500hPa"

                f_speed_ms, f_bearing, f_heading = uv_to_met(u_fused, v_fused)
                dist0_km = haversine_km(p.lat, p.lon, target_lat, target_lon)
                eta_min = _estimate_arrival_eta_min(
                    p.lat, p.lon, u_fused, v_fused, target_lat, target_lon
                )

                spatial_w = (p.cloud_cover_pct / 100.0 + 0.2) / (1.0 + (dist0_km / 25.0) ** 2)
                weighted_u_sum += u_fused * spatial_w
                weighted_v_sum += v_fused * spatial_w
                total_cell_weight += spatial_w

                density = round(min(1.0, max(0.15, p.cloud_cover_pct / 100.0)), 3)
                # Map density & precipitation to realistic IR1 brightness temperature proxy
                ir1_proxy = round(max(205.0, 248.0 - density * 24.0 - min(20.0, p.precipitation_mm_hr * 1.1)), 1)
                synth_cell = CloudMotionCell(
                    cell_id=p.grid_id,
                    lat=p.lat,
                    lon=p.lon,
                    u_ms=round(u_fused, 4),
                    v_ms=round(v_fused, 4),
                    speed_ms=round(f_speed_ms, 3),
                    direction_deg=round(f_bearing, 1),
                    altitude_hpa=p.altitude_hpa,
                    ir1_bt_k=ir1_proxy,
                    dataset="OPEN_METEO_SPATIAL_GRID_6x6",
                )
                fused_cells.append(
                    {
                        "cell": synth_cell,
                        "u_fused": u_fused,
                        "v_fused": v_fused,
                        "speed_ms": round(f_speed_ms, 2),
                        "speed_kmh": round(f_speed_ms * 3.6, 1),
                        "bearing_deg": round(f_bearing, 1),
                        "heading_deg": round(f_heading, 1),
                        "steering_layer": steer_layer,
                        "initial_dist_km": round(dist0_km, 2),
                        "arrival_eta_min": eta_min,
                        "convective_rain_mm_hr": p.precipitation_mm_hr,
                        "density": density,
                        "density_pct": round(p.cloud_cover_pct, 1),
                        "rain_mm_hr": p.precipitation_mm_hr,
                        "radius_m": round(9500.0 + density * 4500.0, 1),
                    }
                )

        if total_cell_weight > 0.0:
            agg_u = weighted_u_sum / total_cell_weight
            agg_v = weighted_v_sum / total_cell_weight
        else:
            agg_u = steering.wind_850hpa.u_ms
            agg_v = steering.wind_850hpa.v_ms

        agg_speed_ms, agg_bearing, agg_heading = uv_to_met(agg_u, agg_v)
        compass = COMPASS_DIRS[round(agg_bearing / 45.0) % 8]

        # Build Lagrangian advection trajectory for +15 .. +180 mins
        trajectory: list[dict[str, Any]] = []
        cloud_cover_factor = (
            0.5 * (steering.cloud_cover_low_pct / 100.0)
            + 0.35 * (steering.cloud_cover_mid_pct / 100.0)
            + 0.15 * (steering.cloud_cover_high_pct / 100.0)
        )

        for horizon in horizons_min:
            dt_sec = horizon * 60.0
            eta_utc = (now_utc + timedelta(minutes=horizon)).isoformat()
            projected_cells: list[dict[str, Any]] = []
            convective_contrib = 0.0
            convective_weight = 0.0

            for fc in fused_cells:
                c: CloudMotionCell = fc["cell"]
                p_lat, p_lon = advect_point(c.lat, c.lon, fc["u_fused"], fc["v_fused"], dt_sec)
                p_dist_km = haversine_km(p_lat, p_lon, target_lat, target_lon)

                prox_w = math.exp(-((p_dist_km / 22.0) ** 2))
                convective_contrib += fc["convective_rain_mm_hr"] * prox_w
                convective_weight += prox_w

                projected_cells.append(
                    {
                        "cell_id": c.cell_id,
                        "lat": p_lat,
                        "lon": p_lon,
                        "altitude_hpa": c.altitude_hpa,
                        "steering_layer": fc["steering_layer"],
                        "u_ms": round(fc["u_fused"], 3),
                        "v_ms": round(fc["v_fused"], 3),
                        "speed_ms": fc["speed_ms"],
                        "speed_kmh": fc["speed_kmh"],
                        "bearing_deg": fc["bearing_deg"],
                        "heading_deg": fc["heading_deg"],
                        "distance_to_target_km": round(p_dist_km, 2),
                        "ir1_bt_k": c.ir1_bt_k,
                        "density": fc["density"],
                        "density_pct": fc["density_pct"],
                        "rain_mm_hr": fc["rain_mm_hr"],
                        "radius_m": fc["radius_m"],
                    }
                )

            meteo_rain = steering.minutely_15_precip_mm_hr.get(horizon, steering.surface_precip_mm_hr)
            sat_rain = (convective_contrib / max(1.0, convective_weight)) if convective_weight > 0.05 else 0.0
            blended_rain = round(
                max(
                    0.0,
                    (w_meteo * meteo_rain)
                    + (w_mosdac * sat_rain * (0.65 + 0.35 * cloud_cover_factor)),
                ),
                2,
            )

            arriving_now = [
                fc["arrival_eta_min"]
                for fc in fused_cells
                if fc["arrival_eta_min"] is not None and fc["arrival_eta_min"] <= horizon
            ]

            trajectory.append(
                {
                    "horizon_min": horizon,
                    "eta_utc": eta_utc,
                    "est_rain_mm_hr": blended_rain,
                    "arriving_cells_count": len(arriving_now),
                    "nearest_arrival_eta_min": min(arriving_now) if arriving_now else None,
                    "projected_cells": projected_cells,
                }
            )

        # Current/origin cell snapshots for map visualization (empty on clear sky!)
        active_cells_snapshot = [
            {
                "cell_id": fc["cell"].cell_id,
                "lat": fc["cell"].lat,
                "lon": fc["cell"].lon,
                "altitude_hpa": fc["cell"].altitude_hpa,
                "steering_layer": fc["steering_layer"],
                "u_ms": round(fc["u_fused"], 3),
                "v_ms": round(fc["v_fused"], 3),
                "speed_ms": fc["speed_ms"],
                "speed_kmh": fc["speed_kmh"],
                "bearing_deg": fc["bearing_deg"],
                "heading_deg": fc["heading_deg"],
                "ir1_bt_k": fc["cell"].ir1_bt_k,
                "density": fc["density"],
                "density_pct": fc["density_pct"],
                "rain_mm_hr": fc["rain_mm_hr"],
                "radius_m": fc["radius_m"],
                "initial_dist_km": fc["initial_dist_km"],
                "arrival_eta_min": fc["arrival_eta_min"],
            }
            for fc in fused_cells
        ]

        all_etas = [fc["arrival_eta_min"] for fc in fused_cells if fc["arrival_eta_min"] is not None]
        next_arrival_eta = min(all_etas) if all_etas else None
        peak_rain = max([steering.surface_precip_mm_hr] + [step["est_rain_mm_hr"] for step in trajectory])

        if not active_cells_snapshot and peak_rain <= 0.0:
            data_source = f"Clear Sky — {int(round(avg_cloud_pct))}% Cloud Cover"
            condition = f"Clear Sky • {int(round(avg_cloud_pct))}% Cloud Cover (Live)"
        else:
            rv_tag = " + RainViewer" if steering.rainviewer.get("available") else ""
            if steering.source_status == "live":
                data_source = f"Live Open-Meteo Spatial Grid + MOSDAC{rv_tag}"
            else:
                data_source = f"Offline Fallback — {int(round(avg_cloud_pct))}% Cloud Cover"
            if peak_rain >= 15.0:
                condition = "Heavy Convective Rainband Approaching"
            elif peak_rain >= 2.5 or next_arrival_eta is not None:
                condition = "Active Cloud & Wind Advection"
            else:
                condition = f"Scattered Clouds • {int(round(avg_cloud_pct))}% Cover"

        return {
            "generated_at": now_utc.isoformat(),
            "fetched_at_ist": steering.fetched_at_ist,
            "data_source": data_source,
            "cloud_cover_pct": avg_cloud_pct,
            "spatial_grid_summary": {
                "grid_points": len(grid_pts),
                "cloudy_points": len(cloudy_grid_pts),
                "avg_cloud_cover_pct": avg_cloud_pct,
                "max_cloud_cover_pct": max_cloud_pct,
                "rainviewer": steering.rainviewer,
            },
            "location": {"lat": round(target_lat, 5), "lon": round(target_lon, 5)},
            "fused_vector": {
                "speed_ms": round(agg_speed_ms, 2),
                "speed_kmh": round(agg_speed_ms * 3.6, 1),
                "bearing_deg": round(agg_bearing, 1),
                "heading_deg": round(agg_heading, 1),
                "compass": compass,
                "u_ms": round(agg_u, 4),
                "v_ms": round(agg_v, 4),
            },
            "sources": {
                "mosdac": {
                    "status": mosdac.source_status,
                    "dataset_id": mosdac.dataset_id,
                    "observed_at": mosdac.observed_at.isoformat(),
                    "age_minutes": mosdac.age_minutes,
                    "weight": w_mosdac,
                    "cell_count": len(mosdac.cells),
                },
                "open_meteo": {
                    "status": steering.source_status,
                    "fetched_at": steering.fetched_at.isoformat(),
                    "fetched_at_ist": steering.fetched_at_ist,
                    "weight": w_meteo,
                    "temp_c": steering.temp_c,
                    "humidity_pct": steering.humidity_pct,
                    "precipitation_mm_hr": steering.surface_precip_mm_hr,
                    "cloud_cover_pct": {
                        "total": avg_cloud_pct,
                        "low": steering.cloud_cover_low_pct,
                        "mid": steering.cloud_cover_mid_pct,
                        "high": steering.cloud_cover_high_pct,
                    },
                    "steering_winds_ms": {
                        "80m": {
                            "speed_ms": steering.wind_80m.speed_ms,
                            "direction_deg": steering.wind_80m.direction_deg,
                            "u_ms": steering.wind_80m.u_ms,
                            "v_ms": steering.wind_80m.v_ms,
                        },
                        "850hPa": {
                            "speed_ms": steering.wind_850hpa.speed_ms,
                            "direction_deg": steering.wind_850hpa.direction_deg,
                            "u_ms": steering.wind_850hpa.u_ms,
                            "v_ms": steering.wind_850hpa.v_ms,
                        },
                        "500hPa": {
                            "speed_ms": steering.wind_500hpa.speed_ms,
                            "direction_deg": steering.wind_500hpa.direction_deg,
                            "u_ms": steering.wind_500hpa.u_ms,
                            "v_ms": steering.wind_500hpa.v_ms,
                        },
                    },
                },
            },
            "summary": {
                "current_rain_mm_hr": steering.surface_precip_mm_hr,
                "peak_rain_mm_hr": round(peak_rain, 2),
                "next_arrival_eta_min": next_arrival_eta,
                "condition": condition,
            },
            "cloud_cells": active_cells_snapshot,
            "active_cells": active_cells_snapshot,
            "trajectory": trajectory,
        }
