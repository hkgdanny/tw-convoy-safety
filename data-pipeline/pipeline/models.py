from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any, Literal

DirectionMode = Literal["heading", "bidirectional", "unverified"]
CameraType = Literal["fixed", "section", "tech", "red_light"]
ConfidenceLevel = Literal["high", "medium", "low"]


@dataclass(frozen=True)
class SourceAttribution:
    source_id: str
    dataset_id: int | None
    source_name: str
    source_url: str
    source_date: str
    license: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class SectionEndPoint:
    lat: float
    lon: float
    address: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class RawRecord:
    city: str
    region: str
    address: str
    dept: str
    branch: str
    lat_raw: str
    lon_raw: str
    direction_raw: str
    speed_limit_raw: str
    source: SourceAttribution
    type_hint: str = ""
    section_end_lat_raw: str = ""
    section_end_lon_raw: str = ""
    section_end_address: str = ""


@dataclass
class CleanedCamera:
    id: str
    city: str
    region: str
    address: str
    lat: float
    lon: float
    direction_raw: str
    direction_mode: DirectionMode
    heading: int | None
    direction_label: str
    speed_limit: int | None
    type: CameraType
    confidence: ConfidenceLevel
    sources: list[SourceAttribution] = field(default_factory=list)
    section_end: SectionEndPoint | None = None

    def to_dict(self, compact_sources: bool = False) -> dict[str, Any]:
        d: dict[str, Any] = {
            "id": self.id,
            "city": self.city,
            "region": self.region,
            "address": self.address,
            "lat": self.lat,
            "lon": self.lon,
            "direction_raw": self.direction_raw,
            "direction_mode": self.direction_mode,
            "heading": self.heading,
            "direction_label": self.direction_label,
            "speed_limit": self.speed_limit,
            "type": self.type,
            "confidence": self.confidence,
        }
        if compact_sources:
            d["source_ids"] = [s.source_id for s in self.sources]
        else:
            d["sources"] = [s.to_dict() for s in self.sources]
        if self.section_end is not None:
            d["section_end"] = self.section_end.to_dict()
        return d

    def to_geojson_feature(self, compact_sources: bool = True) -> dict[str, Any]:
        props = self.to_dict(compact_sources=compact_sources)
        props.pop("lat", None)
        props.pop("lon", None)
        return {
            "type": "Feature",
            "id": self.id,
            "geometry": {
                "type": "Point",
                "coordinates": [self.lon, self.lat],
            },
            "properties": props,
        }


@dataclass
class ReviewQueueItem:
    reasons: list[str]
    city: str
    region: str
    address: str
    lat_raw: str
    lon_raw: str
    direction_raw: str
    speed_limit_raw: str
    source: SourceAttribution

    def to_dict(self) -> dict[str, Any]:
        return {
            "reasons": self.reasons,
            "city": self.city,
            "region": self.region,
            "address": self.address,
            "lat_raw": self.lat_raw,
            "lon_raw": self.lon_raw,
            "direction_raw": self.direction_raw,
            "speed_limit_raw": self.speed_limit_raw,
            "source": self.source.to_dict(),
        }
