from __future__ import annotations

import asyncio
import io
import logging
import os
import re
import time
from typing import Any, Dict, Optional

import httpx
from bs4 import BeautifulSoup
from pypdf import PdfReader

logger = logging.getLogger("floodforge.imd_chennai")

RMC_BASE_URL = "https://mausam.imd.gov.in/chennai"
NOWCAST_PDF_URL = f"{RMC_BASE_URL}/mcdata/nowcast.pdf"
RMC_STATIONS_URL = "https://mausam.imd.gov.in/imd_latest/contents/Todaysweather_mc.php?id=26"
IMD_CITY_API_URL = "https://api.imd.gov.in/api/v1/cityforecast?id=43279"  # Chennai station ID


class IMDChennaiClient:
    """Async ingestion for RMC Chennai 3h nowcast PDF, station observations, and IMD city forecast."""

    def __init__(self, cache_ttl_seconds: int = 900) -> None:
        self.cache_ttl = cache_ttl_seconds
        self._cached_payload: Optional[Dict[str, Any]] = None
        self._last_fetched: float = 0.0
        self._lock = asyncio.Lock()

    async def fetch_all(self, client: Optional[httpx.AsyncClient] = None) -> Dict[str, Any]:
        now = time.time()
        if self._cached_payload and (now - self._last_fetched) < self.cache_ttl:
            return self._cached_payload

        async with self._lock:
            now = time.time()
            if self._cached_payload and (now - self._last_fetched) < self.cache_ttl:
                return self._cached_payload

            owns_client = client is None
            http_client = client or httpx.AsyncClient(
                timeout=httpx.Timeout(2.5, connect=1.5),
                follow_redirects=True,
            )
            try:
                nowcast_data, station_data, official_api = await asyncio.gather(
                    self._fetch_nowcast_pdf(http_client),
                    self._fetch_station_observations(http_client),
                    self._fetch_imd_api(http_client),
                )
            finally:
                if owns_client:
                    await http_client.aclose()

            pdf_live = nowcast_data.get("warning_level") not in (None, "", "UNKNOWN")
            is_live = bool(pdf_live or station_data or official_api)
            calibration = self.compute_calibration(nowcast_data, station_data, official_api)

            payload = {
                "source": "RMC Chennai (mausam.imd.gov.in)",
                "fetched_at_unix": int(now),
                "nowcast_bulletin": nowcast_data,
                "station_observations": station_data,
                "official_forecast": official_api,
                "calibration": calibration,
                "status": "live" if is_live else "fallback",
            }
            self._cached_payload = payload
            self._last_fetched = now
            return payload

    async def _fetch_nowcast_pdf(self, client: httpx.AsyncClient) -> Dict[str, Any]:
        try:
            resp = await client.get(NOWCAST_PDF_URL, timeout=2.5)
            resp.raise_for_status()
            reader = PdfReader(io.BytesIO(resp.content))
            raw_text = "\n".join(page.extract_text() or "" for page in reader.pages)
            compact = " ".join(raw_text.split())
            lowered = compact.lower()

            warning_level = "GREEN"
            no_severe = "severe weather warning nil" in lowered or "warning nil" in lowered
            if not no_severe:
                if any(w in lowered for w in ("heavy rain", "very heavy", "squall", "red warning", "red alert")):
                    warning_level = "RED"
                elif any(
                    w in lowered
                    for w in ("thunderstorm", "moderate rain", "light rain", "orange", "yellow")
                ):
                    warning_level = "AMBER"

            # Extract IST validity window cleanly (e.g. "2030–2330 IST")
            ist_times = re.findall(r"(\d{4})\s*HOURS\s*IST", compact, re.I)
            if len(ist_times) >= 3:
                validity = f"{ist_times[1]}–{ist_times[2]} IST"
            elif len(ist_times) == 2:
                validity = f"{ist_times[0]}–{ist_times[1]} IST"
            else:
                m = re.search(r"Valid\s*(?:upto|till|from)[:\s]+([^\n]{4,35})", raw_text, re.I)
                validity = m.group(1).strip() if m else "3-Hour Window"

            return {
                "warning_level": warning_level,
                "validity": validity,
                "summary_text": compact[:500],
            }
        except Exception as exc:
            logger.warning("Failed to parse RMC Chennai nowcast.pdf: %s", exc)
            return {
                "warning_level": "UNKNOWN",
                "validity": "Unavailable",
                "summary_text": "RMC Chennai nowcast PDF unreachable; using fallback baseline.",
            }

    async def _fetch_station_observations(self, client: httpx.AsyncClient) -> Dict[str, Any]:
        stations: Dict[str, Any] = {}
        for url in (RMC_STATIONS_URL, f"{RMC_BASE_URL}/"):
            try:
                resp = await client.get(url, timeout=2.5)
                resp.raise_for_status()
                soup = BeautifulSoup(resp.text, "html.parser")

                for row in soup.find_all("tr"):
                    cells = [c.get_text(" ", strip=True) for c in row.find_all(["td", "th"])]
                    if len(cells) < 2:
                        continue
                    row_str = " ".join(cells).lower()
                    if "nungambakkam" in row_str or "meenambakkam" in row_str:
                        name = "Nungambakkam" if "nungambakkam" in row_str else "Meenambakkam"
                        stations[name] = {
                            "raw_cells": cells,
                            "max_temp_c": self._extract_float(cells[1]) if len(cells) > 1 else None,
                            "min_temp_c": self._extract_float(cells[3]) if len(cells) > 3 else None,
                            "rh_1730_pct": self._extract_float(cells[6]) if len(cells) > 6 else None,
                            "rainfall_24h_mm": self._extract_rainfall_mm(cells[-1]),
                        }
                if stations:
                    break
            except Exception as exc:
                logger.warning("Failed to scrape RMC Chennai station table (%s): %s", url, exc)
        return stations

    async def _fetch_imd_api(self, client: httpx.AsyncClient) -> Dict[str, Any]:
        headers: Dict[str, str] = {"User-Agent": "FloodForge/1.0"}
        api_key = os.getenv("IMD_API_KEY", "").strip()
        if api_key:
            headers["x-api-key"] = api_key
        try:
            resp = await client.get(IMD_CITY_API_URL, headers=headers, timeout=2.5)
            if resp.status_code == 200:
                data = resp.json()
                record = data[0] if isinstance(data, list) and data else data
                if isinstance(record, dict):
                    return {
                        "past_24h_rainfall_mm": record.get("Past_24_hrs_Rainfall"),
                        "todays_forecast": record.get("Todays_Forecast"),
                        "humidity_0830": record.get("Relative_Humidity_at_0830"),
                    }
        except Exception as exc:
            logger.debug("IMD public JSON endpoint skipped: %s", exc)
        return {}

    @staticmethod
    def compute_calibration(
        nowcast_data: Dict[str, Any],
        station_data: Dict[str, Any],
        official_api: Dict[str, Any],
    ) -> Dict[str, Any]:
        """Derive antecedent soil-saturation runoff multiplier & bulletin rain floor."""
        obs_values = [
            float(st.get("rainfall_24h_mm") or 0.0) for st in (station_data or {}).values()
        ]
        if official_api and official_api.get("past_24h_rainfall_mm") is not None:
            obs_values.append(IMDChennaiClient._extract_rainfall_mm(str(official_api["past_24h_rainfall_mm"])))
        obs_max_mm = round(max(obs_values), 1) if obs_values else 0.0

        if obs_max_mm >= 65.0:
            mult = 1.35
            soil_state = "Saturated catchment (>=65mm/24h)"
        elif obs_max_mm >= 25.0:
            mult = 1.20
            soil_state = "Wet antecedent ground (>=25mm/24h)"
        elif obs_max_mm >= 5.0:
            mult = 1.10
            soil_state = "Moist sub-base (>=5mm/24h)"
        else:
            mult = 1.00
            soil_state = "Normal baseline"

        warning_level = str((nowcast_data or {}).get("warning_level") or "UNKNOWN").upper()
        if warning_level == "RED":
            floor_mm_hr = 45.0
        elif warning_level == "AMBER":
            floor_mm_hr = 15.0
        else:
            floor_mm_hr = 0.0

        return {
            "warning_level": warning_level,
            "observed_24h_max_mm": obs_max_mm,
            "runoff_multiplier": mult,
            "warning_floor_mm_hr": floor_mm_hr,
            "soil_state": soil_state,
        }

    @staticmethod
    def _extract_float(text: str) -> Optional[float]:
        match = re.search(r"(-?\d+(?:\.\d+)?)", str(text))
        return float(match.group(1)) if match else None

    @staticmethod
    def _extract_rainfall_mm(text: str) -> float:
        low = str(text).strip().lower()
        if "trace" in low:
            return 0.1
        if "nil" in low or low in ("--", "-", "na", ""):
            return 0.0
        match = re.search(r"(\d+(?:\.\d+)?)", low)
        return float(match.group(1)) if match else 0.0
