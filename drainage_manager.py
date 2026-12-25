from array import array
import base64
from collections import defaultdict
import json
import math
import os
import re
import time
from datetime import datetime

from services.photo_privacy import scrub_photo_privacy

INCIDENTS_FILE = "manhole_incidents.json"
OVERRIDES_FILE = "manhole_overrides.json"
PROOFS_DIR = os.path.join("static", "uploads", "proofs")
GRID_CELL_DEG = 0.004  # ~440m spatial index cell
MH_ID_PREFIX = "GCC-MH-"
MH_CUSTOM_PREFIX = "GCC-MH-USR-"
MH_ID_OFFSET = 1001


class ManholeManager:
    def __init__(self, roads_geojson_path="chennai_roads_elevated.geojson", roads_data=None, base_snapshot=None):
        # Compact typed arrays instead of 223k Python tuples & string IDs (~9 MB vs ~64 MB)
        self._lons = array("d")
        self._lats = array("d")
        self._elevs = array("f")
        self._street_ids = array("I")
        self._street_pool = []
        self._count = 0

        self._grid = {}
        # Precomputed per-cell aggregates: (r, c) -> (count, sum_lat, sum_lon)
        self._cell_stats = {}
        self.incidents = {}
        self._blocked_ids = set()

        # Admin overrides: custom added manholes & soft-removed municipal manholes
        self.custom_manholes = {}
        self.removed_manholes = set()
        self._next_custom_seq = 1001

        self.load_incidents()
        self.load_overrides()
        if base_snapshot is not None:
            self._lons = base_snapshot["lons"]
            self._lats = base_snapshot["lats"]
            self._elevs = base_snapshot["elevs"]
            self._street_ids = base_snapshot["street_ids"]
            self._street_pool = base_snapshot["street_pool"]
            self._count = base_snapshot["count"]
            self._grid = base_snapshot["grid"]
            self._cell_stats = base_snapshot["cell_stats"]
        else:
            self.generate_municipal_manholes(roads_geojson_path, roads_data=roads_data)

    def export_base_snapshot(self):
        return {
            "lons": self._lons,
            "lats": self._lats,
            "elevs": self._elevs,
            "street_ids": self._street_ids,
            "street_pool": self._street_pool,
            "count": self._count,
            "grid": self._grid,
            "cell_stats": self._cell_stats,
        }

    @staticmethod
    def _id_for_idx(rec_idx):
        return f"{MH_ID_PREFIX}{MH_ID_OFFSET + rec_idx}"

    def _idx_from_id(self, mh_id):
        if not isinstance(mh_id, str) or not mh_id.startswith(MH_ID_PREFIX):
            return None
        try:
            idx = int(mh_id[len(MH_ID_PREFIX):]) - MH_ID_OFFSET
        except ValueError:
            return None
        if 0 <= idx < self._count:
            return idx
        return None

    def load_incidents(self):
        if os.path.exists(INCIDENTS_FILE) and os.path.getsize(INCIDENTS_FILE) > 0:
            try:
                with open(INCIDENTS_FILE, "r", encoding="utf-8") as f:
                    self.incidents = json.load(f)
            except Exception:
                self.incidents = {}
        else:
            self.incidents = {}
        self._blocked_ids = {
            mh_id
            for mh_id, inc in self.incidents.items()
            if inc.get("status") == "BLOCKED"
        }

    def save_incidents(self):
        with open(INCIDENTS_FILE, "w", encoding="utf-8") as f:
            json.dump(self.incidents, f, indent=2)

    def load_overrides(self):
        if os.path.exists(OVERRIDES_FILE):
            try:
                with open(OVERRIDES_FILE, "r", encoding="utf-8") as f:
                    data = json.load(f)
                self.custom_manholes = {
                    item["id"]: item for item in data.get("custom_manholes", []) if "id" in item
                }
                self.removed_manholes = set(data.get("removed_manholes", []))
                self._next_custom_seq = int(data.get("next_seq", 1001))
                return
            except Exception:
                pass
        self.custom_manholes = {}
        self.removed_manholes = set()
        self._next_custom_seq = 1001

    def save_overrides(self):
        payload = {
            "next_seq": self._next_custom_seq,
            "removed_manholes": sorted(self.removed_manholes),
            "custom_manholes": list(self.custom_manholes.values()),
        }
        with open(OVERRIDES_FILE, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2)

    def generate_municipal_manholes(self, roads_path, roads_data=None):
        """
        CPHEEO / Indian Municipal Standards:
        Stormwater inlets & maintenance manholes spaced every 40-50m
        along urban corridors and junctions.
        """
        if roads_data is None:
            if not os.path.exists(roads_path):
                return
            with open(roads_path, "r", encoding="utf-8") as f:
                roads_data = json.load(f)

        lons = self._lons
        lats = self._lats
        elevs = self._elevs
        street_ids = self._street_ids
        street_pool = self._street_pool
        street_map = {}

        tmp_grid = defaultdict(list)
        cell_stats = self._cell_stats

        for feat in roads_data.get("features", []):
            coords = feat.get("geometry", {}).get("coordinates", [])
            if len(coords) < 2:
                continue
            props = feat.get("properties", {})
            street_name = props.get("name", "Urban Corridor")
            s_idx = street_map.get(street_name)
            if s_idx is None:
                s_idx = len(street_pool)
                street_map[street_name] = s_idx
                street_pool.append(street_name)

            elev = float(props.get("elevation_msl", 4.0))

            for idx in (0, len(coords) // 2, len(coords) - 1):
                pt = coords[idx]
                if isinstance(pt[0], (int, float)) and isinstance(pt[1], (int, float)):
                    lon = round(pt[0], 6)
                    lat = round(pt[1], 6)

                    rec_idx = len(lons)
                    lons.append(lon)
                    lats.append(lat)
                    elevs.append(elev)
                    street_ids.append(s_idx)

                    cell = (
                        math.floor(lat / GRID_CELL_DEG),
                        math.floor(lon / GRID_CELL_DEG),
                    )
                    tmp_grid[cell].append(rec_idx)
                    stats = cell_stats.get(cell)
                    if stats is None:
                        cell_stats[cell] = [1, lat, lon]
                    else:
                        stats[0] += 1
                        stats[1] += lat
                        stats[2] += lon

        self._count = len(lons)
        self._grid = {cell: array("I", idxs) for cell, idxs in tmp_grid.items()}
        self._cell_stats = {cell: (s[0], s[1], s[2]) for cell, s in cell_stats.items()}

    def _serialize_manhole(self, rec_idx, include_image=False):
        mh_id = self._id_for_idx(rec_idx)
        lon = self._lons[rec_idx]
        lat = self._lats[rec_idx]
        street_name = self._street_pool[self._street_ids[rec_idx]]
        elev = round(self._elevs[rec_idx], 2)

        incident = self.incidents.get(mh_id)
        if incident and incident.get("status") == "BLOCKED":
            confs = int(incident.get("confirmations", 1) or 1)
            c_by = list(incident.get("confirmed_by") or [])
            if incident.get("reporter_id") and incident["reporter_id"] not in c_by:
                c_by.insert(0, incident["reporter_id"])
            confs = max(confs, len(c_by)) if c_by else confs
            comm_status = incident.get("community_status") or (
                "COMMUNITY_VERIFIED" if (incident.get("verified") or confs >= 3) else "PENDING"
            )
            payload = {
                "id": mh_id,
                "lat": lat,
                "lon": lon,
                "street": street_name,
                "elevation_msl": elev,
                "status": "BLOCKED",
                "community_status": comm_status,
                "confirmations": confs,
                "confirmed_by": c_by,
                "rejection_reason": incident.get("rejection_reason", ""),
                "last_reported": incident.get("timestamp", ""),
                "verified": bool(incident.get("verified", False) or comm_status == "COMMUNITY_VERIFIED"),
                "has_image": bool(incident.get("before_photo_url") or incident.get("image_url")),
                "report_notes": incident.get("notes", ""),
                "reporter_id": incident.get("reporter_id", ""),
                "reporter_name": incident.get("reporter_name", "Verified Citizen"),
                "reporter_distance_m": incident.get("distance_m"),
                "capture_mode": incident.get("capture_mode", "live_camera"),
            }
            if include_image:
                img = incident.get("before_photo_url") or incident.get("image_url", "")
                payload["image_url"] = img
                payload["before_photo_url"] = img
                if incident.get("after_photo_url"):
                    payload["after_photo_url"] = incident.get("after_photo_url")
            hist_stats = self._compute_history_stats(incident)
            payload.update(hist_stats)
            return payload
        out = {
            "id": mh_id,
            "lat": lat,
            "lon": lon,
            "street": street_name,
            "elevation_msl": elev,
            "status": "CLEAN",
        }
        if incident:
            out.update(self._compute_history_stats(incident))
        return out

    def _serialize_custom_manhole(self, item, include_image=False):
        mh_id = item["id"]
        incident = self.incidents.get(mh_id)
        if incident and incident.get("status") == "BLOCKED":
            confs = int(incident.get("confirmations", 1) or 1)
            c_by = list(incident.get("confirmed_by") or [])
            if incident.get("reporter_id") and incident["reporter_id"] not in c_by:
                c_by.insert(0, incident["reporter_id"])
            confs = max(confs, len(c_by)) if c_by else confs
            comm_status = incident.get("community_status") or (
                "COMMUNITY_VERIFIED" if (incident.get("verified") or confs >= 3) else "PENDING"
            )
            payload = {
                "id": mh_id,
                "lat": item["lat"],
                "lon": item["lon"],
                "street": item.get("street", "Custom Municipal Inlet"),
                "elevation_msl": item.get("elevation_msl", 4.0),
                "status": "BLOCKED",
                "community_status": comm_status,
                "confirmations": confs,
                "confirmed_by": c_by,
                "rejection_reason": incident.get("rejection_reason", ""),
                "is_custom": True,
                "last_reported": incident.get("timestamp", ""),
                "verified": bool(incident.get("verified", False) or comm_status == "COMMUNITY_VERIFIED"),
                "has_image": bool(incident.get("before_photo_url") or incident.get("image_url")),
                "report_notes": incident.get("notes", ""),
                "reporter_id": incident.get("reporter_id", ""),
                "reporter_name": incident.get("reporter_name", "Verified Citizen"),
                "reporter_distance_m": incident.get("distance_m"),
                "capture_mode": incident.get("capture_mode", "live_camera"),
            }
            if include_image:
                img = incident.get("before_photo_url") or incident.get("image_url", "")
                payload["image_url"] = img
                payload["before_photo_url"] = img
                if incident.get("after_photo_url"):
                    payload["after_photo_url"] = incident.get("after_photo_url")
            payload.update(self._compute_history_stats(incident))
            return payload
        out = {
            "id": mh_id,
            "lat": item["lat"],
            "lon": item["lon"],
            "street": item.get("street", "Custom Municipal Inlet"),
            "elevation_msl": item.get("elevation_msl", 4.0),
            "status": "CLEAN",
            "is_custom": True,
        }
        if incident:
            out.update(self._compute_history_stats(incident))
        return out

    def get_manhole_details(self, mh_id):
        if mh_id in self.removed_manholes:
            return None
        if mh_id in self.custom_manholes:
            return self._serialize_custom_manhole(self.custom_manholes[mh_id], include_image=True)
        rec_idx = self._idx_from_id(mh_id)
        if rec_idx is None:
            return None
        return self._serialize_manhole(rec_idx, include_image=True)

    def query_viewport(self, min_lat, min_lon, max_lat, max_lon, zoom=12, limit=3500):
        if min_lat > max_lat:
            min_lat, max_lat = max_lat, min_lat
        if min_lon > max_lon:
            min_lon, max_lon = max_lon, min_lon

        limit = max(100, min(int(limit), 8000))
        zoom = int(zoom)

        lats = self._lats
        lons = self._lons

        # Always collect blocked manholes in view so critical alerts remain visible at every zoom
        blocked = []
        blocked_indices = set()
        for mh_id in self._blocked_ids:
            if mh_id in self.removed_manholes:
                continue
            if mh_id in self.custom_manholes:
                cm = self.custom_manholes[mh_id]
                if min_lat <= cm["lat"] <= max_lat and min_lon <= cm["lon"] <= max_lon:
                    blocked.append(self._serialize_custom_manhole(cm))
                continue
            rec_idx = self._idx_from_id(mh_id)
            if rec_idx is None:
                continue
            blocked_indices.add(rec_idx)
            lat = lats[rec_idx]
            lon = lons[rec_idx]
            if min_lat <= lat <= max_lat and min_lon <= lon <= max_lon:
                blocked.append(self._serialize_manhole(rec_idx))

        r0 = math.floor(min_lat / GRID_CELL_DEG)
        r1 = math.floor(max_lat / GRID_CELL_DEG)
        c0 = math.floor(min_lon / GRID_CELL_DEG)
        c1 = math.floor(max_lon / GRID_CELL_DEG)

        if zoom < 14:
            if zoom <= 10:
                cluster_deg = 0.08
            elif zoom == 11:
                cluster_deg = 0.055
            elif zoom == 12:
                cluster_deg = 0.036
            else:
                cluster_deg = 0.024

            buckets = {}
            total_in_view = 0
            for (r, c), (cnt, sum_lat, sum_lon) in self._cell_stats.items():
                if r0 <= r <= r1 and c0 <= c <= c1:
                    total_in_view += cnt
                    avg_lat = sum_lat / cnt
                    avg_lon = sum_lon / cnt
                    b_key = (
                        math.floor(avg_lat / cluster_deg),
                        math.floor(avg_lon / cluster_deg),
                    )
                    bucket = buckets.get(b_key)
                    if bucket is None:
                        buckets[b_key] = [cnt, sum_lat, sum_lon]
                    else:
                        bucket[0] += cnt
                        bucket[1] += sum_lat
                        bucket[2] += sum_lon

            # Include custom clean manholes in cluster buckets
            for mh_id, cm in self.custom_manholes.items():
                if mh_id in self._blocked_ids:
                    continue
                if min_lat <= cm["lat"] <= max_lat and min_lon <= cm["lon"] <= max_lon:
                    total_in_view += 1
                    b_key = (
                        math.floor(cm["lat"] / cluster_deg),
                        math.floor(cm["lon"] / cluster_deg),
                    )
                    bucket = buckets.get(b_key)
                    if bucket is None:
                        buckets[b_key] = [1, cm["lat"], cm["lon"]]
                    else:
                        bucket[0] += 1
                        bucket[1] += cm["lat"]
                        bucket[2] += cm["lon"]

            clusters = [
                {
                    "lat": round(b[1] / b[0], 6),
                    "lon": round(b[2] / b[0], 6),
                    "count": b[0],
                }
                for b in buckets.values()
            ]
            return {
                "mode": "clusters",
                "zoom": zoom,
                "total_in_view": total_in_view,
                "clusters": clusters,
                "blocked": blocked,
            }

        # Street-level zoom (zoom >= 15): return individual manholes inside viewport
        removed = self.removed_manholes
        clean_indices = []
        grid = self._grid
        for r in range(r0, r1 + 1):
            for c in range(c0, c1 + 1):
                indices = grid.get((r, c))
                if not indices:
                    continue
                for rec_idx in indices:
                    if rec_idx in blocked_indices:
                        continue
                    if removed and self._id_for_idx(rec_idx) in removed:
                        continue
                    lat = lats[rec_idx]
                    lon = lons[rec_idx]
                    if min_lat <= lat <= max_lat and min_lon <= lon <= max_lon:
                        clean_indices.append(rec_idx)

        total_clean = len(clean_indices)
        truncated = total_clean > limit
        if truncated:
            step = math.ceil(total_clean / limit)
            clean_indices = clean_indices[::step][:limit]

        elevs = self._elevs
        street_ids = self._street_ids
        street_pool = self._street_pool

        manholes = [
            {
                "id": self._id_for_idx(i),
                "lat": lats[i],
                "lon": lons[i],
                "street": street_pool[street_ids[i]],
                "elevation_msl": round(elevs[i], 2),
                "status": "CLEAN",
            }
            for i in clean_indices
        ]

        # Always append custom manholes in viewport so newly added inlets show immediately
        for mh_id, cm in self.custom_manholes.items():
            if mh_id in self._blocked_ids:
                continue
            if min_lat <= cm["lat"] <= max_lat and min_lon <= cm["lon"] <= max_lon:
                manholes.append(self._serialize_custom_manhole(cm))
                total_clean += 1

        return {
            "mode": "points",
            "zoom": zoom,
            "total_in_view": total_clean + len(blocked),
            "truncated": truncated,
            "manholes": manholes,
            "blocked": blocked,
        }

    def get_manholes_geojson(self):
        features = []
        for i in range(self._count):
            mh_id = self._id_for_idx(i)
            incident = self.incidents.get(mh_id)
            status = incident.get("status", "CLEAN") if incident else "CLEAN"
            features.append({
                "type": "Feature",
                "geometry": {
                    "type": "Point",
                    "coordinates": [self._lons[i], self._lats[i]]
                },
                "properties": {
                    "id": mh_id,
                    "street": self._street_pool[self._street_ids[i]],
                    "elevation_msl": round(self._elevs[i], 2),
                    "type": "Stormwater Grate & Inspection Chamber",
                    "status": status,
                    "last_reported": incident.get("timestamp", "") if incident else "",
                    "image_url": incident.get("image_url", "") if incident else "",
                    "report_notes": incident.get("notes", "") if incident else ""
                }
            })
        return {
            "type": "FeatureCollection",
            "features": features
        }

    @staticmethod
    def _save_proof_image(mh_id, stage, image_b64):
        if not image_b64 or not isinstance(image_b64, str):
            return ""
        if image_b64.startswith("/uploads/proofs/"):
            return image_b64
        m = re.match(r"^data:image/[a-zA-Z0-9+.-]+;base64,(.+)$", image_b64.strip(), re.DOTALL)
        raw_b64 = m.group(1) if m else image_b64.strip()
        try:
            raw_bytes = base64.b64decode(raw_b64, validate=True)
        except Exception:
            return image_b64 if image_b64.startswith("data:image/") else ""
        raw_bytes = scrub_photo_privacy(raw_bytes)
        os.makedirs(PROOFS_DIR, exist_ok=True)
        safe_id = re.sub(r"[^A-Za-z0-9_-]", "", str(mh_id)) or "MH"
        fname = f"{safe_id}_{stage}_{int(time.time() * 1000)}.jpg"
        fpath = os.path.join(PROOFS_DIR, fname)
        with open(fpath, "wb") as f:
            f.write(raw_bytes)
        return f"/uploads/proofs/{fname}"

    def get_manhole_coords(self, mh_id):
        if mh_id in self.removed_manholes:
            return None
        if mh_id in self.custom_manholes:
            cm = self.custom_manholes[mh_id]
            return float(cm["lat"]), float(cm["lon"]), cm.get("street", "Custom Inlet")
        rec_idx = self._idx_from_id(mh_id)
        if rec_idx is None:
            return None
        return float(self._lats[rec_idx]), float(self._lons[rec_idx]), self._street_pool[self._street_ids[rec_idx]]

    @staticmethod
    def _parse_ts_epoch(ts_str):
        if not ts_str or not isinstance(ts_str, str):
            return None
        clean = ts_str.replace(" IST", "").strip()
        for fmt in ("%d %b %Y, %I:%M %p", "%d %b %Y %I:%M %p", "%Y-%m-%d %H:%M:%S"):
            try:
                return datetime.strptime(clean, fmt).timestamp()
            except ValueError:
                continue
        return None

    def _get_or_init_history(self, inc):
        if not inc:
            return []
        existing = inc.get("history")
        if isinstance(existing, list) and existing:
            return [dict(ev) for ev in existing]
        events = []
        rep_ts = inc.get("timestamp", "")
        if rep_ts or inc.get("notes"):
            events.append({
                "event_type": "REPORTED",
                "timestamp": rep_ts or datetime.now().strftime("%d %b %Y, %I:%M %p IST"),
                "epoch_s": self._parse_ts_epoch(rep_ts) or round(time.time(), 3),
                "user_id": str(inc.get("reporter_id") or inc.get("reporter_name") or "citizen"),
                "notes": str(inc.get("notes") or "Blocked drain reported"),
            })
        if inc.get("verified") or inc.get("community_status") == "COMMUNITY_VERIFIED":
            ver_ts = inc.get("verified_at") or rep_ts
            events.append({
                "event_type": "COMMUNITY_VERIFIED",
                "timestamp": ver_ts,
                "epoch_s": self._parse_ts_epoch(ver_ts) or round(time.time(), 3),
                "user_id": "community",
                "notes": f"{int(inc.get('confirmations', 1) or 1)} confirmations",
            })
        if inc.get("status") == "RESOLVED":
            res_ts = inc.get("resolved_at") or rep_ts
            events.append({
                "event_type": "RESOLVED",
                "timestamp": res_ts,
                "epoch_s": self._parse_ts_epoch(res_ts) or round(time.time(), 3),
                "user_id": "gcc_admin",
                "notes": str(inc.get("resolution_notes") or "Resolved"),
            })
        elif inc.get("status") == "REJECTED":
            rej_ts = inc.get("rejected_at") or rep_ts
            events.append({
                "event_type": "REJECTED",
                "timestamp": rej_ts,
                "epoch_s": self._parse_ts_epoch(rej_ts) or round(time.time(), 3),
                "user_id": "gcc_admin",
                "notes": str(inc.get("rejection_reason") or "Rejected"),
            })
        return events

    def _compute_history_stats(self, inc):
        history = self._get_or_init_history(inc)
        reported = [ev for ev in history if ev.get("event_type") == "REPORTED"]
        total_complaints = len(reported)
        last_reported_at = reported[-1].get("timestamp", "") if reported else (inc.get("timestamp", "") if inc else "")

        durations_hr = []
        open_rep_epoch = None
        for ev in history:
            et = ev.get("event_type")
            ep = ev.get("epoch_s")
            if ep is None:
                ep = self._parse_ts_epoch(ev.get("timestamp", ""))
            if et == "REPORTED":
                open_rep_epoch = ep
            elif et == "RESOLVED" and open_rep_epoch is not None and ep is not None:
                delta_h = max(0.0, (float(ep) - float(open_rep_epoch)) / 3600.0)
                durations_hr.append(delta_h)
                open_rep_epoch = None

        avg_res = round(sum(durations_hr) / len(durations_hr), 2) if durations_hr else None
        return {
            "total_complaints": total_complaints,
            "last_reported_at": last_reported_at,
            "avg_resolution_hours": avg_res,
        }

    def get_manhole_history(self, mh_id):
        coords_info = self.get_manhole_coords(mh_id)
        if coords_info is None:
            return None
        inc = self.incidents.get(mh_id)
        if not inc:
            return {
                "id": mh_id,
                "street": coords_info[2],
                "total_complaints": 0,
                "last_reported_at": "",
                "avg_resolution_hours": None,
                "history": [],
            }
        history = self._get_or_init_history(inc)
        stats = self._compute_history_stats(inc)
        clean_history = [
            {
                "event_type": ev.get("event_type", ""),
                "timestamp": ev.get("timestamp", ""),
                "user_id": ev.get("user_id", ""),
                "notes": ev.get("notes", ""),
            }
            for ev in history
        ]
        return {
            "id": mh_id,
            "street": inc.get("street") or coords_info[2],
            **stats,
            "history": clean_history,
        }

    def report_blockage(
        self,
        mh_id,
        notes,
        image_base64="",
        reporter_lat=None,
        reporter_lon=None,
        distance_m=None,
        capture_mode="live_camera",
        demo_override=False,
        citizen_id="",
        citizen_name="",
    ):
        existing = self.incidents.get(mh_id)
        history = self._get_or_init_history(existing)
        now_ts = datetime.now().strftime("%d %b %Y, %I:%M %p IST")
        now_short = datetime.now().strftime("%d %b %Y, %I:%M %p")
        photo_url = self._save_proof_image(mh_id, "before", image_base64)
        coords_info = self.get_manhole_coords(mh_id)
        cid = str(citizen_id or "").strip()

        history.append({
            "event_type": "REPORTED",
            "timestamp": now_ts,
            "epoch_s": round(time.time(), 3),
            "user_id": cid or str(citizen_name or "citizen"),
            "notes": str(notes or ""),
        })

        incident_data = {
            "id": mh_id,
            "lat": coords_info[0] if coords_info else None,
            "lon": coords_info[1] if coords_info else None,
            "street": coords_info[2] if coords_info else "Urban Corridor",
            "status": "BLOCKED",
            "community_status": "PENDING",
            "confirmations": 1,
            "confirmed_by": [cid] if cid else [],
            "rejection_reason": "",
            "notes": notes,
            "reporter_id": cid,
            "reporter_name": str(citizen_name or "Verified Citizen"),
            "image_url": photo_url,
            "before_photo_url": photo_url,
            "before_meta": {
                "lat": reporter_lat,
                "lon": reporter_lon,
                "distance_m": round(float(distance_m), 1) if distance_m is not None else None,
                "capture_mode": capture_mode,
                "demo_override": bool(demo_override),
                "timestamp": now_ts,
            },
            "distance_m": round(float(distance_m), 1) if distance_m is not None else None,
            "capture_mode": capture_mode,
            "verified_gps": distance_m is not None and float(distance_m) <= 50.0,
            "timestamp": now_short,
            "alert_sent_to": "Greater Chennai Corporation (GCC) Stormwater Drainage Dept (SWD)",
            "history": history,
        }
        self.incidents[mh_id] = incident_data
        self._blocked_ids.add(mh_id)
        self.save_incidents()
        stats = self._compute_history_stats(incident_data)

        return {
            "status": "success",
            "message": f"Alert pushed to GCC Control Room for {mh_id}",
            "community_status": "PENDING",
            "confirmations": 1,
            "before_photo_url": photo_url,
            "reward_unlocked": bool(photo_url) and (bool(demo_override) or (distance_m is not None and float(distance_m) <= 50.0)),
            **stats,
        }

    def resolve_blockage(
        self,
        mh_id,
        proof_image_base64="",
        reporter_lat=None,
        reporter_lon=None,
        distance_m=None,
        capture_mode="live_camera",
        demo_override=False,
        resolution_notes="",
    ):
        existing = self.incidents.get(mh_id) or {}
        history = self._get_or_init_history(existing)
        now_ts = datetime.now().strftime("%d %b %Y, %I:%M %p IST")
        after_url = self._save_proof_image(mh_id, "after", proof_image_base64)
        before_url = existing.get("before_photo_url") or existing.get("image_url", "")
        res_note = resolution_notes or "Drain desilted & flow restored"
        if existing or after_url or before_url:
            history.append({
                "event_type": "RESOLVED",
                "timestamp": now_ts,
                "epoch_s": round(time.time(), 3),
                "user_id": "gcc_admin",
                "notes": res_note,
            })
            coords_info = self.get_manhole_coords(mh_id)
            self.incidents[mh_id] = {
                **existing,
                "id": mh_id,
                "lat": existing.get("lat") or (coords_info[0] if coords_info else None),
                "lon": existing.get("lon") or (coords_info[1] if coords_info else None),
                "street": existing.get("street") or (coords_info[2] if coords_info else "Urban Corridor"),
                "status": "RESOLVED",
                "community_status": "RESOLVED",
                "before_photo_url": before_url,
                "after_photo_url": after_url,
                "resolution_notes": res_note,
                "resolved_at": now_ts,
                "after_meta": {
                    "lat": reporter_lat,
                    "lon": reporter_lon,
                    "distance_m": round(float(distance_m), 1) if distance_m is not None else None,
                    "capture_mode": capture_mode,
                    "demo_override": bool(demo_override),
                    "timestamp": now_ts,
                },
                "history": history,
            }
            self.save_incidents()
        self._blocked_ids.discard(mh_id)

        return {
            "status": "success",
            "message": f"{mh_id} marked as Restored & Cleaned by GCC",
            "before_photo_url": before_url,
            "after_photo_url": after_url,
        }

    def verify_manhole(self, mh_id):
        now_ts = datetime.now().strftime("%d %b %Y, %I:%M %p IST")
        if mh_id in self.incidents:
            inc = self.incidents[mh_id]
            history = self._get_or_init_history(inc)
            if not inc.get("verified") and inc.get("community_status") != "COMMUNITY_VERIFIED":
                history.append({
                    "event_type": "COMMUNITY_VERIFIED",
                    "timestamp": now_ts,
                    "epoch_s": round(time.time(), 3),
                    "user_id": "gcc_admin",
                    "notes": "Verified via Command Center",
                })
            inc["verified"] = True
            inc["status"] = "BLOCKED"
            inc["community_status"] = "COMMUNITY_VERIFIED"
            inc["verified_at"] = datetime.now().strftime("%d %b %Y, %I:%M %p")
            inc["history"] = history
            self._blocked_ids.add(mh_id)
            self.save_incidents()
            return {"status": "success", "message": f"Verified choke on {mh_id} & recalibrated runoff", "verified": True}
        self.report_blockage(mh_id, "Verified surcharged drain via Command Center", "")
        inc = self.incidents[mh_id]
        history = self._get_or_init_history(inc)
        history.append({
            "event_type": "COMMUNITY_VERIFIED",
            "timestamp": now_ts,
            "epoch_s": round(time.time(), 3),
            "user_id": "gcc_admin",
            "notes": "Verified via Command Center",
        })
        inc["verified"] = True
        inc["community_status"] = "COMMUNITY_VERIFIED"
        inc["history"] = history
        self.save_incidents()
        return {"status": "success", "message": f"Verified choke on {mh_id} & recalibrated runoff", "verified": True}

    def confirm_incident(self, mh_id, citizen_id, citizen_name=""):
        cid = str(citizen_id or "").strip()
        if not cid:
            return 401, {"status": "error", "code": "CITIZEN_AUTH_REQUIRED", "message": "Sign in to confirm this issue."}
        inc = self.incidents.get(mh_id)
        if not inc or inc.get("status") != "BLOCKED":
            return 404, {"status": "error", "code": "INCIDENT_NOT_FOUND", "message": f"No active alert found for {mh_id}."}

        confirmed_by = list(inc.get("confirmed_by") or [])
        rep_id = str(inc.get("reporter_id") or "").strip()
        if rep_id and rep_id not in confirmed_by:
            confirmed_by.insert(0, rep_id)

        if cid in confirmed_by:
            return 409, {
                "status": "error",
                "code": "ALREADY_CONFIRMED",
                "message": "You have already backed this report.",
                "confirmations": max(int(inc.get("confirmations", 1) or 1), len(confirmed_by)),
                "community_status": inc.get("community_status", "PENDING"),
            }

        history = self._get_or_init_history(inc)
        now_ts = datetime.now().strftime("%d %b %Y, %I:%M %p IST")
        confirmed_by.append(cid)
        new_count = max(int(inc.get("confirmations", 1) or 1) + 1, len(confirmed_by))
        inc["confirmed_by"] = confirmed_by
        inc["confirmations"] = new_count
        history.append({
            "event_type": "CONFIRMED",
            "timestamp": now_ts,
            "epoch_s": round(time.time(), 3),
            "user_id": cid,
            "notes": f"Confirmed by {citizen_name or cid}",
        })
        if new_count >= 3:
            was_verified = inc.get("community_status") == "COMMUNITY_VERIFIED"
            inc["community_status"] = "COMMUNITY_VERIFIED"
            inc["verified"] = True
            inc.setdefault("verified_at", datetime.now().strftime("%d %b %Y, %I:%M %p"))
            if not was_verified:
                history.append({
                    "event_type": "COMMUNITY_VERIFIED",
                    "timestamp": now_ts,
                    "epoch_s": round(time.time(), 3),
                    "user_id": "community",
                    "notes": f"Reached {new_count} citizen confirmations",
                })
        else:
            inc["community_status"] = inc.get("community_status") or "PENDING"
        inc["history"] = history
        self.save_incidents()

        return 200, {
            "status": "success",
            "id": mh_id,
            "confirmations": new_count,
            "confirmed_by": confirmed_by,
            "community_status": inc["community_status"],
            "verified": bool(inc.get("verified", False)),
            "message": (
                f"Community verified ({new_count} confirmations)! Surfaced to priority GCC queue."
                if new_count >= 3
                else f"Confirmed ({new_count}/3 confirmations toward Community Verified)."
            ),
        }

    def reject_blockage(self, mh_id, reason="Photo unclear"):
        inc = self.incidents.get(mh_id)
        if not inc:
            return 404, {"status": "error", "message": f"Incident {mh_id} not found"}
        history = self._get_or_init_history(inc)
        now_ts = datetime.now().strftime("%d %b %Y, %I:%M %p IST")
        clean_reason = str(reason or "Outside 50m geofence").strip()
        inc["status"] = "REJECTED"
        inc["community_status"] = "REJECTED"
        inc["verified"] = False
        inc["rejection_reason"] = clean_reason
        inc["rejected_at"] = now_ts
        history.append({
            "event_type": "REJECTED",
            "timestamp": now_ts,
            "epoch_s": round(time.time(), 3),
            "user_id": "gcc_admin",
            "notes": clean_reason,
        })
        inc["history"] = history
        self._blocked_ids.discard(mh_id)
        self.save_incidents()
        return 200, {
            "status": "success",
            "id": mh_id,
            "community_status": "REJECTED",
            "rejection_reason": inc["rejection_reason"],
            "message": f"Rejected {mh_id}: {inc['rejection_reason']}",
        }

    def delete_incident_by_citizen(self, mh_id, citizen_id):
        cid = str(citizen_id or "").strip()
        if not cid:
            return 401, {"status": "error", "message": "Citizen sign-in required"}
        inc = self.incidents.get(mh_id)
        if not inc:
            return 404, {"status": "error", "message": f"Report {mh_id} not found"}
        if str(inc.get("reporter_id") or "").strip() != cid:
            return 403, {"status": "error", "message": "Only the original reporter can delete this submission"}
        comm_status = inc.get("community_status") or ("RESOLVED" if inc.get("status") == "RESOLVED" else ("COMMUNITY_VERIFIED" if inc.get("verified") else "PENDING"))
        if comm_status in ("RESOLVED", "COMMUNITY_VERIFIED"):
            return 400, {"status": "error", "message": "Verified or resolved reports cannot be deleted"}
        del self.incidents[mh_id]
        self._blocked_ids.discard(mh_id)
        self.save_incidents()
        return 200, {"status": "success", "id": mh_id, "message": f"Deleted unverified report {mh_id}"}

    def get_citizen_activity(self, citizen_id):
        cid = str(citizen_id or "").strip()
        if not cid:
            return []
        items = []
        for mh_id, inc in self.incidents.items():
            rep_id = str(inc.get("reporter_id") or "").strip()
            c_by = list(inc.get("confirmed_by") or [])
            if rep_id != cid and cid not in c_by:
                continue
            raw_st = inc.get("status", "BLOCKED")
            confs = int(inc.get("confirmations", 1) or 1)
            comm_status = inc.get("community_status") or (
                "RESOLVED" if raw_st == "RESOLVED" else (
                    "REJECTED" if raw_st == "REJECTED" else (
                        "COMMUNITY_VERIFIED" if (inc.get("verified") or confs >= 3) else "PENDING"
                    )
                )
            )
            items.append({
                "id": mh_id,
                "lat": inc.get("lat"),
                "lon": inc.get("lon"),
                "street": inc.get("street", "Urban Corridor"),
                "notes": inc.get("notes", ""),
                "status": comm_status,
                "rejection_reason": inc.get("rejection_reason", ""),
                "confirmations": max(confs, len(c_by)) if c_by else confs,
                "is_owner": rep_id == cid,
                "can_delete": rep_id == cid and comm_status in ("PENDING", "REJECTED"),
                "timestamp": inc.get("timestamp", ""),
                "resolved_at": inc.get("resolved_at", ""),
                "before_photo_url": inc.get("before_photo_url") or inc.get("image_url", ""),
            })
        return list(reversed(items))

    def add_manhole(self, lat, lon, street="Custom Municipal Inlet", elevation_msl=4.0, status="CLEAN", notes=""):
        mh_id = f"{MH_CUSTOM_PREFIX}{self._next_custom_seq}"
        self._next_custom_seq += 1
        item = {
            "id": mh_id,
            "lat": round(float(lat), 6),
            "lon": round(float(lon), 6),
            "street": (street or "Custom Municipal Inlet").strip(),
            "elevation_msl": round(float(elevation_msl), 2),
            "created_at": datetime.now().strftime("%d %b %Y, %I:%M %p"),
        }
        self.custom_manholes[mh_id] = item
        self.save_overrides()

        if status == "BLOCKED":
            self.report_blockage(mh_id, notes or "Marked blocked by Admin", "")

        return {
            "status": "success",
            "message": f"Added manhole {mh_id}",
            "manhole": self._serialize_custom_manhole(item, include_image=True),
        }

    def update_manhole(self, mh_id, lat=None, lon=None, street=None, elevation_msl=None, status=None, notes=None):
        if mh_id in self.removed_manholes:
            return {"status": "error", "message": f"{mh_id} is removed"}

        if mh_id in self.custom_manholes:
            cm = self.custom_manholes[mh_id]
            if lat is not None:
                cm["lat"] = round(float(lat), 6)
            if lon is not None:
                cm["lon"] = round(float(lon), 6)
            if street is not None:
                cm["street"] = street.strip() or cm["street"]
            if elevation_msl is not None:
                cm["elevation_msl"] = round(float(elevation_msl), 2)
            self.save_overrides()
        elif self._idx_from_id(mh_id) is None:
            return {"status": "error", "message": f"Manhole {mh_id} not found"}

        if status == "BLOCKED":
            self.report_blockage(mh_id, notes or "Marked blocked by Admin", "")
        elif status == "CLEAN":
            self.resolve_blockage(mh_id)

        return {
            "status": "success",
            "message": f"Updated manhole {mh_id}",
            "manhole": self.get_manhole_details(mh_id),
        }

    def remove_manhole(self, mh_id):
        if mh_id in self.custom_manholes:
            del self.custom_manholes[mh_id]
            self.save_overrides()
            if mh_id in self.incidents:
                del self.incidents[mh_id]
                self.save_incidents()
            self._blocked_ids.discard(mh_id)
            return {"status": "success", "message": f"Deleted custom manhole {mh_id}"}

        if self._idx_from_id(mh_id) is not None:
            self.removed_manholes.add(mh_id)
            self.save_overrides()
            if mh_id in self.incidents:
                del self.incidents[mh_id]
                self.save_incidents()
            self._blocked_ids.discard(mh_id)
            return {"status": "success", "message": f"Removed municipal manhole {mh_id} from map"}

        return {"status": "error", "message": f"Manhole {mh_id} not found"}

    def restore_manhole(self, mh_id):
        if mh_id in self.removed_manholes:
            self.removed_manholes.discard(mh_id)
            self.save_overrides()
            return {
                "status": "success",
                "message": f"Restored manhole {mh_id}",
                "manhole": self.get_manhole_details(mh_id),
            }
        return {"status": "error", "message": f"{mh_id} is not in removed list"}

    def get_admin_summary(self):
        blocked_items = []
        for mh_id in sorted(self._blocked_ids):
            if mh_id in self.removed_manholes:
                continue
            detail = self.get_manhole_details(mh_id)
            if detail:
                detail.pop("image_url", None)
                blocked_items.append(detail)

        blocked_items.sort(
            key=lambda x: (
                1 if (x.get("community_status") == "COMMUNITY_VERIFIED" or x.get("verified")) else 0,
                int(x.get("confirmations", 1) or 1),
            ),
            reverse=True,
        )

        custom_items = [
            self._serialize_custom_manhole(cm, include_image=False)
            for cm in self.custom_manholes.values()
        ]

        removed_items = []
        for mh_id in sorted(self.removed_manholes):
            idx = self._idx_from_id(mh_id)
            if idx is not None:
                removed_items.append({
                    "id": mh_id,
                    "lat": self._lats[idx],
                    "lon": self._lons[idx],
                    "street": self._street_pool[self._street_ids[idx]],
                })

        resolved_audits = []
        for inc in self.incidents.values():
            if inc.get("status") == "RESOLVED" and (inc.get("before_photo_url") or inc.get("after_photo_url")):
                mh_id = inc.get("id")
                r_lat = inc.get("lat")
                r_lon = inc.get("lon")
                if (r_lat is None or r_lon is None) and mh_id:
                    c_info = self.get_manhole_coords(mh_id)
                    if c_info:
                        r_lat, r_lon = c_info[0], c_info[1]
                resolved_audits.append({
                    "id": mh_id,
                    "lat": r_lat,
                    "lon": r_lon,
                    "street": inc.get("street", "Urban Corridor"),
                    "notes": inc.get("notes", ""),
                    "status": "RESOLVED",
                    "community_status": "RESOLVED",
                    "confirmations": int(inc.get("confirmations", 1) or 1),
                    "resolution_notes": inc.get("resolution_notes", "Cleared"),
                    "resolved_at": inc.get("resolved_at", ""),
                    "before_photo_url": inc.get("before_photo_url", ""),
                    "after_photo_url": inc.get("after_photo_url", ""),
                    "before_meta": inc.get("before_meta", {}),
                    "after_meta": inc.get("after_meta", {}),
                })
        resolved_audits = resolved_audits[-10:]

        return {
            "total_active_manholes": self._count - len(self.removed_manholes) + len(self.custom_manholes),
            "base_manholes": self._count,
            "custom_manholes_count": len(custom_items),
            "removed_manholes_count": len(removed_items),
            "blocked_count": len(blocked_items),
            "blocked_manholes": blocked_items,
            "resolved_audits": list(reversed(resolved_audits)),
            "custom_manholes": custom_items,
            "removed_manholes": removed_items,
        }