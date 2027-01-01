from __future__ import annotations

import hashlib
import re
from typing import Tuple

from .direction import normalize_direction
from .models import (
    CameraType,
    CleanedCamera,
    ConfidenceLevel,
    RawRecord,
    ReviewQueueItem,
    SectionEndPoint,
)

# Taiwan main island + Penghu + Kinmen + Matsu bounding box (WGS84)
TW_MIN_LAT = 21.70
TW_MAX_LAT = 26.50
TW_MIN_LON = 118.00
TW_MAX_LON = 122.20

MIN_VALID_SPEED_KMH = 15
MAX_VALID_SPEED_KMH = 130


def _parse_float(value: str) -> float | None:
    s = (value or "").strip()
    if not s:
        return None
    try:
        v = float(s)
        if v != v:  # NaN check
            return None
        return v
    except ValueError:
        return None


def is_valid_taiwan_coord(lat: float, lon: float) -> bool:
    if lat == 0.0 and lon == 0.0:
        return False
    return (TW_MIN_LAT <= lat <= TW_MAX_LAT) and (TW_MIN_LON <= lon <= TW_MAX_LON)


def parse_speed_limit(raw: str) -> tuple[int | None, bool]:
    """
    Returns (speed_limit_kmh, is_suspicious).
    If raw is empty, returns (None, False).
    If raw has an out-of-range or unparseable numeric speed, returns (None, True).
    """
    s = (raw or "").strip()
    if not s:
        return None, False
    match = re.search(r"\d+", s)
    if not match:
        return None, True
    val = int(match.group(0))
    if MIN_VALID_SPEED_KMH <= val <= MAX_VALID_SPEED_KMH:
        return val, False
    return None, True


def classify_camera_type(address: str, direction_raw: str, type_hint: str = "") -> CameraType:
    combined = f"{type_hint} {address} {direction_raw}"
    if "區間" in combined:
        return "section"
    if "科技執法" in combined or "科技" in combined:
        return "tech"
    if "闖紅燈" in combined or "紅燈" in combined:
        return "red_light"
    return "fixed"


def make_camera_id(lat: float, lon: float, direction_mode: str, heading: int | None, cam_type: str) -> str:
    key = f"{lat:.5f}|{lon:.5f}|{direction_mode}|{heading}|{cam_type}"
    return "twcam-" + hashlib.sha256(key.encode("utf-8")).hexdigest()[:12]


def clean_records(records: list[RawRecord]) -> Tuple[list[CleanedCamera], list[ReviewQueueItem]]:
    """
    Validates, normalizes, and routes records into either:
      - cleaned production cameras
      - review_queue (excluded from production alert bundle!)

    Hard rules:
      1. Missing or non-numeric coordinates -> review queue
      2. Coordinates outside Taiwan/outlying islands bounds -> review queue
      3. Unparseable direction (e.g. landmark-only) -> review queue (never guessed)
      4. Suspicious speed limit (<15 or >130 km/h) -> review queue
    """
    cleaned: list[CleanedCamera] = []
    review_queue: list[ReviewQueueItem] = []

    for rec in records:
        reasons: list[str] = []

        lat = _parse_float(rec.lat_raw)
        lon = _parse_float(rec.lon_raw)
        if lat is None or lon is None:
            reasons.append("missing_coordinates")
        elif not is_valid_taiwan_coord(lat, lon):
            reasons.append("suspicious_coordinates")

        norm_dir = normalize_direction(rec.direction_raw, rec.address)
        if norm_dir.mode == "unverified":
            reasons.append("unparseable_direction")

        speed_limit, speed_suspicious = parse_speed_limit(rec.speed_limit_raw)
        if speed_suspicious:
            reasons.append("suspicious_speed_limit")

        if reasons:
            review_queue.append(
                ReviewQueueItem(
                    reasons=reasons,
                    city=rec.city.strip(),
                    region=rec.region.strip(),
                    address=rec.address.strip(),
                    lat_raw=rec.lat_raw,
                    lon_raw=rec.lon_raw,
                    direction_raw=rec.direction_raw,
                    speed_limit_raw=rec.speed_limit_raw,
                    source=rec.source,
                )
            )
            continue

        assert lat is not None and lon is not None
        lat_r = round(lat, 6)
        lon_r = round(lon, 6)
        cam_type = classify_camera_type(rec.address, rec.direction_raw, rec.type_hint)

        # Optional paired section-speed endpoint ONLY when explicitly supplied & valid
        section_end: SectionEndPoint | None = None
        if cam_type == "section" and rec.section_end_lat_raw and rec.section_end_lon_raw:
            end_lat = _parse_float(rec.section_end_lat_raw)
            end_lon = _parse_float(rec.section_end_lon_raw)
            if end_lat is not None and end_lon is not None and is_valid_taiwan_coord(end_lat, end_lon):
                section_end = SectionEndPoint(
                    lat=round(end_lat, 6),
                    lon=round(end_lon, 6),
                    address=rec.section_end_address.strip() or rec.address.strip(),
                )

        confidence: ConfidenceLevel
        if norm_dir.mode == "heading" and speed_limit is not None:
            confidence = "high"
        else:
            confidence = "medium"

        cam_id = make_camera_id(lat_r, lon_r, norm_dir.mode, norm_dir.heading, cam_type)
        cleaned.append(
            CleanedCamera(
                id=cam_id,
                city=rec.city.strip(),
                region=rec.region.strip(),
                address=rec.address.strip(),
                lat=lat_r,
                lon=lon_r,
                direction_raw=rec.direction_raw.strip(),
                direction_mode=norm_dir.mode,
                heading=norm_dir.heading,
                direction_label=norm_dir.label,
                speed_limit=speed_limit,
                type=cam_type,
                confidence=confidence,
                sources=[rec.source],
                section_end=section_end,
            )
        )

    return cleaned, review_queue
