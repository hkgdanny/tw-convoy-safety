from __future__ import annotations

import re
from dataclasses import dataclass

from .models import DirectionMode


@dataclass(frozen=True)
class NormalizedDirection:
    mode: DirectionMode
    heading: int | None
    label: str


# Intercardinal from->to rules (checked before single cardinals)
_INTERCARDINAL_FROM_TO: list[tuple[re.Pattern[str], int, str]] = [
    (re.compile(r"東北(?:向|往)西南"), 225, "往西南 (225°)"),
    (re.compile(r"西南(?:向|往)東北"), 45, "往東北 (45°)"),
    (re.compile(r"東南(?:向|往)西北"), 315, "往西北 (315°)"),
    (re.compile(r"西北(?:向|往)東南"), 135, "往東南 (135°)"),
]

# Cardinal from->to rules
_CARDINAL_FROM_TO: list[tuple[re.Pattern[str], int, str]] = [
    (re.compile(r"北(?:向|往)南"), 180, "往南 (180°)"),
    (re.compile(r"南(?:向|往)北"), 0, "往北 (0°)"),
    (re.compile(r"東(?:向|往)西"), 270, "往西 (270°)"),
    (re.compile(r"西(?:向|往)東"), 90, "往東 (90°)"),
]

# Characters that indicate a cardinal character is part of a place/road name, not a compass heading
_PLACE_FOLLOWERS = r"崁濱路街段區市鎮鄉村里門港山溪湖澳潭投化安平屯勢部邊寮埔坑莊"

# Explicit single-direction cardinal tokens (never match place names like 往南崁, 往環南路, 西濱路)
_SINGLE_CARDINAL: list[tuple[re.Pattern[str], int, str]] = [
    (re.compile(rf"(?:^|[（(、\s路道段線橋口])(?:往北(?:上)?(?:方向)?|北上(?:方向|車道)?|北向)(?![{_PLACE_FOLLOWERS}])"), 0, "往北 (0°)"),
    (re.compile(rf"(?:^|[（(、\s路道段線橋口])(?:往南(?:下)?(?:方向)?|南下(?:方向|車道)?|南向)(?![{_PLACE_FOLLOWERS}])"), 180, "往南 (180°)"),
    (re.compile(rf"(?:^|[（(、\s路道段線橋口])(?:往東(?:方向)?|東向)(?![{_PLACE_FOLLOWERS}])"), 90, "往東 (90°)"),
    (re.compile(rf"(?:^|[（(、\s路道段線橋口])(?:往西(?:方向)?|西向)(?![{_PLACE_FOLLOWERS}])"), 270, "往西 (270°)"),
]

# Address-embedded explicit compass cues in parentheses or highway mileage text, e.g. "(西向)"
_ADDRESS_EXPLICIT_DIRECTION: list[tuple[re.Pattern[str], int, str]] = [
    (re.compile(r"[（(](?:往)?北向?[）)]"), 0, "往北 (0°)"),
    (re.compile(r"[（(](?:往)?南向?[）)]"), 180, "往南 (180°)"),
    (re.compile(r"[（(](?:往)?東向?[）)]"), 90, "往東 (90°)"),
    (re.compile(r"[（(](?:往)?西向?[）)]"), 270, "往西 (270°)"),
]


def _strip_parenthetical_notes(text: str) -> str:
    """Remove enforcement-type tags like (區間測速), (超速闖紅燈) while keeping directional info."""
    cleaned = re.sub(r"[（(](?:區間測速|超速[、]?闖紅燈|闖紅燈|快、慢車道|科技執法)[）)]", "", text)
    return cleaned.strip()


def normalize_direction(direction_raw: str, address_raw: str = "") -> NormalizedDirection:
    """
    Deterministically convert official Taiwan direction descriptions to a compass heading
    or bidirectional marker.

    HARD RULE: Never guess compass headings from landmark-only descriptions
    (e.g. '往桃園市區方向', '三民路上往龜山', '單向'). Return mode='unverified'
    so the caller puts the record into the review queue instead of production alerts.
    """
    raw = (direction_raw or "").strip()
    addr = (address_raw or "").strip()
    if not raw:
        return NormalizedDirection(mode="unverified", heading=None, label="待確認")

    # 1. Explicit bidirectional / multi-directional indicators
    if any(tok in raw for tok in ("雙向", "多向", "南北相向")):
        if "南北" in raw or "北南" in raw:
            return NormalizedDirection(mode="bidirectional", heading=None, label="南北雙向")
        if "東西" in raw or "西東" in raw:
            return NormalizedDirection(mode="bidirectional", heading=None, label="東西雙向")
        return NormalizedDirection(mode="bidirectional", heading=None, label="雙向")

    # Both opposite directions mentioned in one row (e.g. '50(往北)、60(往南)', '南向50北向60', '南向北(...) 北向南(...)')
    if (("往北" in raw and "往南" in raw) or ("北向" in raw and "南向" in raw) or ("南向北" in raw and "北向南" in raw)):
        return NormalizedDirection(mode="bidirectional", heading=None, label="南北雙向")
    if (("往東" in raw and "往西" in raw) or ("東向" in raw and "西向" in raw) or ("東向西" in raw and "西向東" in raw)):
        return NormalizedDirection(mode="bidirectional", heading=None, label="東西雙向")

    stripped = _strip_parenthetical_notes(raw)
    if stripped in ("南北", "南北向", "往南北"):
        return NormalizedDirection(mode="bidirectional", heading=None, label="南北雙向")
    if stripped in ("東西", "東西向", "往東西", "往東西向"):
        return NormalizedDirection(mode="bidirectional", heading=None, label="東西雙向")

    # 2. Intercardinal from->to
    for pattern, heading, label in _INTERCARDINAL_FROM_TO:
        if pattern.search(stripped):
            return NormalizedDirection(mode="heading", heading=heading, label=label)

    # 3. Cardinal from->to
    for pattern, heading, label in _CARDINAL_FROM_TO:
        if pattern.search(stripped):
            return NormalizedDirection(mode="heading", heading=heading, label=label)

    # 4. Explicit single cardinal token (strictly guarding against place names like 往南崁 / 環南路)
    for pattern, heading, label in _SINGLE_CARDINAL:
        if pattern.search(stripped):
            return NormalizedDirection(mode="heading", heading=heading, label=label)

    # 5. Fallback ONLY when Address itself has an explicit official parenthetical compass tag like "(西向)"
    for pattern, heading, label in _ADDRESS_EXPLICIT_DIRECTION:
        if pattern.search(addr):
            return NormalizedDirection(mode="heading", heading=heading, label=label)

    # 6. Otherwise unparseable -> NEVER GUESS
    return NormalizedDirection(mode="unverified", heading=None, label="待確認")
