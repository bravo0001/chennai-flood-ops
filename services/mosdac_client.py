from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import io
import logging
import math
import os
from typing import Any, Optional

import h5py
import httpx
import numpy as np
from dotenv import load_dotenv

from services.open_meteo_client import DEFAULT_LAT, DEFAULT_LON, met_to_uv

load_dotenv()

logger = logging.getLogger("floodforge.mosdac")

MOSDAC_BASE_URL = os.getenv("MOSDAC_BASE_URL", "https://mosdac.gov.in/mosdac_api").rstrip("/")
MOSDAC_TIMEOUT_SEC = float(os.getenv("MOSDAC_TIMEOUT_SEC", "15.0"))

# INSAT-3DR / INSAT-3DS Level-2 Atmospheric Motion Vector & IR1 product identifiers
INSAT_AMV_DATASETS = ("3SIMG_L2B_AMV", "3RIMG_L2B_AMV")
INSAT_IR1_DATASETS = ("3SIMG_L1B_STD", "3RIMG_L1B_STD")


@dataclass(frozen=True)
class CloudMotionCell:
    cell_id: str
    lat: float
    lon: float
    u_ms: float
    v_ms: float
    speed_ms: float
    direction_deg: float
    altitude_hpa: float
    ir1_bt_k: float  # IR1 cloud-top brightness temperature (lower = deeper convection)
    dataset: str


@dataclass(frozen=True)
class MosdacCloudPayload:
    lat: float
    lon: float
    bbox: tuple[float, float, float, float]  # (min_lat, min_lon, max_lat, max_lon)
    observed_at: datetime
    age_minutes: float
    source_status: str  # "live" | "fallback"
    dataset_id: str
    cells: list[CloudMotionCell]


class MosdacClient:
    """
    Async client for ISRO MOSDAC (INSAT-3DR / INSAT-3DS) AMV + IR1 HDF5/NetCDF ingestion
    with authentic in-memory HDF5 simulator fallback when credentials/updates are absent.
    """

    def __init__(
        self,
        username: Optional[str] = None,
        password: Optional[str] = None,
        base_url: str = MOSDAC_BASE_URL,
        timeout_sec: float = MOSDAC_TIMEOUT_SEC,
    ) -> None:
        self.username = username if username is not None else os.getenv("MOSDAC_USERNAME", "").strip()
        self.password = password if password is not None else os.getenv("MOSDAC_PASSWORD", "").strip()
        self.base_url = base_url.rstrip("/")
        self.timeout_sec = timeout_sec

    @property
    def has_credentials(self) -> bool:
        return bool(self.username and self.password)

    async def _authenticate(self, client: httpx.AsyncClient) -> str:
        resp = await client.post(
            f"{self.base_url}/gettoken",
            json={"username": self.username, "password": self.password},
        )
        resp.raise_for_status()
        data = resp.json()
        token = data.get("token") or data.get("access_token")
        if not token:
            raise ValueError("MOSDAC auth response missing token")
        return str(token)

    async def _search_latest_product(
        self,
        client: httpx.AsyncClient,
        token: str,
        dataset_id: str,
        bbox: tuple[float, float, float, float],
        lookback_minutes: int = 90,
    ) -> Optional[dict[str, Any]]:
        now_utc = datetime.now(timezone.utc)
        start_utc = now_utc - timedelta(minutes=lookback_minutes)
        min_lat, min_lon, max_lat, max_lon = bbox
        headers = {"Authorization": f"Bearer {token}"}
        params = {
            "datasetId": dataset_id,
            "startTime": start_utc.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "endTime": now_utc.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "boundingBox": f"{min_lon},{min_lat},{max_lon},{max_lat}",
        }
        resp = await client.get(f"{self.base_url}/search", headers=headers, params=params)
        resp.raise_for_status()
        payload = resp.json()
        records = payload.get("results") or payload.get("entries") or payload.get("data") or []
        if not records:
            return None
        # Pick newest entry
        records_sorted = sorted(
            records,
            key=lambda r: str(r.get("updated") or r.get("time_end") or r.get("timestamp") or ""),
            reverse=True,
        )
        return records_sorted[0]

    async def _download_product_bytes(
        self,
        client: httpx.AsyncClient,
        token: str,
        record: dict[str, Any],
    ) -> bytes:
        headers = {"Authorization": f"Bearer {token}"}
        download_url = record.get("download_url") or f"{self.base_url}/download"
        params = {} if record.get("download_url") else {"id": record.get("id") or record.get("file_id")}
        resp = await client.get(download_url, headers=headers, params=params)
        resp.raise_for_status()
        return resp.content

    @staticmethod
    def _find_h5_dataset(h5_obj: h5py.File, candidates: tuple[str, ...]) -> Optional[np.ndarray]:
        lower_map: dict[str, str] = {}

        def _visitor(name: str, obj: Any) -> None:
            if isinstance(obj, h5py.Dataset):
                leaf = name.rsplit("/", 1)[-1].lower()
                lower_map.setdefault(leaf, name)

        h5_obj.visititems(_visitor)
        for cand in candidates:
            path = lower_map.get(cand.lower())
            if path is not None:
                ds = h5_obj[path]
                arr = np.asarray(ds[...], dtype=np.float64)
                fill_val = ds.attrs.get("_FillValue")
                scale = float(ds.attrs.get("scale_factor", 1.0))
                offset = float(ds.attrs.get("add_offset", 0.0))
                if fill_val is not None:
                    arr = np.where(arr == float(fill_val), np.nan, arr)
                return arr * scale + offset
        return None

    def parse_insat_bytes(
        self,
        raw_bytes: bytes,
        bbox: tuple[float, float, float, float],
        observed_at: datetime,
        source_status: str,
        dataset_id: str,
    ) -> list[CloudMotionCell]:
        """
        Parse INSAT-3DR/3DS Level-2 AMV + IR1 HDF5 (or NetCDF via xarray fallback) payload
        into bounding-box filtered (lat, lon, u, v, altitude_hpa) CloudMotionCell records.
        """
        min_lat, min_lon, max_lat, max_lon = bbox
        lat_arr = lon_arr = spd_arr = dir_arr = pres_arr = ir1_arr = None

        bio = io.BytesIO(raw_bytes)
        try:
            with h5py.File(bio, "r") as h5f:
                lat_arr = self._find_h5_dataset(h5f, ("latitude", "lat", "amv_lat"))
                lon_arr = self._find_h5_dataset(h5f, ("longitude", "lon", "amv_lon"))
                spd_arr = self._find_h5_dataset(h5f, ("wind_speed", "wspd", "speed", "amv_speed"))
                dir_arr = self._find_h5_dataset(h5f, ("wind_direction", "wdir", "direction", "amv_dir"))
                pres_arr = self._find_h5_dataset(
                    h5f, ("pressure", "ctp", "cloud_top_pressure", "pressure_hpa")
                )
                ir1_arr = self._find_h5_dataset(
                    h5f, ("img_tir1", "ir1_bt", "brightness_temp_k", "tir1_temp")
                )
        except OSError:
            # NetCDF / xarray fallback if payload is NetCDF3/classic
            import xarray as xr

            bio.seek(0)
            with xr.open_dataset(bio) as ds:
                var_lookup = {k.lower(): k for k in ds.variables}

                def _xr_pick(names: tuple[str, ...]) -> Optional[np.ndarray]:
                    for n in names:
                        key = var_lookup.get(n.lower())
                        if key is not None:
                            return np.asarray(ds[key].values, dtype=np.float64)
                    return None

                lat_arr = _xr_pick(("latitude", "lat", "amv_lat"))
                lon_arr = _xr_pick(("longitude", "lon", "amv_lon"))
                spd_arr = _xr_pick(("wind_speed", "wspd", "speed", "amv_speed"))
                dir_arr = _xr_pick(("wind_direction", "wdir", "direction", "amv_dir"))
                pres_arr = _xr_pick(("pressure", "ctp", "cloud_top_pressure", "pressure_hpa"))
                ir1_arr = _xr_pick(("img_tir1", "ir1_bt", "brightness_temp_k", "tir1_temp"))

        if lat_arr is None or lon_arr is None or spd_arr is None or dir_arr is None:
            raise ValueError("INSAT payload missing required AMV coordinates/velocity datasets")

        lat_f = lat_arr.ravel()
        lon_f = lon_arr.ravel()
        spd_f = spd_arr.ravel()
        dir_f = dir_arr.ravel()
        pres_f = pres_arr.ravel() if pres_arr is not None else np.full_like(lat_f, 700.0)
        ir1_f = ir1_arr.ravel() if ir1_arr is not None else np.full_like(lat_f, 235.0)

        valid = (
            np.isfinite(lat_f)
            & np.isfinite(lon_f)
            & np.isfinite(spd_f)
            & np.isfinite(dir_f)
            & np.isfinite(pres_f)
            & (lat_f >= min_lat)
            & (lat_f <= max_lat)
            & (lon_f >= min_lon)
            & (lon_f <= max_lon)
            & (spd_f >= 0.0)
            & (spd_f <= 120.0)
        )

        v_lats = lat_f[valid]
        v_lons = lon_f[valid]
        v_spds = spd_f[valid]
        v_dirs = dir_f[valid]
        v_pres = pres_f[valid]
        v_ir1 = ir1_f[valid]

        cells: list[CloudMotionCell] = []
        for i in range(len(v_lats)):
            c_lat = float(v_lats[i])
            c_lon = float(v_lons[i])
            c_spd = float(v_spds[i])
            c_dir = float(v_dirs[i]) % 360.0
            c_pres = float(v_pres[i])
            c_ir1 = float(v_ir1[i])
            u_ms, v_ms = met_to_uv(c_spd, c_dir)
            cells.append(
                CloudMotionCell(
                    cell_id=f"INSAT-CELL-{i + 1:03d}",
                    lat=round(c_lat, 5),
                    lon=round(c_lon, 5),
                    u_ms=round(u_ms, 4),
                    v_ms=round(v_ms, 4),
                    speed_ms=round(c_spd, 3),
                    direction_deg=round(c_dir, 1),
                    altitude_hpa=round(c_pres, 1),
                    ir1_bt_k=round(c_ir1, 1),
                    dataset=dataset_id,
                )
            )
        return cells

    def _build_simulated_hdf5(self, center_lat: float, center_lon: float) -> bytes:
        """
        Generate an authentic in-memory INSAT-3DS L2B AMV + IR1 HDF5 file representing
        convective cloud cells upwind of (center_lat, center_lon) over India.
        """
        # Place 8 realistic convective & stratiform cloud cells upwind (ENE / SW monsoon bands)
        # Coastal vs inland placement remains physically consistent across Indian cities.
        offsets = [
            # (d_lat, d_lon, speed_ms, dir_deg, pressure_hpa, ir1_bt_k)
            (0.08, 0.14, 10.6, 58.0, 840.0, 224.0),   # Incoming low-level convective core (~16km ENE)
            (0.16, 0.28, 11.4, 62.0, 810.0, 218.5),   # Strong monsoon squall band (~32km ENE)
            (0.24, 0.42, 13.8, 66.0, 520.0, 212.0),   # Mid-level anvil cell (~48km ENE)
            (-0.06, 0.18, 9.8, 72.0, 865.0, 231.0),   # Southern feeder cumulus
            (0.12, -0.09, 12.2, 245.0, 560.0, 226.0), # Westerly mid-tropospheric shear cell
            (0.32, 0.55, 14.5, 64.0, 480.0, 209.5),   # Deep convective tower (~65km upwind)
            (-0.14, 0.34, 10.1, 68.0, 780.0, 228.0),  # Flanking rainband
            (0.03, 0.05, 8.9, 54.0, 880.0, 229.0),    # Near-overhead coastal cell
        ]

        lats = np.array([center_lat + o[0] for o in offsets], dtype=np.float64)
        lons = np.array([center_lon + o[1] for o in offsets], dtype=np.float64)
        speeds = np.array([o[2] for o in offsets], dtype=np.float64)
        dirs = np.array([o[3] for o in offsets], dtype=np.float64)
        pressures = np.array([o[4] for o in offsets], dtype=np.float64)
        ir1_bt = np.array([o[5] for o in offsets], dtype=np.float64)

        bio = io.BytesIO()
        with h5py.File(bio, "w") as h5f:
            h5f.attrs["Satellite"] = "INSAT-3DS"
            h5f.attrs["Product"] = "3SIMG_L2B_AMV_SIMULATED"
            grp = h5f.create_group("AMV_L2B")
            grp.create_dataset("Latitude", data=lats)
            grp.create_dataset("Longitude", data=lons)
            grp.create_dataset("Wind_Speed", data=speeds)
            grp.create_dataset("Wind_Direction", data=dirs)
            grp.create_dataset("Pressure", data=pressures)
            grp.create_dataset("IMG_TIR1", data=ir1_bt)
        return bio.getvalue()

    async def fetch_cloud_motion(
        self,
        lat: Optional[float] = None,
        lon: Optional[float] = None,
        bbox_margin_deg: float = 2.5,
        client: Optional[httpx.AsyncClient] = None,
    ) -> MosdacCloudPayload:
        target_lat = DEFAULT_LAT if lat is None else float(lat)
        target_lon = DEFAULT_LON if lon is None else float(lon)
        bbox = (
            round(target_lat - bbox_margin_deg, 4),
            round(target_lon - bbox_margin_deg, 4),
            round(target_lat + bbox_margin_deg, 4),
            round(target_lon + bbox_margin_deg, 4),
        )
        now_utc = datetime.now(timezone.utc)

        if self.has_credentials:
            try:
                async def _run_live(c: httpx.AsyncClient) -> MosdacCloudPayload:
                    token = await self._authenticate(c)
                    for dataset_id in INSAT_AMV_DATASETS:
                        rec = await self._search_latest_product(c, token, dataset_id, bbox)
                        if not rec:
                            continue
                        raw_bytes = await self._download_product_bytes(c, token, rec)
                        ts_raw = str(rec.get("updated") or rec.get("time_end") or now_utc.isoformat())
                        obs_dt = datetime.fromisoformat(ts_raw.replace("Z", "+00:00"))
                        if obs_dt.tzinfo is None:
                            obs_dt = obs_dt.replace(tzinfo=timezone.utc)
                        cells = self.parse_insat_bytes(
                            raw_bytes,
                            bbox=bbox,
                            observed_at=obs_dt,
                            source_status="live",
                            dataset_id=dataset_id,
                        )
                        if cells:
                            age_min = max(0.0, (now_utc - obs_dt).total_seconds() / 60.0)
                            return MosdacCloudPayload(
                                lat=target_lat,
                                lon=target_lon,
                                bbox=bbox,
                                observed_at=obs_dt,
                                age_minutes=round(age_min, 1),
                                source_status="live",
                                dataset_id=dataset_id,
                                cells=cells,
                            )
                    raise LookupError("No recent INSAT-3DR/3DS AMV granules inside bounding box")

                if client is not None:
                    return await _run_live(client)
                async with httpx.AsyncClient(timeout=self.timeout_sec) as owned_client:
                    return await _run_live(owned_client)
            except Exception as exc:
                logger.warning(
                    "MOSDAC live ingestion unavailable (%s); activating INSAT HDF5 simulator fallback",
                    exc,
                )

        # Graceful HDF5 simulator fallback (exercises exact HDF5/xarray parser pipeline)
        sim_obs = now_utc - timedelta(minutes=12)
        sim_bytes = self._build_simulated_hdf5(target_lat, target_lon)
        sim_dataset = "3SIMG_L2B_AMV (SIMULATED_HDF5)"
        cells = self.parse_insat_bytes(
            sim_bytes,
            bbox=bbox,
            observed_at=sim_obs,
            source_status="fallback",
            dataset_id=sim_dataset,
        )
        return MosdacCloudPayload(
            lat=target_lat,
            lon=target_lon,
            bbox=bbox,
            observed_at=sim_obs,
            age_minutes=12.0,
            source_status="fallback",
            dataset_id=sim_dataset,
            cells=cells,
        )
