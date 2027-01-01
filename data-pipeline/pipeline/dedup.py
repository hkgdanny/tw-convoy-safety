from __future__ import annotations

import math

from .models import CleanedCamera

EARTH_RADIUS_M = 6_371_000.0
DEFAULT_DEDUP_DISTANCE_M = 25.0
DEFAULT_HEADING_TOLERANCE_DEG = 20.0


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlambda = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2.0) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2.0) ** 2
    return 2.0 * EARTH_RADIUS_M * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))


def heading_delta_deg(h1: int, h2: int) -> float:
    diff = abs(h1 - h2) % 360
    return float(min(diff, 360 - diff))


def same_direction(a: CleanedCamera, b: CleanedCamera, tolerance_deg: float = DEFAULT_HEADING_TOLERANCE_DEG) -> bool:
    if a.direction_mode != b.direction_mode:
        return False
    if a.direction_mode == "bidirectional":
        return True
    if a.heading is None or b.heading is None:
        return False
    return heading_delta_deg(a.heading, b.heading) <= tolerance_deg


def deduplicate_cameras(
    cameras: list[CleanedCamera],
    distance_threshold_m: float = DEFAULT_DEDUP_DISTANCE_M,
    heading_tolerance_deg: float = DEFAULT_HEADING_TOLERANCE_DEG,
) -> tuple[list[CleanedCamera], int]:
    """
    Hard deduplication rule encoded in code:
    Merge ONLY when ALL THREE match:
      1. Same position (within `distance_threshold_m`, default 25m)
      2. Same direction (same direction_mode; if heading, within `heading_tolerance_deg`)
      3. Same enforcement type (`fixed`, `section`, `tech`, `red_light`)

    When merged:
      - Preserves the union of all `sources` (deduped by source_id + source_url)
      - Keeps non-null speed_limit and section_end if present on either record
      - Keeps higher confidence ('high' > 'medium')
    """
    merged: list[CleanedCamera] = []
    merged_count = 0

    for cam in cameras:
        matched_target: CleanedCamera | None = None
        for existing in merged:
            if existing.type != cam.type:
                continue
            if not same_direction(existing, cam, heading_tolerance_deg):
                continue
            # Fast bounding-box prefilter (~0.0005 deg ~ 55m)
            if abs(existing.lat - cam.lat) > 0.0005 or abs(existing.lon - cam.lon) > 0.0005:
                continue
            if haversine_m(existing.lat, existing.lon, cam.lat, cam.lon) <= distance_threshold_m:
                matched_target = existing
                break

        if matched_target is None:
            merged.append(cam)
            continue

        merged_count += 1
        existing_keys = {(s.source_id, s.source_url, s.source_date) for s in matched_target.sources}
        for src in cam.sources:
            key = (src.source_id, src.source_url, src.source_date)
            if key not in existing_keys:
                matched_target.sources.append(src)
                existing_keys.add(key)

        if matched_target.speed_limit is None and cam.speed_limit is not None:
            matched_target.speed_limit = cam.speed_limit
        if matched_target.section_end is None and cam.section_end is not None:
            matched_target.section_end = cam.section_end
        if matched_target.confidence != "high" and cam.confidence == "high":
            matched_target.confidence = "high"

    return merged, merged_count
