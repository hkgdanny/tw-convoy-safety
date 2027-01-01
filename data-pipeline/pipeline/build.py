from __future__ import annotations

import argparse
import json
import random
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .cleaner import clean_records
from .dedup import deduplicate_cameras
from .fetchers import FetchResult, fetch_source
from .models import RawRecord


def build_bundle(
    sources_path: Path,
    out_dir: Path,
    app_data_dir: Path | None = None,
    local_sources: dict[str, Path] | None = None,
    raw_cache_dir: Path | None = None,
    version_override: str | None = None,
) -> dict[str, Any]:
    cfg = json.loads(sources_path.read_text(encoding="utf-8"))
    local_sources = local_sources or {}

    fetch_results: list[FetchResult] = []
    all_raw: list[RawRecord] = []

    for src_cfg in cfg["sources"]:
        if not src_cfg.get("enabled", True):
            continue
        override = local_sources.get(src_cfg["id"])
        res = fetch_source(src_cfg, local_override_path=override, raw_cache_dir=raw_cache_dir)
        fetch_results.append(res)
        if res.records:
            all_raw.extend(res.records)

    cleaned, review_queue = clean_records(all_raw)
    deduped, merged_duplicates = deduplicate_cameras(cleaned)

    now_utc = datetime.now(timezone.utc)
    updated_date = now_utc.strftime("%Y-%m-%d")
    version = version_override or now_utc.strftime("%Y.%m.%d")

    type_dist = dict(Counter(c.type for c in deduped))
    dir_mode_dist = dict(Counter(c.direction_mode for c in deduped))
    confidence_dist = dict(Counter(c.confidence for c in deduped))
    review_reason_dist = dict(Counter(r for item in review_queue for r in item.reasons))

    source_registry: dict[str, dict[str, Any]] = {}
    for cam in deduped:
        for src in cam.sources:
            if src.source_id not in source_registry:
                source_registry[src.source_id] = src.to_dict()

    metadata = {
        "version": version,
        "updated_at": now_utc.isoformat(),
        "updated_date": updated_date,
        "total_cameras": len(deduped),
        "raw_records": len(all_raw),
        "merged_duplicates": merged_duplicates,
        "review_queue_count": len(review_queue),
        "type_distribution": type_dist,
        "direction_mode_distribution": dir_mode_dist,
        "confidence_distribution": confidence_dist,
        "review_reason_distribution": review_reason_dist,
        "source_registry": source_registry,
        "sources": [
            {
                "source_id": r.source_id,
                "status": r.status,
                "record_count": r.record_count,
                "source_date": r.source_date,
                "download_url": r.download_url,
                "error": r.error,
            }
            for r in fetch_results
        ],
        "attribution": cfg["attribution"],
        "disclaimer": "測速資料可能延遲或遺漏，請務必以現場交通標誌與速限規定為準。",
    }

    # Compact JSON bundle (lightweight, target a few hundred KB)
    compact_payload = {
        "meta": metadata,
        "cameras": [c.to_dict(compact_sources=True) for c in deduped],
    }

    geojson_payload = {
        "type": "FeatureCollection",
        "meta": metadata,
        "features": [c.to_geojson_feature(compact_sources=True) for c in deduped],
    }

    review_payload = {
        "version": version,
        "updated_at": now_utc.isoformat(),
        "count": len(review_queue),
        "reason_distribution": review_reason_dist,
        "items": [item.to_dict() for item in review_queue],
    }

    out_dir.mkdir(parents=True, exist_ok=True)
    json_path = out_dir / "cameras.min.json"
    geojson_path = out_dir / "cameras.geojson"
    review_path = out_dir / "review_queue.json"
    stats_path = out_dir / "stats.json"

    json_bytes = json.dumps(compact_payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    geojson_bytes = json.dumps(geojson_payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

    json_path.write_bytes(json_bytes)
    geojson_path.write_bytes(geojson_bytes)
    review_path.write_text(json.dumps(review_payload, ensure_ascii=False, indent=2), encoding="utf-8")
    stats_path.write_text(json.dumps(metadata, ensure_ascii=False, indent=2), encoding="utf-8")

    if app_data_dir is not None:
        app_data_dir.mkdir(parents=True, exist_ok=True)
        (app_data_dir / "cameras.min.json").write_bytes(json_bytes)
        (app_data_dir / "cameras.geojson").write_bytes(geojson_bytes)
        (app_data_dir / "stats.json").write_text(json.dumps(metadata, ensure_ascii=False, indent=2), encoding="utf-8")

    return {
        "meta": metadata,
        "sizes_bytes": {
            "cameras.min.json": len(json_bytes),
            "cameras.geojson": len(geojson_bytes),
        },
        "sample_10": [c.to_dict() for c in random.Random(42).sample(deduped, min(10, len(deduped)))],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Build versioned Taiwan speed-camera datasets from official open data")
    base_dir = Path(__file__).resolve().parent.parent
    parser.add_argument("--sources", type=Path, default=base_dir / "sources.json")
    parser.add_argument("--out", type=Path, default=base_dir / "out")
    parser.add_argument("--copy-to-app", type=Path, default=base_dir.parent / "app" / "public" / "data")
    parser.add_argument("--raw-cache", type=Path, default=base_dir / "raw")
    parser.add_argument(
        "--local-source",
        action="append",
        default=[],
        help="Override a source with a local official file: <source_id>=<path>",
    )
    parser.add_argument("--version", type=str, default=None)
    args = parser.parse_args()

    local_map: dict[str, Path] = {}
    for entry in args.local_source:
        if "=" not in entry:
            raise ValueError(f"Invalid --local-source format: {entry}. Expected source_id=path")
        sid, path_str = entry.split("=", 1)
        local_map[sid.strip()] = Path(path_str.strip())

    result = build_bundle(
        sources_path=args.sources,
        out_dir=args.out,
        app_data_dir=args.copy_to_app,
        local_sources=local_map,
        raw_cache_dir=args.raw_cache,
        version_override=args.version,
    )

    meta = result["meta"]
    sizes = result["sizes_bytes"]
    print(f"=== Taiwan Speed Camera Bundle v{meta['version']} ({meta['updated_date']}) ===")
    print(f"Raw records:         {meta['raw_records']}")
    print(f"Published cameras:   {meta['total_cameras']}")
    print(f"Merged duplicates:   {meta['merged_duplicates']}")
    print(f"Review queue count:  {meta['review_queue_count']}")
    print(f"Type distribution:   {meta['type_distribution']}")
    print(f"Direction modes:     {meta['direction_mode_distribution']}")
    print(f"Confidence levels:   {meta['confidence_distribution']}")
    print(f"Review reasons:      {meta['review_reason_distribution']}")
    print(f"Bundle sizes:        cameras.min.json={sizes['cameras.min.json']/1024:.1f} KB, cameras.geojson={sizes['cameras.geojson']/1024:.1f} KB")
    print("\n=== Sources Status ===")
    for s in meta["sources"]:
        print(f"  - {s['source_id']}: {s['status']} (records={s['record_count']}, date={s['source_date']}) {s['error']}")
    print("\n=== Random Spot-Check (10 cameras, seed=42) ===")
    for idx, c in enumerate(result["sample_10"], 1):
        src_str = ", ".join(f"{s['source_id']}({s['source_date']})" for s in c["sources"])
        print(
            f"  {idx:2d}. [{c['type']}] {c['city']} {c['region']} {c['address']} | "
            f"({c['lat']}, {c['lon']}) | raw='{c['direction_raw']}' -> {c['direction_label']} | "
            f"limit={c['speed_limit']} | conf={c['confidence']} | src={src_str}"
        )


if __name__ == "__main__":
    main()
