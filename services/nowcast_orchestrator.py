from __future__ import annotations

import asyncio
import logging
import ssl
import time
from typing import Any, Optional

import httpx

from engine.nowcast_fusion import NowcastFusionEngine
from services.imd_chennai_client import IMDChennaiClient
from services.mosdac_client import MosdacClient
from services.open_meteo_client import DEFAULT_LAT, DEFAULT_LON, OpenMeteoClient

logger = logging.getLogger("floodforge.orchestrator")
_SHARED_SSL_CONTEXT = ssl.create_default_context()


class NowcastOrchestrator:
    """Coordinates parallel async ingestion from Open-Meteo, ISRO MOSDAC, and RMC Chennai IMD."""

    def __init__(
        self,
        open_meteo_client: Optional[OpenMeteoClient] = None,
        mosdac_client: Optional[MosdacClient] = None,
        imd_client: Optional[IMDChennaiClient] = None,
        fusion_engine: Optional[NowcastFusionEngine] = None,
        cache_ttl_sec: float = 60.0,
    ) -> None:
        self.open_meteo = open_meteo_client or OpenMeteoClient()
        self.mosdac = mosdac_client or MosdacClient()
        self.imd = imd_client or IMDChennaiClient()
        self.fusion = fusion_engine or NowcastFusionEngine()
        self.cache_ttl_sec = cache_ttl_sec
        self._cache: dict[tuple[float, float], tuple[float, dict[str, Any]]] = {}
        self._lock = asyncio.Lock()

    async def get_nowcast(
        self,
        lat: Optional[float] = None,
        lon: Optional[float] = None,
        bypass_cache: bool = False,
    ) -> dict[str, Any]:
        target_lat = DEFAULT_LAT if lat is None else float(lat)
        target_lon = DEFAULT_LON if lon is None else float(lon)
        cache_key = (round(target_lat, 3), round(target_lon, 3))

        if not bypass_cache:
            cached = self._cache.get(cache_key)
            if cached and (time.monotonic() - cached[0]) < self.cache_ttl_sec:
                return cached[1]

        async with self._lock:
            if not bypass_cache:
                cached = self._cache.get(cache_key)
                if cached and (time.monotonic() - cached[0]) < self.cache_ttl_sec:
                    return cached[1]

            async with httpx.AsyncClient(
                follow_redirects=True, verify=_SHARED_SSL_CONTEXT
            ) as shared_client:
                steering_task = self.open_meteo.fetch_steering_winds(
                    target_lat,
                    target_lon,
                    client=shared_client,
                    include_spatial_grid=True,
                    bypass_cache=bypass_cache,
                )
                mosdac_task = self.mosdac.fetch_cloud_motion(
                    target_lat, target_lon, client=shared_client
                )
                is_chennai_region = 12.2 <= target_lat <= 13.8 and 79.4 <= target_lon <= 81.2
                if is_chennai_region:
                    steering_data, mosdac_data, imd_data = await asyncio.gather(
                        steering_task, mosdac_task, self.imd.fetch_all(client=shared_client)
                    )
                else:
                    steering_data, mosdac_data = await asyncio.gather(steering_task, mosdac_task)
                    imd_data = None

            result = self.fusion.fuse_and_advect(mosdac_data, steering_data)
            if imd_data is not None:
                cal = imd_data.get("calibration") or {}
                mult = float(cal.get("runoff_multiplier", 1.0))
                floor_mm = float(cal.get("warning_floor_mm_hr", 0.0))

                # Apply official RMC Chennai soil-saturation & bulletin warning calibration
                for step in result.get("trajectory", []):
                    raw_r = float(step.get("est_rain_mm_hr", 0.0))
                    step["uncalibrated_rain_mm_hr"] = raw_r
                    step["est_rain_mm_hr"] = round(max(floor_mm, raw_r * mult), 2)

                summary = result.get("summary", {})
                raw_cur = float(summary.get("current_rain_mm_hr", 0.0))
                cal_cur = round(max(floor_mm, raw_cur * mult), 2)
                cal_peak = max(
                    [cal_cur] + [float(s["est_rain_mm_hr"]) for s in result.get("trajectory", [])]
                )
                summary["current_rain_mm_hr"] = cal_cur
                summary["peak_rain_mm_hr"] = round(cal_peak, 2)
                summary["imd_runoff_multiplier"] = mult

                result["sources"]["imd_chennai"] = imd_data
                result["imd_chennai"] = imd_data

            self._cache[cache_key] = (time.monotonic(), result)
            return result
