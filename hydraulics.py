from array import array
import math
import numpy as np
from scipy.spatial import cKDTree

METERS_PER_DEG_LAT = 111320.0
REF_LAT = 13.0433
REF_LON = 80.2046
METERS_PER_DEG_LON = METERS_PER_DEG_LAT * math.cos(math.radians(REF_LAT))


def calculate_road_depth(feature, rain_intensity, duration_min, drain_factor):
    """
    Physical Rate-Balance Hydrology Model for Chennai:
    Compares the Rate of Rainfall (Inflow in L/sec) against
    the Rate of Storm Inlet Intake (Outflow in L/sec).
    """
    p = feature.get("properties", {})
    elev = max(1.0, float(p.get("elevation_msl", 4.0)))
    runoff_coeff = float(p.get("runoff_coeff", 0.75))

    road_area = 1200.0  # sqm
    rain_rate_lps = (rain_intensity / 3600.0) * road_area
    runoff_rate_lps = rain_rate_lps * runoff_coeff

    dia = int(p.get("pipe_dia_mm", 350))
    if dia >= 1200:
        base_intake_lps = 32.0
    elif dia >= 900:
        base_intake_lps = 20.0
    elif dia >= 600:
        base_intake_lps = 12.0
    else:
        base_intake_lps = 6.0

    gravity_mult = 0.40 if elev < 3.5 else (0.75 if elev < 6.5 else 1.15)
    actual_drain_rate_lps = base_intake_lps * drain_factor * gravity_mult

    net_inflow_lps = max(0.0, runoff_rate_lps - actual_drain_rate_lps)
    storm_seconds = duration_min * 60.0
    accumulated_excess = net_inflow_lps * storm_seconds

    pooling_mult = 1.0 + (1.8 / (elev ** 0.65))
    final_excess_liters = accumulated_excess * pooling_mult

    return round((final_excess_liters / road_area) * 0.1, 1)


class HydraulicsIndex:
    """Compact typed-array index of per-road hydraulic parameters + manhole choke coupling."""

    def __init__(self, roads_data):
        features = roads_data.get("features", [])
        n = len(features)
        runoff_coeffs = array("f", [0.0]) * n
        drain_bases = array("f", [0.0]) * n
        pooling_mults = array("f", [0.0]) * n
        xy = np.zeros((n, 2), dtype=np.float64)

        for i, feat in enumerate(features):
            p = feat.get("properties", {})
            elev = max(1.0, float(p.get("elevation_msl", 4.0)))
            runoff_coeffs[i] = float(p.get("runoff_coeff", 0.75))

            dia = int(p.get("pipe_dia_mm", 350))
            if dia >= 1200:
                base_intake = 32.0
            elif dia >= 900:
                base_intake = 20.0
            elif dia >= 600:
                base_intake = 12.0
            else:
                base_intake = 6.0

            gravity_mult = 0.40 if elev < 3.5 else (0.75 if elev < 6.5 else 1.15)
            drain_bases[i] = base_intake * gravity_mult
            pooling_mults[i] = 1.0 + (1.8 / (elev ** 0.65))

            coords = (feat.get("geometry") or {}).get("coordinates") or []
            if coords:
                mid = coords[len(coords) // 2]
                xy[i, 0] = (float(mid[0]) - REF_LON) * METERS_PER_DEG_LON
                xy[i, 1] = (float(mid[1]) - REF_LAT) * METERS_PER_DEG_LAT

        self.count = n
        self.runoff_coeffs = runoff_coeffs
        self.drain_bases = drain_bases
        self.pooling_mults = pooling_mults
        self._np_runoff = np.frombuffer(runoff_coeffs, dtype=np.float32)
        self._np_drain_bases = np.frombuffer(drain_bases, dtype=np.float32)
        self._np_pooling_mults = np.frombuffer(pooling_mults, dtype=np.float32)
        self._road_tree = cKDTree(xy) if n > 0 else None
        self.choked_roads: set[int] = set()
        self._choked_mask = np.zeros(n, dtype=bool)

    def find_roads_near(self, lat: float, lon: float, radius_m: float = 220.0) -> list[int]:
        if self._road_tree is None:
            return []
        qx = (float(lon) - REF_LON) * METERS_PER_DEG_LON
        qy = (float(lat) - REF_LAT) * METERS_PER_DEG_LAT
        return [int(idx) for idx in self._road_tree.query_ball_point([qx, qy], radius_m)]

    def nearest_road(self, lat: float, lon: float) -> int:
        if self._road_tree is None:
            return -1
        qx = (float(lon) - REF_LON) * METERS_PER_DEG_LON
        qy = (float(lat) - REF_LAT) * METERS_PER_DEG_LAT
        _, idx = self._road_tree.query([qx, qy], k=1)
        return int(idx)

    def update_choked_roads(self, blocked_coords: list[tuple[float, float]], radius_m: float = 220.0) -> int:
        if self._road_tree is None or not blocked_coords:
            self.choked_roads = set()
            self._choked_mask.fill(False)
            return 0
        q_pts = np.asarray(
            [
                [(float(lon) - REF_LON) * METERS_PER_DEG_LON, (float(lat) - REF_LAT) * METERS_PER_DEG_LAT]
                for lat, lon in blocked_coords
            ],
            dtype=np.float64,
        )
        hits = self._road_tree.query_ball_point(q_pts, radius_m)
        choked: set[int] = set()
        self._choked_mask.fill(False)
        for sub in hits:
            for idx in sub:
                choked.add(int(idx))
                self._choked_mask[int(idx)] = True
        self.choked_roads = choked
        return len(choked)

    def compute_depths(self, rain_intensity, duration_min, drain_factor):
        if rain_intensity <= 0.0 or duration_min <= 0.0 or self.count == 0:
            return array("f", [0.0]) * self.count

        rain_rate_lps = np.float32((rain_intensity / 3600.0) * 1200.0)
        scale = np.float32((duration_min * 60.0) / 12000.0)

        net = rain_rate_lps * self._np_runoff - self._np_drain_bases * np.float32(drain_factor)
        depths_np = np.maximum(np.float32(0.0), net) * scale * self._np_pooling_mults

        if self.choked_roads:
            mask = self._choked_mask
            choked_drain = np.float32(min(drain_factor, 0.08))
            c_net = rain_rate_lps * self._np_runoff[mask] - self._np_drain_bases[mask] * choked_drain
            c_base = np.maximum(np.float32(0.0), c_net) * scale * self._np_pooling_mults[mask] * np.float32(1.45)
            depths_np[mask] = c_base + np.float32(4.5)

        np.round(depths_np, 1, out=depths_np)
        out = array("f")
        out.frombytes(depths_np.tobytes())
        return out