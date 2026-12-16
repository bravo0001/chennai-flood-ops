from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import logging
import math
import os
import time
from typing import Any, Optional

import httpx
from dotenv import load_dotenv

load_dotenv()

logger = logging.getLogger("floodforge.open_meteo")

DEFAULT_OPEN_METEO_URL = os.getenv("OPEN_METEO_URL", "https://api.open-meteo.com/v1/forecast")
RAINVIEWER_MAPS_URL = "https://api.rainviewer.com/public/weather-maps.json"
DEFAULT_LAT = float(os.getenv("DEFAULT_LAT", "13.0827"))
DEFAULT_LON = float(os.getenv("DEFAULT_LON", "80.2707"))
DEFAULT_TIMEOUT = float(os.getenv("OPEN_METEO_TIMEOUT_SEC", "8.0"))
SPATIAL_CACHE_TTL_SEC = 600.0  # 10-minute spatial grid cache
IST_TZ = timezone(timedelta(hours=5, minutes=30))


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
class SpatialGridPoint:
    grid_id: str
    lat: float
    lon: float
    cloud_cover_pct: float
    cloud_cover_low_pct: float
    cloud_cover_mid_pct: float
    cloud_cover_high_pct: float
    precipitation_mm_hr: float
    rain_mm_hr: float
    wind_10m_speed_ms: float
    wind_10m_dir_deg: float
    wind_850hpa: WindVector
    altitude_hpa: float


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
    fetched_at_ist: str = ""
    cloud_cover_total_pct: float = 0.0
    spatial_grid_points: list[SpatialGridPoint] = field(default_factory=list)
    rainviewer: dict[str, Any] = field(default_factory=dict)


def build_spatial_grid_coords(lat: float, lon: float) -> list[tuple[float, float]]:
    """
    Generate a 6x6 spatial grid (36 points).
    Uses Greater Chennai + adjacent Bay of Bengal bounds (lat 12.75..13.45, lon 79.95..80.65)
    when querying Chennai, or centers symmetrically (+/-0.35 deg) for any other city.
    """
    is_chennai = 12.2 <= lat <= 13.8 and 79.4 <= lon <= 81.2
    if is_chennai:
        lat_min, lat_max = 12.75, 13.45
        lon_min, lon_max = 79.95, 80.65
    else:
        lat_min, lat_max = lat - 0.35, lat + 0.35
        lon_min, lon_max = lon - 0.35, lon + 0.35

    lats = [round(lat_min + i * (lat_max - lat_min) / 5.0, 4) for i in range(6)]
    lons = [round(lon_min + j * (lon_max - lon_min) / 5.0, 4) for j in range(6)]
    coords: list[tuple[float, float]] = []
    for la in lats:
        for lo in lons:
            coords.append((la, lo))
    return coords


class OpenMeteoClient:
    """Async client fetching 15-min steering winds and 36-point spatial grids from Open-Meteo."""

    def __init__(
        self,
        base_url: str = DEFAULT_OPEN_METEO_URL,
        timeout_sec: float = DEFAULT_TIMEOUT,
        spatial_cache_ttl_sec: float = SPATIAL_CACHE_TTL_SEC,
    ) -> None:
        self.base_url = base_url
        self.timeout_sec = timeout_sec
        self.spatial_cache_ttl_sec = spatial_cache_ttl_sec
        self._spatial_cache: dict[tuple[float, float], tuple[float, list[SpatialGridPoint], str, dict[str, Any]]] = {}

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

    @staticmethod
    def _dominant_altitude_hpa(low: float, mid: float, high: float) -> float:
        if low >= mid and low >= high:
            return 850.0
        if mid >= high:
            return 700.0
        return 300.0

    def _parse_single_point_payload(
        self, payload: dict[str, Any], lat: float, lon: float, now_utc: datetime
    ) -> OpenMeteoSteeringData:
        current = payload.get("current", {})
        minutely = payload.get("minutely_15", {})
        hourly = payload.get("hourly", {})

        m_times = minutely.get("time", [])
        m_idx = self._closest_time_index(m_times, now_utc)

        h_times = hourly.get("time", [])
        h_idx = self._closest_time_index(h_times, now_utc)

        spd_80 = self._safe_float(minutely.get("wind_speed_80m", []), m_idx, 4.0)
        dir_80 = self._safe_float(minutely.get("wind_direction_80m", []), m_idx, 55.0)
        m15_precip_mm = self._safe_float(minutely.get("precipitation", []), m_idx, 0.0)

        spd_850 = self._safe_float(hourly.get("wind_speed_850hPa", []), h_idx, 5.5)
        dir_850 = self._safe_float(hourly.get("wind_direction_850hPa", []), h_idx, 60.0)
        spd_500 = self._safe_float(hourly.get("wind_speed_500hPa", []), h_idx, 8.5)
        dir_500 = self._safe_float(hourly.get("wind_direction_500hPa", []), h_idx, 75.0)

        cc_total = self._safe_float(hourly.get("cloud_cover", []), h_idx, 0.0)
        cc_low = self._safe_float(hourly.get("cloud_cover_low", []), h_idx, 0.0)
        cc_mid = self._safe_float(hourly.get("cloud_cover_mid", []), h_idx, 0.0)
        cc_high = self._safe_float(hourly.get("cloud_cover_high", []), h_idx, 0.0)

        temp_c = float(current.get("temperature_2m", 28.0) or 28.0)
        humidity_pct = float(current.get("relative_humidity_2m", 78.0) or 78.0)
        cur_precip = current.get("precipitation")
        surface_precip_mm_hr = (
            float(cur_precip) if cur_precip is not None else round(m15_precip_mm * 4.0, 2)
        )

        horizons: dict[int, float] = {}
        precip_series = minutely.get("precipitation", [])
        for horizon_min in (15, 30, 45, 60, 90, 120, 180):
            step_offset = horizon_min // 15
            target_idx = min(len(precip_series) - 1, m_idx + step_offset) if precip_series else -1
            step_mm = self._safe_float(precip_series, target_idx, m15_precip_mm)
            horizons[horizon_min] = round(max(0.0, step_mm * 4.0), 2)

        ist_str = now_utc.astimezone(IST_TZ).strftime("%d %b %Y, %H:%M IST")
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
            fetched_at_ist=ist_str,
            cloud_cover_total_pct=round(cc_total, 1),
        )

    def _parse_spatial_grid_response(
        self, raw_json: Any, coords: list[tuple[float, float]], now_utc: datetime
    ) -> list[SpatialGridPoint]:
        items = raw_json if isinstance(raw_json, list) else [raw_json]
        points: list[SpatialGridPoint] = []
        for idx, item in enumerate(items):
            if not isinstance(item, dict):
                continue
            lat, lon = coords[idx] if idx < len(coords) else (
                float(item.get("latitude", DEFAULT_LAT)),
                float(item.get("longitude", DEFAULT_LON)),
            )
            hourly = item.get("hourly", {})
            h_times = hourly.get("time", [])
            h_idx = self._closest_time_index(h_times, now_utc)

            cc = max(0.0, min(100.0, self._safe_float(hourly.get("cloud_cover", []), h_idx, 0.0)))
            cc_low = max(0.0, min(100.0, self._safe_float(hourly.get("cloud_cover_low", []), h_idx, 0.0)))
            cc_mid = max(0.0, min(100.0, self._safe_float(hourly.get("cloud_cover_mid", []), h_idx, 0.0)))
            cc_high = max(0.0, min(100.0, self._safe_float(hourly.get("cloud_cover_high", []), h_idx, 0.0)))
            precip = max(0.0, self._safe_float(hourly.get("precipitation", []), h_idx, 0.0))
            rain = max(0.0, self._safe_float(hourly.get("rain", []), h_idx, precip))
            w10_spd = max(0.0, self._safe_float(hourly.get("wind_speed_10m", []), h_idx, 3.5))
            w10_dir = self._safe_float(hourly.get("wind_direction_10m", []), h_idx, 60.0)
            w850_spd = max(0.0, self._safe_float(hourly.get("wind_speed_850hPa", []), h_idx, w10_spd))
            w850_dir = self._safe_float(hourly.get("wind_direction_850hPa", []), h_idx, w10_dir)

            alt_hpa = self._dominant_altitude_hpa(cc_low, cc_mid, cc_high)
            points.append(
                SpatialGridPoint(
                    grid_id=f"GRID-{idx // 6}-{idx % 6}",
                    lat=round(float(item.get("latitude", lat)), 4),
                    lon=round(float(item.get("longitude", lon)), 4),
                    cloud_cover_pct=round(cc, 1),
                    cloud_cover_low_pct=round(cc_low, 1),
                    cloud_cover_mid_pct=round(cc_mid, 1),
                    cloud_cover_high_pct=round(cc_high, 1),
                    precipitation_mm_hr=round(precip, 2),
                    rain_mm_hr=round(rain, 2),
                    wind_10m_speed_ms=round(w10_spd, 2),
                    wind_10m_dir_deg=round(w10_dir % 360.0, 1),
                    wind_850hpa=self._build_vector(w850_spd, w850_dir),
                    altitude_hpa=alt_hpa,
                )
            )
        return points

    async def _fetch_rainviewer_meta(self, client: httpx.AsyncClient) -> dict[str, Any]:
        try:
            resp = await client.get(RAINVIEWER_MAPS_URL, timeout=2.5)
            if resp.status_code != 200:
                return {}
            data = resp.json()
            radar_past = (data.get("radar") or {}).get("past") or []
            if not radar_past:
                return {}
            latest = radar_past[-1]
            ts = int(latest.get("time", 0))
            tile_host = str(data.get("host") or "https://tilecache.rainviewer.com")
            path = str(latest.get("path") or "")
            return {
                "available": bool(ts and path),
                "latest_ts": ts,
                "latest_ist": datetime.fromtimestamp(ts, tz=IST_TZ).strftime("%H:%M IST") if ts else "",
                "tile_url_template": f"{tile_host}{path}/256/{{z}}/{{x}}/{{y}}/2/1_1.png" if path else "",
            }
        except Exception:
            return {}

    async def fetch_spatial_grid(
        self,
        lat: float,
        lon: float,
        client: Optional[httpx.AsyncClient] = None,
        bypass_cache: bool = False,
    ) -> tuple[list[SpatialGridPoint], str, dict[str, Any]]:
        """Batch-fetch 36-point Open-Meteo spatial grid with 10-minute cache."""
        is_chennai = 12.2 <= lat <= 13.8 and 79.4 <= lon <= 81.2
        cache_key = (13.10, 80.30) if is_chennai else (round(lat, 2), round(lon, 2))
        now_mono = time.monotonic()

        if not bypass_cache:
            cached = self._spatial_cache.get(cache_key)
            if cached and (now_mono - cached[0]) < self.spatial_cache_ttl_sec:
                return cached[1], cached[2], cached[3]

        coords = build_spatial_grid_coords(lat, lon)
        params = {
            "latitude": ",".join(str(c[0]) for c in coords),
            "longitude": ",".join(str(c[1]) for c in coords),
            "wind_speed_unit": "ms",
            "timezone": "UTC",
            "forecast_days": 1,
            "hourly": (
                "cloud_cover,cloud_cover_low,cloud_cover_mid,cloud_cover_high,"
                "precipitation,rain,wind_speed_10m,wind_direction_10m,"
                "wind_speed_850hPa,wind_direction_850hPa"
            ),
        }

        now_utc = datetime.now(timezone.utc)
        ist_str = now_utc.astimezone(IST_TZ).strftime("%d %b %Y, %H:%M IST")

        try:
            if client is not None:
                resp = await client.get(self.base_url, params=params, timeout=self.timeout_sec)
                resp.raise_for_status()
                points = self._parse_spatial_grid_response(resp.json(), coords, now_utc)
            else:
                async with httpx.AsyncClient(timeout=self.timeout_sec) as owned:
                    resp = await owned.get(self.base_url, params=params)
                    resp.raise_for_status()
                    points = self._parse_spatial_grid_response(resp.json(), coords, now_utc)

            has_rain = any(p.precipitation_mm_hr > 0.0 or p.rain_mm_hr > 0.0 for p in points)
            rv_meta: dict[str, Any] = {}
            if has_rain and client is not None:
                rv_meta = await self._fetch_rainviewer_meta(client)

            self._spatial_cache[cache_key] = (now_mono, points, ist_str, rv_meta)
            return points, ist_str, rv_meta
        except Exception as exc:
            logger.warning("Open-Meteo 36-point spatial grid failed: %s", exc)
            return [], ist_str, {}

    def _fallback_data(self, lat: float, lon: float, now_utc: datetime) -> OpenMeteoSteeringData:
        # Clean clear-sky fallback (no hallucinated ocean storms when offline)
        horizons = {15: 0.0, 30: 0.0, 45: 0.0, 60: 0.0, 90: 0.0, 120: 0.0, 180: 0.0}
        ist_str = now_utc.astimezone(IST_TZ).strftime("%d %b %Y, %H:%M IST")
        return OpenMeteoSteeringData(
            lat=lat,
            lon=lon,
            fetched_at=now_utc,
            source_status="fallback",
            temp_c=28.0,
            humidity_pct=75.0,
            surface_precip_mm_hr=0.0,
            wind_80m=self._build_vector(3.8, 52.0),
            wind_850hpa=self._build_vector(5.2, 58.0),
            wind_500hpa=self._build_vector(8.1, 68.0),
            cloud_cover_low_pct=0.0,
            cloud_cover_mid_pct=0.0,
            cloud_cover_high_pct=0.0,
            minutely_15_precip_mm_hr=horizons,
            fetched_at_ist=ist_str,
            cloud_cover_total_pct=0.0,
            spatial_grid_points=[],
            rainviewer={},
        )

    async def fetch_steering_winds(
        self,
        lat: Optional[float] = None,
        lon: Optional[float] = None,
        client: Optional[httpx.AsyncClient] = None,
        include_spatial_grid: bool = False,
        bypass_cache: bool = False,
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
                "cloud_cover,cloud_cover_low,cloud_cover_mid,cloud_cover_high,"
                "wind_speed_850hPa,wind_direction_850hPa,"
                "wind_speed_500hPa,wind_direction_500hPa"
            ),
        }

        try:
            if client is not None:
                resp = await client.get(self.base_url, params=params, timeout=self.timeout_sec)
                resp.raise_for_status()
                steering = self._parse_single_point_payload(resp.json(), target_lat, target_lon, now_utc)
            else:
                async with httpx.AsyncClient(timeout=self.timeout_sec) as owned_client:
                    resp = await owned_client.get(self.base_url, params=params)
                    resp.raise_for_status()
                    steering = self._parse_single_point_payload(resp.json(), target_lat, target_lon, now_utc)

            if include_spatial_grid:
                grid_pts, grid_ist, rv_meta = await self.fetch_spatial_grid(
                    target_lat, target_lon, client=client, bypass_cache=bypass_cache
                )
                return OpenMeteoSteeringData(
                    lat=steering.lat,
                    lon=steering.lon,
                    fetched_at=steering.fetched_at,
                    source_status=steering.source_status,
                    temp_c=steering.temp_c,
                    humidity_pct=steering.humidity_pct,
                    surface_precip_mm_hr=steering.surface_precip_mm_hr,
                    wind_80m=steering.wind_80m,
                    wind_850hpa=steering.wind_850hpa,
                    wind_500hpa=steering.wind_500hpa,
                    cloud_cover_low_pct=steering.cloud_cover_low_pct,
                    cloud_cover_mid_pct=steering.cloud_cover_mid_pct,
                    cloud_cover_high_pct=steering.cloud_cover_high_pct,
                    minutely_15_precip_mm_hr=steering.minutely_15_precip_mm_hr,
                    fetched_at_ist=grid_ist or steering.fetched_at_ist,
                    cloud_cover_total_pct=steering.cloud_cover_total_pct,
                    spatial_grid_points=grid_pts,
                    rainviewer=rv_meta,
                )
            return steering
        except Exception as exc:
            logger.warning(
                "Open-Meteo fetch failed for (%.4f, %.4f): %s; using steering fallback",
                target_lat,
                target_lon,
                exc,
            )
            return self._fallback_data(target_lat, target_lon, now_utc)
