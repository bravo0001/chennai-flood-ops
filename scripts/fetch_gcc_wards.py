"""Fetch, normalize, and simplify the official Greater Chennai Corporation 200 Wards GeoJSON."""
from __future__ import annotations

from collections import defaultdict
import json
import os
import urllib.request

from shapely.geometry import mapping, shape
from shapely.ops import unary_union

SOURCE_URL = "https://raw.githubusercontent.com/datameet/Municipal_Spatial_Data/master/Chennai/Wards.geojson"
OUT_PATH = os.path.join("data", "chennai_wards.geojson")

ROMAN_ZONES: dict[str, int] = {
    "I": 1, "II": 2, "III": 3, "IV": 4, "V": 5,
    "VI": 6, "VII": 7, "VIII": 8, "IX": 9, "X": 10,
    "XI": 11, "XII": 12, "XIII": 13, "XIV": 14, "XV": 15,
}


def _parse_zone_id(raw_zone: object) -> int:
    s = str(raw_zone or "").strip().upper()
    if s in ROMAN_ZONES:
        return ROMAN_ZONES[s]
    try:
        return max(1, min(15, int(s)))
    except ValueError:
        return 0


def _round_coords(obj: object) -> object:
    if isinstance(obj, list):
        return [_round_coords(x) for x in obj]
    if isinstance(obj, tuple):
        return [_round_coords(x) for x in obj]
    if isinstance(obj, float):
        return round(obj, 5)
    return obj


def build_chennai_wards_geojson(
    source_url: str = SOURCE_URL,
    out_path: str = OUT_PATH,
    tolerance: float = 0.0005,
) -> str:
    print(f"Downloading GCC Wards from {source_url} ...")
    raw = urllib.request.urlopen(source_url, timeout=20).read().decode("utf-8")
    src = json.loads(raw)

    grouped_geoms: dict[int, list] = defaultdict(list)
    ward_meta: dict[int, tuple[int, str]] = {}

    for feat in src.get("features", []):
        props = feat.get("properties") or {}
        geom_raw = feat.get("geometry")
        if not geom_raw:
            continue
        raw_ward = props.get("Ward_No") or props.get("ward_id") or props.get("WARD_NO")
        try:
            ward_id = int(str(raw_ward).strip())
        except (TypeError, ValueError):
            continue
        if ward_id < 1 or ward_id > 200:
            continue

        zone_id = _parse_zone_id(props.get("Zone_No") or props.get("zone_id"))
        zone_name = str(props.get("Zone_Name") or props.get("zone_name") or f"Zone {zone_id}").strip().title()
        grouped_geoms[ward_id].append(shape(geom_raw))
        ward_meta[ward_id] = (zone_id, zone_name)

    out_features = []
    for ward_id in sorted(grouped_geoms.keys()):
        merged = unary_union(grouped_geoms[ward_id])
        simplified = merged.simplify(tolerance=tolerance, preserve_topology=True)
        geom_dict = mapping(simplified)
        geom_dict["coordinates"] = _round_coords(geom_dict["coordinates"])

        zone_id, zone_name = ward_meta[ward_id]
        out_features.append(
            {
                "type": "Feature",
                "properties": {
                    "ward_id": ward_id,
                    "ward_name": f"Ward {ward_id} — {zone_name}",
                    "zone_id": zone_id,
                    "zone_name": zone_name,
                },
                "geometry": geom_dict,
            }
        )

    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    tmp = out_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"type": "FeatureCollection", "features": out_features}, f, separators=(",", ":"))
    os.replace(tmp, out_path)
    kb = os.path.getsize(out_path) / 1024.0
    print(f"Wrote {len(out_features)} wards to {out_path} ({kb:.1f} KB)")
    return out_path


if __name__ == "__main__":
    build_chennai_wards_geojson()
