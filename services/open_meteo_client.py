from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
import logging
import math
import os
from typing import Any, Optional

import httpx
from dotenv import load_dotenv

load_dotenv()

logger = logging.getLogger("floodforge.open_meteo")

DEFAULT_OPEN_METEO_URL = os.getenv("OPEN_METEO_URL", "https://api.open-meteo.com/v1/forecast")
DEFAULT_LAT = float(os.getenv("DEFAULT_LAT", "13.0827"))
DEFAULT_LON = float(os.getenv("DEFAULT_LON", "80.2707"))
DEFAULT_TIMEOUT = float(os.getenv("OPEN_METEO_TIMEOUT_SEC", "8.0"))


def met_to_uv(speed_ms: float, direction_deg: float) -> tuple[float, float]:
    """
    Convert meteorological wind vector (speed in m/s, direction in degrees where
    0 deg is blowing FROM North) into mathematical zonal (U, East+) and
    meridional (V, North+) components in m/s.
    """
    rad = math.radians(direction_deg)
    u = -speed_ms * math.sin(rad)
    v = -speed_ms * math.cos(rad)
    return u, v


def uv_to_met(u_ms: float, v_ms: float) -> tuple[float, float, float]:
    """
    Convert (u, v) velocity in m/s back to (speed_ms, bearing_from_deg, heading_to_deg).
    """
    speed = math.hypot(u_ms, v_ms)
    if speed < 1e-9:
        return 0.0, 0.0, 0.0
    bearing_from = (math.degrees(math.atan2(-u_ms, -v_ms)) + 360.0) % 360.0
    heading_to = (math.degrees(math.atan2(u_ms, v_ms)) + 360.0) % 360.0
    return speed, bearing_from, heading_to


@dataclass(frozen=True)
class WindVector:
    speed_ms: float
    direction_deg: float
    u_ms: float
    v_ms: float


@dataclass(frozen=True)
class OpenMeteoSteeringData:
    lat: float
    lon: float
    fetched_at: datetime
    source_status: str  # "live" | "fallback"
    temp_c: float
    humidity_pct: float
    surface_precip_mm_hr: float
    wind_80m: WindVector
    wind_850hpa: WindVector
    wind_500hpa: WindVector
    cloud_cover_low_pct: float
    cloud_cover_mid_pct: float
    cloud_cover_high_pct: float
    minutely_15_precip_mm_hr: dict[int, float]  # horizon_min -> mm/hr


class OpenMeteoClient:
    """Async client fetching 15-min and pressure-level steering winds from Open-Meteo."""

    def __init__(
        self,
        base_url: str = DEFAULT_OPEN_METEO_URL,
        timeout_sec: float = DEFAULT_TIMEOUT,
    ) -> None:
        self.base_url = base_url
        self.timeout_sec = timeout_sec

    @staticmethod
    def _closest_time_index(times: list[str], now_utc: datetime) -> int:
        if not times:
            return 0
        best_idx = 0
        best_diff = float("inf")
        for idx, ts in enumerate(times):
            try:
                dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                diff = abs((dt - now_utc).total_seconds())
                if diff < best_diff:
                    best_diff = diff
                    best_idx = idx
            except ValueError:
                continue
        return best_idx

    @staticmethod
    def _safe_float(seq: list[Any], idx: int, default: float) -> float:
        if not seq or idx < 0 or idx >= len(seq) or seq[idx] is None:
            return default
        try:
            return float(seq[idx])
        except (TypeError, ValueError):
            return default

    def _build_vector(self, speed_ms: float, direction_deg: float) -> WindVector:
        u, v = met_to_uv(speed_ms, direction_deg)
        return WindVector(
            speed_ms=round(speed_ms, 3),
            direction_deg=round(direction_deg % 360.0, 1),
            u_ms=round(u, 4),
            v_ms=round(v, 4),
        )

    def _parse_response(
        self, payload: dict[str, Any], lat: float, lon: float, now_utc: datetime
    ) -> OpenMeteoSteeringData:
        current = payload.get("current", {})
        minutely = payload.get("minutely_15", {})
        hourly = payload.get("hourly", {})

        m_times = minutely.get("time", [])
        m_idx = self._closest_time_index(m_times, now_utc)

        h_times = hourly.get("time", [])
        h_idx = self._closest_time_index(h_times, now_utc)

        spd_80 = self._safe_float(minutely.get("wind_speed_80m", []), m_idx, 6.5)
        dir_80 = self._safe_float(minutely.get("wind_direction_80m", []), m_idx, 55.0)
        # Open-Meteo minutely_15 precipitation is mm over 15 min -> * 4 for mm/hr rate
        m15_precip_mm = self._safe_float(minutely.get("precipitation", []), m_idx, 0.0)

        spd_850 = self._safe_float(hourly.get("wind_speed_850hPa", []), h_idx, 9.5)
        dir_850 = self._safe_float(hourly.get("wind_direction_850hPa", []), h_idx, 60.0)
        spd_500 = self._safe_float(hourly.get("wind_speed_500hPa", []), h_idx, 14.0)
        dir_500 = self._safe_float(hourly.get("wind_direction_500hPa", []), h_idx, 75.0)

        cc_low = self._safe_float(hourly.get("cloud_cover_low", []), h_idx, 65.0)
        cc_mid = self._safe_float(hourly.get("cloud_cover_mid", []), h_idx, 55.0)
        cc_high = self._safe_float(hourly.get("cloud_cover_high", []), h_idx, 40.0)

        temp_c = float(current.get("temperature_2m", 28.0) or 28.0)
        humidity_pct = float(current.get("relative_humidity_2m", 86.0) or 86.0)
        cur_precip = current.get("precipitation")
        surface_precip_mm_hr = (
            float(cur_precip) if cur_precip is not None else round(m15_precip_mm * 4.0, 2)
        )

        # Build horizon precipitation lookup for +15 .. +180 mins
        horizons: dict[int, float] = {}
        precip_series = minutely.get("precipitation", [])
        for horizon_min in (15, 30, 45, 60, 90, 120, 180):
            step_offset = horizon_min // 15
            target_idx = min(len(precip_series) - 1, m_idx + step_offset) if precip_series else -1
            step_mm = self._safe_float(precip_series, target_idx, m15_precip_mm)
            horizons[horizon_min] = round(max(0.0, step_mm * 4.0), 2)

        return OpenMeteoSteeringData(
            lat=lat,
            lon=lon,
            fetched_at=now_utc,
            source_status="live",
            temp_c=round(temp_c, 1),
            humidity_pct=round(humidity_pct, 1),
            surface_precip_mm_hr=round(max(0.0, surface_precip_mm_hr), 2),
            wind_80m=self._build_vector(spd_80, dir_80),
            wind_850hpa=self._build_vector(spd_850, dir_850),
            wind_500hpa=self._build_vector(spd_500, dir_500),
            cloud_cover_low_pct=round(cc_low, 1),
            cloud_cover_mid_pct=round(cc_mid, 1),
            cloud_cover_high_pct=round(cc_high, 1),
            minutely_15_precip_mm_hr=horizons,
        )

    def _fallback_data(self, lat: float, lon: float, now_utc: datetime) -> OpenMeteoSteeringData:
        # Realistic Indian NE/SW monsoon steering profile fallback (m/s)
        horizons = {15: 8.4, 30: 11.2, 45: 14.6, 60: 12.8, 90: 9.5, 120: 6.2, 180: 4.8}
        return OpenMeteoSteeringData(
            lat=lat,
            lon=lon,
            fetched_at=now_utc,
            source_status="fallback",
            temp_c=28.0,
            humidity_pct=87.0,
            surface_precip_mm_hr=6.8,
            wind_80m=self._build_vector(6.2, 52.0),
            wind_850hpa=self._build_vector(9.8, 58.0),
            wind_500hpa=self._build_vector(13.4, 68.0),
            cloud_cover_low_pct=72.0,
            cloud_cover_mid_pct=64.0,
            cloud_cover_high_pct=48.0,
            minutely_15_precip_mm_hr=horizons,
        )

    async def fetch_steering_winds(
        self,
        lat: Optional[float] = None,
        lon: Optional[float] = None,
        client: Optional[httpx.AsyncClient] = None,
    ) -> OpenMeteoSteeringData:
        target_lat = DEFAULT_LAT if lat is None else float(lat)
        target_lon = DEFAULT_LON if lon is None else float(lon)
        now_utc = datetime.now(timezone.utc)

        params = {
            "latitude": target_lat,
            "longitude": target_lon,
            "wind_speed_unit": "ms",
            "timezone": "UTC",
            "forecast_days": 1,
            "current": "temperature_2m,relative_humidity_2m,precipitation",
            "minutely_15": "wind_speed_80m,wind_direction_80m,precipitation",
            "hourly": (
                "cloud_cover_low,cloud_cover_mid,cloud_cover_high,"
                "wind_speed_850hPa,wind_direction_850hPa,"
                "wind_speed_500hPa,wind_direction_500hPa"
            ),
        }

        try:
            if client is not None:
                resp = await client.get(self.base_url, params=params, timeout=self.timeout_sec)
                resp.raise_for_status()
                return self._parse_response(resp.json(), target_lat, target_lon, now_utc)

            async with httpx.AsyncClient(timeout=self.timeout_sec) as owned_client:
                resp = await owned_client.get(self.base_url, params=params)
                resp.raise_for_status()
                return self._parse_response(resp.json(), target_lat, target_lon, now_utc)
        except Exception as exc:
            logger.warning(
                "Open-Meteo fetch failed for (%.4f, %.4f): %s; using steering fallback",
                target_lat,
                target_lon,
                exc,
            )
            return self._fallback_data(target_lat, target_lon, now_utc)
