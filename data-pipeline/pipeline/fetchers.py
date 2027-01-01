from __future__ import annotations

import csv
import io
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import requests

from .models import RawRecord, SourceAttribution

USER_AGENT = "tw-convoy-safety-pipeline/0.1 (+https://github.com/tw-convoy-safety)"


@dataclass
class FetchResult:
    source_id: str
    status: str  # "ok" | "skipped_upstream_error"
    record_count: int
    source_date: str
    download_url: str
    error: str = ""
    records: list[RawRecord] | None = None


def _decode_csv_bytes(raw_bytes: bytes) -> str:
    for enc in ("utf-8-sig", "utf-8", "cp950", "big5"):
        try:
            return raw_bytes.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw_bytes.decode("utf-8", errors="replace")


def parse_moi_7320_csv(csv_text: str, source: SourceAttribution) -> list[RawRecord]:
    reader = csv.DictReader(io.StringIO(csv_text))
    records: list[RawRecord] = []
    for row in reader:
        city = (row.get("CityName") or row.get("設置縣市") or "").strip()
        # MOI 7320 includes a second Chinese header row
        if city == "設置縣市":
            continue
        records.append(
            RawRecord(
                city=city,
                region=(row.get("RegionName") or row.get("設置市區鄉鎮") or "").strip(),
                address=(row.get("Address") or row.get("設置地址") or "").strip(),
                dept=(row.get("DeptNm") or row.get("管轄警局") or "").strip(),
                branch=(row.get("BranchNm") or row.get("管轄分局") or "").strip(),
                lat_raw=(row.get("Latitude") or row.get("緯度") or "").strip(),
                lon_raw=(row.get("Longitude") or row.get("經度") or "").strip(),
                direction_raw=(row.get("direct") or row.get("拍攝方向") or "").strip(),
                speed_limit_raw=(row.get("limit") or row.get("速限") or "").strip(),
                source=source,
            )
        )
    return records


def parse_generic_tw_csv(csv_text: str, source: SourceAttribution) -> list[RawRecord]:
    """Parser for 國道 13940 or county police CSVs with Chinese or English column headers."""
    reader = csv.DictReader(io.StringIO(csv_text))
    records: list[RawRecord] = []
    for row in reader:
        city = (
            row.get("CityName")
            or row.get("設置縣市")
            or row.get("縣市")
            or row.get("國道別")
            or row.get("路線")
            or ""
        ).strip()
        if city in ("設置縣市", "縣市"):
            continue
        records.append(
            RawRecord(
                city=city,
                region=(row.get("RegionName") or row.get("設置市區鄉鎮") or row.get("行政區") or "").strip(),
                address=(
                    row.get("Address")
                    or row.get("設置地址")
                    or row.get("設置地點")
                    or row.get("地點")
                    or ""
                ).strip(),
                dept=(row.get("DeptNm") or row.get("管轄警局") or row.get("機關") or "").strip(),
                branch=(row.get("BranchNm") or row.get("管轄分局") or "").strip(),
                lat_raw=(row.get("Latitude") or row.get("緯度") or row.get("lat") or row.get("Y") or "").strip(),
                lon_raw=(row.get("Longitude") or row.get("經度") or row.get("lon") or row.get("X") or "").strip(),
                direction_raw=(
                    row.get("direct")
                    or row.get("拍攝方向")
                    or row.get("方向")
                    or row.get("行車方向")
                    or ""
                ).strip(),
                speed_limit_raw=(row.get("limit") or row.get("速限") or row.get("速限(公里)") or "").strip(),
                type_hint=(row.get("種類") or row.get("執法項目") or row.get("設備類型") or "").strip(),
                section_end_lat_raw=(row.get("EndLatitude") or row.get("終點緯度") or "").strip(),
                section_end_lon_raw=(row.get("EndLongitude") or row.get("終點經度") or "").strip(),
                section_end_address=(row.get("EndAddress") or row.get("終點地點") or "").strip(),
                source=source,
            )
        )
    return records


def _extract_csv_from_zip(raw_bytes: bytes) -> str:
    with zipfile.ZipFile(io.BytesIO(raw_bytes)) as zf:
        for name in zf.namelist():
            if name.lower().endswith(".csv"):
                return _decode_csv_bytes(zf.read(name))
    raise ValueError("ZIP archive contained no CSV file")


def fetch_source(
    source_cfg: dict[str, Any],
    local_override_path: Path | None = None,
    raw_cache_dir: Path | None = None,
    timeout: int = 30,
) -> FetchResult:
    source_id = source_cfg["id"]
    dataset_id = source_cfg.get("dataset_id")
    source_name = source_cfg["name"]
    portal_url = source_cfg["portal_url"]
    license_name = source_cfg["license"]
    adapter = source_cfg["adapter"]

    source_date = ""
    download_url = portal_url

    if local_override_path is not None:
        raw_bytes = local_override_path.read_bytes()
        source_date = "local-file"
        download_url = f"file://{local_override_path.name}"
    else:
        meta_url = source_cfg["metadata_url"]
        try:
            meta_resp = requests.get(meta_url, timeout=timeout, headers={"User-Agent": USER_AGENT})
            meta_resp.raise_for_status()
            meta = meta_resp.json().get("result", {})
            source_date = str(meta.get("modifiedDate") or "")[:10]
            dists = meta.get("distribution") or []
            csv_dist = next(
                (d for d in dists if str(d.get("resourceFormat", "")).upper() == "CSV"),
                dists[0] if dists else None,
            )
            if not csv_dist or not csv_dist.get("resourceDownloadUrl"):
                raise ValueError("No downloadable CSV resource in dataset metadata")
            download_url = str(csv_dist["resourceDownloadUrl"])

            dl_resp = requests.get(download_url, timeout=timeout, headers={"User-Agent": USER_AGENT})
            dl_resp.raise_for_status()
            raw_bytes = dl_resp.content
            if raw_cache_dir is not None:
                raw_cache_dir.mkdir(parents=True, exist_ok=True)
                ext = ".zip" if adapter.endswith("_zip_csv") else ".csv"
                (raw_cache_dir / f"{source_id}{ext}").write_bytes(raw_bytes)
        except Exception as exc:
            if source_cfg.get("required", False):
                raise RuntimeError(f"Required source {source_id} failed: {exc}") from exc
            return FetchResult(
                source_id=source_id,
                status="skipped_upstream_error",
                record_count=0,
                source_date=source_date,
                download_url=download_url,
                error=str(exc),
                records=[],
            )

    source_attr = SourceAttribution(
        source_id=source_id,
        dataset_id=dataset_id,
        source_name=source_name,
        source_url=portal_url,
        source_date=source_date,
        license=license_name,
    )

    if adapter == "moi_7320_csv":
        csv_text = _decode_csv_bytes(raw_bytes)
        records = parse_moi_7320_csv(csv_text, source_attr)
    elif adapter == "hpb_13940_zip_csv":
        csv_text = _extract_csv_from_zip(raw_bytes) if raw_bytes[:2] == b"PK" else _decode_csv_bytes(raw_bytes)
        records = parse_generic_tw_csv(csv_text, source_attr)
    else:
        csv_text = _decode_csv_bytes(raw_bytes)
        records = parse_generic_tw_csv(csv_text, source_attr)

    return FetchResult(
        source_id=source_id,
        status="ok",
        record_count=len(records),
        source_date=source_date,
        download_url=download_url,
        records=records,
    )
