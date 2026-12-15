from __future__ import annotations

from datetime import datetime
import json
import os
import threading
from typing import Any, Optional

ADMIN_GIS_FILE = "admin_gis_data.json"

RISK_COLORS = {
    "normal": "#22c55e",
    "watch": "#f59e0b",
    "critical": "#ef4444",
    "info": "#38bdf8",
}

MARKING_CATEGORIES = {
    "waterlogging": {"label": "Waterlogging Hotspot", "color": "#ef4444", "emoji": "🌊"},
    "pump": {"label": "Dewatering Pump", "color": "#0ea5e9", "emoji": "🚰"},
    "barricade": {"label": "Road Barricade", "color": "#f59e0b", "emoji": "🚧"},
    "shelter": {"label": "Relief Camp / Shelter", "color": "#22c55e", "emoji": "⛺"},
    "sensor": {"label": "Water Level Gauge", "color": "#a855f7", "emoji": "📡"},
    "pin": {"label": "Custom Location Pin", "color": "#ec4899", "emoji": "📍"},
}


class AdminGisStore:
    """Persists interactive admin-drawn ward boundaries and custom map markings."""

    def __init__(self, path: str = ADMIN_GIS_FILE) -> None:
        self.path = path
        self._lock = threading.Lock()
        self.wards: dict[str, dict[str, Any]] = {}
        self.markings: dict[str, dict[str, Any]] = {}
        self._next_ward_seq = 1
        self._next_marking_seq = 1
        self._load()

    def _load(self) -> None:
        if not os.path.exists(self.path):
            return
        try:
            with open(self.path, "r", encoding="utf-8") as f:
                data = json.load(f)
            self.wards = {w["id"]: w for w in data.get("wards", []) if "id" in w}
            self.markings = {m["id"]: m for m in data.get("markings", []) if "id" in m}
            self._next_ward_seq = int(data.get("next_ward_seq", len(self.wards) + 1))
            self._next_marking_seq = int(data.get("next_marking_seq", len(self.markings) + 1))
        except Exception:
            self.wards = {}
            self.markings = {}

    def _save(self) -> None:
        payload = {
            "next_ward_seq": self._next_ward_seq,
            "next_marking_seq": self._next_marking_seq,
            "wards": list(self.wards.values()),
            "markings": list(self.markings.values()),
        }
        tmp_path = self.path + ".tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2)
        os.replace(tmp_path, self.path)

    @staticmethod
    def _now_str() -> str:
        return datetime.now().strftime("%d %b %Y, %I:%M %p")

    # --- Ward Boundary CRUD ---
    def list_wards(self) -> list[dict[str, Any]]:
        return list(self.wards.values())

    def sync_all_ward_road_stats(self, road_index: Any) -> None:
        if not self.wards or road_index is None:
            return
        with self._lock:
            changed = False
            for ward in self.wards.values():
                stats = road_index.roads_in_polygon(ward.get("coordinates", []))
                ward["road_count"] = stats["road_count"]
                ward["sample_streets"] = stats["sample_streets"]
                ward["avg_elevation_msl"] = stats["avg_elevation_msl"]
                changed = True
            if changed:
                self._save()

    def create_ward(
        self,
        name: str,
        coordinates: list[list[float]],
        ward_no: str = "",
        zone: str = "Greater Chennai Corporation",
        risk_level: str = "watch",
        color: Optional[str] = None,
        notes: str = "",
        road_stats: Optional[dict[str, Any]] = None,
    ) -> dict[str, Any]:
        if len(coordinates) < 3:
            raise ValueError("Ward boundary polygon requires at least 3 points")
        norm_coords = [[round(float(pt[0]), 6), round(float(pt[1]), 6)] for pt in coordinates]
        risk = risk_level if risk_level in RISK_COLORS else "watch"
        fill_color = color or RISK_COLORS.get(risk, "#38bdf8")
        stats = road_stats or {}

        with self._lock:
            ward_id = f"WARD-{self._next_ward_seq:03d}"
            self._next_ward_seq += 1
            ward = {
                "id": ward_id,
                "name": name.strip() or f"Ward {self._next_ward_seq - 1}",
                "ward_no": ward_no.strip(),
                "zone": zone.strip() or "Greater Chennai Corporation",
                "risk_level": risk,
                "color": fill_color,
                "notes": notes.strip(),
                "coordinates": norm_coords,
                "road_count": int(stats.get("road_count", 0)),
                "sample_streets": list(stats.get("sample_streets", [])),
                "avg_elevation_msl": float(stats.get("avg_elevation_msl", 4.0)),
                "updated_at": self._now_str(),
            }
            self.wards[ward_id] = ward
            self._save()
            return ward

    def update_ward(
        self,
        ward_id: str,
        updates: dict[str, Any],
        road_stats: Optional[dict[str, Any]] = None,
    ) -> Optional[dict[str, Any]]:
        with self._lock:
            ward = self.wards.get(ward_id)
            if not ward:
                return None
            if "name" in updates and updates["name"] is not None:
                ward["name"] = str(updates["name"]).strip() or ward["name"]
            if "ward_no" in updates and updates["ward_no"] is not None:
                ward["ward_no"] = str(updates["ward_no"]).strip()
            if "zone" in updates and updates["zone"] is not None:
                ward["zone"] = str(updates["zone"]).strip()
            if "risk_level" in updates and updates["risk_level"] in RISK_COLORS:
                ward["risk_level"] = updates["risk_level"]
                if "color" not in updates or not updates["color"]:
                    ward["color"] = RISK_COLORS[updates["risk_level"]]
            if "color" in updates and updates["color"]:
                ward["color"] = str(updates["color"])
            if "notes" in updates and updates["notes"] is not None:
                ward["notes"] = str(updates["notes"]).strip()
            if "coordinates" in updates and updates["coordinates"]:
                coords = updates["coordinates"]
                if len(coords) < 3:
                    raise ValueError("Ward boundary requires at least 3 points")
                ward["coordinates"] = [[round(float(p[0]), 6), round(float(p[1]), 6)] for p in coords]
            if road_stats is not None:
                ward["road_count"] = int(road_stats.get("road_count", 0))
                ward["sample_streets"] = list(road_stats.get("sample_streets", []))
                ward["avg_elevation_msl"] = float(road_stats.get("avg_elevation_msl", 4.0))
            ward["updated_at"] = self._now_str()
            self._save()
            return ward

    def delete_ward(self, ward_id: str) -> bool:
        with self._lock:
            if ward_id not in self.wards:
                return False
            del self.wards[ward_id]
            self._save()
            return True

    # --- Map Markings / Asset Pins CRUD ---
    def list_markings(self) -> list[dict[str, Any]]:
        return list(self.markings.values())

    def create_marking(
        self,
        title: str,
        lat: float,
        lon: float,
        category: str = "pin",
        status: str = "active",
        notes: str = "",
    ) -> dict[str, Any]:
        cat = category if category in MARKING_CATEGORIES else "pin"
        meta = MARKING_CATEGORIES[cat]
        with self._lock:
            mk_id = f"MK-{self._next_marking_seq:04d}"
            self._next_marking_seq += 1
            marking = {
                "id": mk_id,
                "title": title.strip() or meta["label"],
                "category": cat,
                "label": meta["label"],
                "emoji": meta["emoji"],
                "color": meta["color"],
                "lat": round(float(lat), 6),
                "lon": round(float(lon), 6),
                "status": "resolved" if status == "resolved" else "active",
                "notes": notes.strip(),
                "updated_at": self._now_str(),
            }
            self.markings[mk_id] = marking
            self._save()
            return marking

    def update_marking(self, mk_id: str, updates: dict[str, Any]) -> Optional[dict[str, Any]]:
        with self._lock:
            mk = self.markings.get(mk_id)
            if not mk:
                return None
            if "title" in updates and updates["title"] is not None:
                mk["title"] = str(updates["title"]).strip() or mk["title"]
            if "category" in updates and updates["category"] in MARKING_CATEGORIES:
                cat = updates["category"]
                meta = MARKING_CATEGORIES[cat]
                mk["category"] = cat
                mk["label"] = meta["label"]
                mk["emoji"] = meta["emoji"]
                mk["color"] = meta["color"]
            if "lat" in updates and updates["lat"] is not None:
                mk["lat"] = round(float(updates["lat"]), 6)
            if "lon" in updates and updates["lon"] is not None:
                mk["lon"] = round(float(updates["lon"]), 6)
            if "status" in updates and updates["status"] in ("active", "resolved"):
                mk["status"] = updates["status"]
            if "notes" in updates and updates["notes"] is not None:
                mk["notes"] = str(updates["notes"]).strip()
            mk["updated_at"] = self._now_str()
            self._save()
            return mk

    def delete_marking(self, mk_id: str) -> bool:
        with self._lock:
            if mk_id not in self.markings:
                return False
            del self.markings[mk_id]
            self._save()
            return True

    # --- GeoJSON Export / Import ---
    def export_geojson(self, custom_manholes: list[dict[str, Any]]) -> dict[str, Any]:
        features: list[dict[str, Any]] = []
        for w in self.wards.values():
            ring = [[pt[1], pt[0]] for pt in w["coordinates"]]
            if ring and ring[0] != ring[-1]:
                ring.append(ring[0])
            features.append({
                "type": "Feature",
                "geometry": {"type": "Polygon", "coordinates": [ring]},
                "properties": {
                    "entity_type": "ward_boundary",
                    "id": w["id"],
                    "name": w["name"],
                    "ward_no": w["ward_no"],
                    "zone": w["zone"],
                    "risk_level": w["risk_level"],
                    "color": w["color"],
                    "notes": w["notes"],
                },
            })
        for mk in self.markings.values():
            features.append({
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [mk["lon"], mk["lat"]]},
                "properties": {
                    "entity_type": "map_marking",
                    "id": mk["id"],
                    "title": mk["title"],
                    "category": mk["category"],
                    "status": mk["status"],
                    "notes": mk["notes"],
                },
            })
        for mh in custom_manholes:
            features.append({
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [mh["lon"], mh["lat"]]},
                "properties": {
                    "entity_type": "custom_manhole",
                    "id": mh["id"],
                    "street": mh.get("street", ""),
                    "elevation_msl": mh.get("elevation_msl", 4.0),
                    "status": mh.get("status", "CLEAN"),
                },
            })
        return {"type": "FeatureCollection", "features": features}

    def import_geojson(self, feature_collection: dict[str, Any]) -> dict[str, int]:
        added_wards = 0
        added_markings = 0
        for feat in feature_collection.get("features", []):
            geom = feat.get("geometry") or {}
            props = feat.get("properties") or {}
            gtype = geom.get("type")
            etype = props.get("entity_type")
            if gtype == "Polygon" and (etype == "ward_boundary" or "ward_no" in props or "risk_level" in props):
                rings = geom.get("coordinates") or []
                if rings and len(rings[0]) >= 3:
                    ring = rings[0]
                    if len(ring) > 3 and ring[0] == ring[-1]:
                        ring = ring[:-1]
                    lat_lon = [[float(c[1]), float(c[0])] for c in ring]
                    self.create_ward(
                        name=props.get("name", "Imported Ward"),
                        coordinates=lat_lon,
                        ward_no=str(props.get("ward_no", "")),
                        zone=str(props.get("zone", "Greater Chennai Corporation")),
                        risk_level=str(props.get("risk_level", "watch")),
                        color=props.get("color"),
                        notes=str(props.get("notes", "")),
                    )
                    added_wards += 1
            elif gtype == "Point" and etype != "custom_manhole":
                coords = geom.get("coordinates") or []
                if len(coords) >= 2:
                    self.create_marking(
                        title=str(props.get("title") or props.get("name") or "Imported Pin"),
                        lat=float(coords[1]),
                        lon=float(coords[0]),
                        category=str(props.get("category", "pin")),
                        status=str(props.get("status", "active")),
                        notes=str(props.get("notes", "")),
                    )
                    added_markings += 1
        return {"imported_wards": added_wards, "imported_markings": added_markings}
