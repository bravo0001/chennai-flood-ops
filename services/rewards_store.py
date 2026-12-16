"""Lightweight JSON-backed Verified Citizen Credits & 2 km Neighborhood Reward Store."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import math
import os
import secrets
import threading
import time
from typing import Any, Optional

IST_TZ = timezone(timedelta(hours=5, minutes=30))
REWARDS_STORE_PATH = os.path.join("data", "civic_rewards.json")
REPORT_CREDIT_REWARD = 50

# 5 realistic hyperlocal Chennai partner offers across T. Nagar & Central Chennai
SEED_PARTNERS: list[dict[str, Any]] = [
    {
        "id": "PARTNER-TNGR-CAFE",
        "code_tag": "TNGR",
        "shop_name": "T. Nagar Filter Coffee & Bakery",
        "category": "Food & Cafe",
        "offer_title": "20% Off Filter Coffee & Hot Snacks",
        "terms": "Valid on bills ₹100+ • Single-use in-store digital coupon",
        "credit_cost": 50,
        "locality": "Panagal Park, T. Nagar",
        "lat": 13.0422,
        "lon": 80.2347,
    },
    {
        "id": "PARTNER-PONDY-PHARM",
        "code_tag": "POND",
        "shop_name": "MedCare 24x7 Pharmacy",
        "category": "Pharmacy",
        "offer_title": "₹50 Off Essential Medicines & First-Aid",
        "terms": "Applicable on OTC medicines & monsoon first-aid • One per visit",
        "credit_cost": 50,
        "locality": "Pondy Bazaar, T. Nagar",
        "lat": 13.0401,
        "lon": 80.2382,
    },
    {
        "id": "PARTNER-TNGR-MART",
        "code_tag": "NALL",
        "shop_name": "Nalli Fresh Neighborhood Mart",
        "category": "Grocery",
        "offer_title": "₹120 Off Emergency Groceries & Milk",
        "terms": "Valid on minimum ₹300 basket • Usman Road store",
        "credit_cost": 100,
        "locality": "Usman Road, T. Nagar",
        "lat": 13.0383,
        "lon": 80.2315,
    },
    {
        "id": "PARTNER-MYLP-GEAR",
        "code_tag": "RAIN",
        "shop_name": "Metro Rain Gear & Hardware",
        "category": "Rain Gear",
        "offer_title": "Free Rain Poncho on ₹199+ Essentials",
        "terms": "Redeemable during monsoon alerts • Show verified citizen coupon",
        "credit_cost": 100,
        "locality": "Luz Corner, Mylapore",
        "lat": 13.0342,
        "lon": 80.2649,
    },
    {
        "id": "PARTNER-NUNG-GROC",
        "code_tag": "NUNG",
        "shop_name": "Cauvery Daily Provision Store",
        "category": "Grocery",
        "offer_title": "₹80 Off Dry Rations & Drinking Water",
        "terms": "Valid at Nungambakkam High Rd store • Non-transferable",
        "credit_cost": 75,
        "locality": "Nungambakkam High Rd",
        "lat": 13.0582,
        "lon": 80.2448,
    },
]

SEED_CITIZENS: dict[str, dict[str, Any]] = {
    "CIT-ARJUN-2026": {
        "citizen_id": "CIT-ARJUN-2026",
        "citizen_name": "Arjun K.",
        "mobile": "+91 98401 20260",
        "verified": True,
        "available_credits": 100,
        "pending_credits": 0,
    }
}


def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r_km = 6371.0
    p1 = math.radians(float(lat1))
    p2 = math.radians(float(lat2))
    dp = p2 - p1
    dl = math.radians(float(lon2) - float(lon1))
    a = math.sin(dp * 0.5) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl * 0.5) ** 2
    return 2.0 * r_km * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))


class RewardsStore:
    """Thread-safe JSON persistence for Verified Citizen Credits, Activity Ledger, and 2 km Store Vouchers."""

    def __init__(self, store_path: str = REWARDS_STORE_PATH) -> None:
        self.store_path = store_path
        self._lock = threading.Lock()
        self.partners: list[dict[str, Any]] = []
        self.citizens: dict[str, dict[str, Any]] = {}
        self.ledger: list[dict[str, Any]] = []
        self.vouchers: list[dict[str, Any]] = []
        self._load_or_seed()

    def _load_or_seed(self) -> None:
        os.makedirs(os.path.dirname(self.store_path) or ".", exist_ok=True)
        if os.path.exists(self.store_path):
            try:
                with open(self.store_path, "r", encoding="utf-8") as f:
                    raw = json.load(f)
                partners = raw.get("partners") or []
                if (
                    isinstance(raw, dict)
                    and "citizens" in raw
                    and len(partners) == len(SEED_PARTNERS)
                    and partners
                    and "credit_cost" in partners[0]
                ):
                    self.partners = list(partners)
                    self.citizens = dict(raw.get("citizens") or {})
                    self.ledger = list(raw.get("ledger") or [])
                    self.vouchers = list(raw.get("vouchers") or [])
                    if "CIT-ARJUN-2026" not in self.citizens:
                        self.citizens["CIT-ARJUN-2026"] = dict(SEED_CITIZENS["CIT-ARJUN-2026"])
                        self._save_locked()
                    return
            except Exception:
                pass

        self.partners = [dict(p) for p in SEED_PARTNERS]
        self.citizens = {k: dict(v) for k, v in SEED_CITIZENS.items()}
        self.ledger = []
        self.vouchers = []
        self._save_locked()

    def _save_locked(self) -> None:
        os.makedirs(os.path.dirname(self.store_path) or ".", exist_ok=True)
        tmp_path = f"{self.store_path}.tmp"
        payload = {
            "partners": self.partners,
            "citizens": self.citizens,
            "ledger": self.ledger,
            "vouchers": self.vouchers,
        }
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2)
        os.replace(tmp_path, self.store_path)

    @staticmethod
    def _now_ist() -> datetime:
        return datetime.now(IST_TZ)

    def _ensure_citizen_locked(
        self, citizen_id: str, citizen_name: str = "", mobile: str = ""
    ) -> dict[str, Any]:
        cid = str(citizen_id or "").strip()
        rec = self.citizens.get(cid)
        if rec is None:
            rec = {
                "citizen_id": cid,
                "citizen_name": (citizen_name or "Verified Citizen").strip(),
                "mobile": (mobile or "").strip(),
                "verified": True,
                "available_credits": 0,
                "pending_credits": 0,
            }
            self.citizens[cid] = rec
        elif citizen_name and not rec.get("citizen_name"):
            rec["citizen_name"] = citizen_name.strip()
        return rec

    def register_citizen_session(
        self, citizen_id: Optional[str], citizen_name: str, mobile: str = ""
    ) -> dict[str, Any]:
        clean_name = str(citizen_name or "").strip() or "Verified Citizen"
        clean_mobile = str(mobile or "").strip()
        cid = str(citizen_id or "").strip()
        if not cid:
            digits = "".join(ch for ch in clean_mobile if ch.isdigit())[-4:] or "2026"
            slug = "".join(ch for ch in clean_name.upper() if ch.isalnum())[:5] or "CIT"
            cid = f"CIT-{slug}-{digits}"

        with self._lock:
            rec = self._ensure_citizen_locked(cid, clean_name, clean_mobile)
            rec["citizen_name"] = clean_name
            if clean_mobile:
                rec["mobile"] = clean_mobile
            rec["verified"] = True
            self._save_locked()
            return dict(rec)

    def _generate_unique_code_locked(self, tag: str = "TNGR") -> str:
        existing = {v.get("voucher_code") for v in self.vouchers if v.get("voucher_code")}
        clean_tag = "".join(c for c in (tag or "CHN").upper() if c.isalnum())[:4] or "CHN"
        first_code = f"FF-{clean_tag}-2026"
        if first_code not in existing:
            return first_code
        alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
        for _ in range(50):
            token = "".join(secrets.choice(alphabet) for _ in range(4))
            code = f"FF-{token}-2026"
            if code not in existing:
                return code
        return f"FF-{int(time.time()) % 10000:04d}-2026"

    def record_report_credits(
        self,
        manhole_id: str,
        citizen_id: str,
        citizen_name: str,
        street: str = "Chennai Street",
        demo_override: bool = False,
    ) -> dict[str, Any]:
        """Record +50 Civic Credits (Pending Verification, or immediate if demo_override=True)."""
        with self._lock:
            now = self._now_ist()
            citizen = self._ensure_citizen_locked(citizen_id, citizen_name)
            rep_id = f"REP-{int(now.timestamp() * 1000)}"
            entry_id = f"LED-{int(now.timestamp() * 1000) % 1000000:06d}"

            entry: dict[str, Any] = {
                "entry_id": entry_id,
                "report_id": rep_id,
                "manhole_id": manhole_id,
                "street": street or "Chennai Street",
                "citizen_id": citizen["citizen_id"],
                "citizen_name": citizen["citizen_name"],
                "credits": REPORT_CREDIT_REWARD,
                "status": "CREDITED" if demo_override else "PENDING",
                "created_at": now.strftime("%d %b %Y, %I:%M %p IST"),
                "credited_at": now.strftime("%d %b %Y, %I:%M %p IST") if demo_override else None,
            }
            if demo_override:
                citizen["available_credits"] = int(citizen.get("available_credits", 0)) + REPORT_CREDIT_REWARD
            else:
                citizen["pending_credits"] = int(citizen.get("pending_credits", 0)) + REPORT_CREDIT_REWARD

            self.ledger.insert(0, entry)
            self.ledger = self.ledger[:150]
            self._save_locked()
            return {
                **entry,
                "available_credits": int(citizen["available_credits"]),
                "pending_credits": int(citizen["pending_credits"]),
            }

    def award_credits_for_manhole(self, manhole_id: str) -> list[dict[str, Any]]:
        """Promote PENDING report credits for this manhole to CREDITED available_credits."""
        with self._lock:
            now_str = self._now_ist().strftime("%d %b %Y, %I:%M %p IST")
            pending_entries = [
                e for e in self.ledger if e.get("manhole_id") == manhole_id and e.get("status") == "PENDING"
            ]
            if not pending_entries:
                return []

            awarded: list[dict[str, Any]] = []
            for entry in pending_entries:
                credits = int(entry.get("credits", REPORT_CREDIT_REWARD))
                cid = entry["citizen_id"]
                citizen = self._ensure_citizen_locked(cid, entry.get("citizen_name", "Verified Citizen"))
                citizen["pending_credits"] = max(0, int(citizen.get("pending_credits", 0)) - credits)
                citizen["available_credits"] = int(citizen.get("available_credits", 0)) + credits
                entry["status"] = "CREDITED"
                entry["credited_at"] = now_str
                awarded.append(
                    {
                        **entry,
                        "available_credits": citizen["available_credits"],
                        "pending_credits": citizen["pending_credits"],
                    }
                )
            self._save_locked()
            return awarded

    def get_store(
        self,
        lat: Optional[float] = None,
        lon: Optional[float] = None,
        citizen_id: str = "",
        citizen_name: str = "",
        radius_km: float = 2.0,
    ) -> dict[str, Any]:
        with self._lock:
            ref_lat = 13.0418 if lat is None else float(lat)
            ref_lon = 80.2341 if lon is None else float(lon)

            cid = str(citizen_id or "").strip()
            if cid:
                citizen = self.citizens.get(cid)
                if citizen is None:
                    citizen_view = {
                        "citizen_id": cid,
                        "citizen_name": citizen_name or "Verified Citizen",
                        "verified": True,
                        "available_credits": 0,
                        "pending_credits": 0,
                    }
                else:
                    citizen_view = dict(citizen)
            else:
                citizen_view = {
                    "citizen_id": "",
                    "citizen_name": "",
                    "verified": False,
                    "available_credits": 0,
                    "pending_credits": 0,
                }

            avail = int(citizen_view.get("available_credits", 0))

            nearby_partners: list[dict[str, Any]] = []
            for p in self.partners:
                dist = round(_haversine_km(ref_lat, ref_lon, p["lat"], p["lon"]), 2)
                if dist <= radius_km:
                    cost = int(p.get("credit_cost", 50))
                    nearby_partners.append(
                        {
                            **p,
                            "distance_km": dist,
                            "can_afford": avail >= cost,
                            "credits_short": max(0, cost - avail),
                        }
                    )
            nearby_partners.sort(key=lambda x: x["distance_km"])

            vouchers = [
                dict(v)
                for v in self.vouchers
                if not cid or v.get("citizen_id") == cid
            ]
            ledger = [
                dict(e)
                for e in self.ledger
                if not cid or e.get("citizen_id") == cid
            ]

            return {
                "status": "success",
                "citizen": citizen_view,
                "available_credits": avail,
                "pending_credits": int(citizen_view.get("pending_credits", 0)),
                "partners": nearby_partners,
                "nearby_partners": nearby_partners,
                "vouchers": vouchers,
                "ledger": ledger,
            }

    def redeem_offer(
        self,
        citizen_id: str,
        citizen_name: str,
        partner_id: str,
        lat: Optional[float] = None,
        lon: Optional[float] = None,
    ) -> tuple[int, dict[str, Any]]:
        cid = str(citizen_id or "").strip()
        cname = str(citizen_name or "").strip()
        if not cid or not cname:
            return 401, {
                "status": "error",
                "code": "CITIZEN_AUTH_REQUIRED",
                "message": "Sign in as a Verified Citizen to redeem store coupons.",
            }

        with self._lock:
            partner = next((p for p in self.partners if p["id"] == partner_id), None)
            if not partner:
                return 404, {
                    "status": "error",
                    "code": "PARTNER_NOT_FOUND",
                    "message": f"Partner offer {partner_id} not found.",
                }

            citizen = self._ensure_citizen_locked(cid, cname)
            cost = int(partner.get("credit_cost", 50))
            avail = int(citizen.get("available_credits", 0))
            if avail < cost:
                return 400, {
                    "status": "error",
                    "code": "INSUFFICIENT_CREDITS",
                    "message": f"Need {cost - avail} more Civic Credits to redeem this offer.",
                }

            ref_lat = 13.0418 if lat is None else float(lat)
            ref_lon = 80.2341 if lon is None else float(lon)
            dist_km = round(_haversine_km(ref_lat, ref_lon, partner["lat"], partner["lon"]), 2)

            now = self._now_ist()
            exp = now + timedelta(hours=72)
            code = self._generate_unique_code_locked(partner.get("code_tag", "TNGR"))

            citizen["available_credits"] = avail - cost
            voucher = {
                "voucher_code": code,
                "issued_to": citizen["citizen_name"],
                "citizen_id": citizen["citizen_id"],
                "partner_id": partner["id"],
                "shop_name": partner["shop_name"],
                "category": partner["category"],
                "locality": partner["locality"],
                "offer_title": partner["offer_title"],
                "terms": partner.get("terms", ""),
                "distance_km": dist_km,
                "credit_cost": cost,
                "status": "ACTIVE",
                "redeemed_at": now.strftime("%d %b %Y, %I:%M %p IST"),
                "expires_at": exp.strftime("%d %b %Y, %I:%M %p IST"),
                "expires_at_ts": int(exp.timestamp()),
                "used_at": None,
            }
            self.vouchers.insert(0, voucher)
            self.vouchers = self.vouchers[:150]
            self._save_locked()
            return 200, {
                "status": "success",
                "message": f"Redeemed {partner['offer_title']} for {cost} Civic Credits!",
                "voucher": dict(voucher),
                "citizen": dict(citizen),
            }

    def use_voucher(self, voucher_code: str, citizen_id: Optional[str] = None) -> tuple[int, dict[str, Any]]:
        code = str(voucher_code or "").strip().upper()
        if not code:
            return 400, {"status": "error", "code": "MISSING_CODE", "message": "Voucher code is required."}

        with self._lock:
            match = next((v for v in self.vouchers if (v.get("voucher_code") or "").upper() == code), None)
            if not match:
                return 404, {"status": "error", "code": "NOT_FOUND", "message": f"Voucher {code} not found."}
            if citizen_id and match.get("citizen_id") and match.get("citizen_id") != citizen_id:
                return 403, {"status": "error", "code": "FORBIDDEN", "message": "Voucher belongs to another citizen."}
            if match.get("status") == "USED":
                return 409, {
                    "status": "error",
                    "code": "ALREADY_USED",
                    "message": f"Voucher {code} was already used on {match.get('used_at')}.",
                }
            match["status"] = "USED"
            match["used_at"] = self._now_ist().strftime("%d %b %Y, %I:%M %p IST")
            self._save_locked()
            return 200, {
                "status": "success",
                "message": f"Voucher {code} marked USED at {match.get('shop_name')}.",
                "voucher": dict(match),
            }
