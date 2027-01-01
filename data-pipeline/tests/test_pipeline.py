from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from pipeline.cleaner import clean_records, classify_camera_type, is_valid_taiwan_coord
from pipeline.dedup import deduplicate_cameras
from pipeline.direction import normalize_direction
from pipeline.models import RawRecord, SourceAttribution


def _sample_source(source_id: str = "moi-npa-7320", date: str = "2027-01-01") -> SourceAttribution:
    return SourceAttribution(
        source_id=source_id,
        dataset_id=7320,
        source_name="內政部警政署 測速執法設置點",
        source_url="https://data.gov.tw/dataset/7320",
        source_date=date,
        license="政府資料開放授權條款-第1版 (OGDL-Taiwan-1.0)",
    )


class TestDirectionNormalization(unittest.TestCase):
    def test_cardinal_and_from_to(self) -> None:
        self.assertEqual(normalize_direction("往北").heading, 0)
        self.assertEqual(normalize_direction("南向北").heading, 0)
        self.assertEqual(normalize_direction("北上車道").heading, 0)
        self.assertEqual(normalize_direction("往南").heading, 180)
        self.assertEqual(normalize_direction("北向南").heading, 180)
        self.assertEqual(normalize_direction("南下方向").heading, 180)
        self.assertEqual(normalize_direction("西向東").heading, 90)
        self.assertEqual(normalize_direction("東往西(區間測速)").heading, 270)
        self.assertEqual(normalize_direction("介壽路往北").heading, 0)

    def test_intercardinal(self) -> None:
        self.assertEqual(normalize_direction("西南向東北").heading, 45)
        self.assertEqual(normalize_direction("西北向東南").heading, 135)
        self.assertEqual(normalize_direction("東北向西南").heading, 225)
        self.assertEqual(normalize_direction("東南向西北").heading, 315)

    def test_bidirectional(self) -> None:
        for raw in (
            "雙向",
            "南北雙向",
            "東西雙向(區間測速)",
            "多向",
            "50(往北)、60(往南)",
            "南向50北向60",
            "東往西(雙向)",
            "台15線南北雙向",
        ):
            res = normalize_direction(raw)
            self.assertEqual(res.mode, "bidirectional", f"Expected bidirectional for {raw}")
            self.assertIsNone(res.heading)

    def test_address_explicit_compass_fallback(self) -> None:
        res = normalize_direction("大金往烈嶼(區間測速)", "金門大橋5K至0.5K(西向)")
        self.assertEqual(res.mode, "heading")
        self.assertEqual(res.heading, 270)

    def test_never_guess_landmark_only_directions(self) -> None:
        unparseable_cases = [
            "",
            "單向",
            "往下山",
            "往桃園市區方向",
            "往南崁方向",       # must NOT misread '南崁' as '往南'
            "往環南路方向",     # must NOT misread '環南路' as '往南'
            "往榮民南路",       # must NOT misread '榮民南路' as '往南'
            "往環中東路方向",   # must NOT misread '環中東路' as '往東'
            "西濱路上往新豐方向",  # must NOT misread '西濱路' as '往西'
            "三民路上往龜山",
            "往中原大學方向",
            "往高鐵方向(快、慢車道)",
        ]
        for raw in unparseable_cases:
            res = normalize_direction(raw, "桃園市中壢區某路段")
            self.assertEqual(res.mode, "unverified", f"Must NOT guess direction for '{raw}', got {res}")
            self.assertIsNone(res.heading)


class TestCleanerHardRules(unittest.TestCase):
    def test_coordinate_validation(self) -> None:
        self.assertTrue(is_valid_taiwan_coord(25.0330, 121.5654))  # Taipei
        self.assertTrue(is_valid_taiwan_coord(24.4520, 118.3034))  # Kinmen
        self.assertFalse(is_valid_taiwan_coord(0.0, 0.0))
        self.assertFalse(is_valid_taiwan_coord(35.6762, 139.6503))  # Tokyo
        self.assertFalse(is_valid_taiwan_coord(121.5654, 25.0330))  # Swapped lat/lon!

    def test_bad_records_routed_to_review_queue_not_production(self) -> None:
        src = _sample_source()
        records = [
            # Valid highway camera
            RawRecord("國道一號", "", "國道一號南向306.1公里", "國道公路警察局", "四隊", "23.16412", "120.2315", "往南", "110", src),
            # Missing coordinates -> review queue
            RawRecord("臺北市", "信義區", "某路段", "臺北市警局", "", "", "121.56", "往北", "50", src),
            # Suspicious coordinates (swapped lat/lon) -> review queue
            RawRecord("臺北市", "信義區", "某路段", "臺北市警局", "", "121.56", "25.03", "往北", "50", src),
            # Unparseable landmark direction -> review queue
            RawRecord("桃園市", "中壢區", "中山路", "桃園市警局", "", "24.9537", "121.2256", "往桃園車站方向", "50", src),
            # Suspicious speed limit -> review queue
            RawRecord("臺中市", "西屯區", "台灣大道", "臺中市警局", "", "24.1631", "120.6410", "往東", "999", src),
        ]
        cleaned, review = clean_records(records)
        self.assertEqual(len(cleaned), 1)
        self.assertEqual(len(review), 4)
        reasons_flat = [r for item in review for r in item.reasons]
        self.assertIn("missing_coordinates", reasons_flat)
        self.assertIn("suspicious_coordinates", reasons_flat)
        self.assertIn("unparseable_direction", reasons_flat)
        self.assertIn("suspicious_speed_limit", reasons_flat)

    def test_type_classification_and_section_pair(self) -> None:
        self.assertEqual(classify_camera_type("台9線觀音隧道", "南北雙向(區間測速)"), "section")
        self.assertEqual(classify_camera_type("忠孝東路科技執法", "東西雙向"), "tech")
        self.assertEqual(classify_camera_type("中山路一段", "南北雙向兼闖紅燈"), "red_light")
        self.assertEqual(classify_camera_type("國道一號南向306.1公里", "往南"), "fixed")

        src = _sample_source()
        paired = RawRecord(
            city="宜蘭縣", region="南澳鄉", address="台9線觀音隧道北口",
            dept="宜蘭縣警局", branch="蘇澳分局",
            lat_raw="24.433311", lon_raw="121.77481",
            direction_raw="往南(區間測速)", speed_limit_raw="70",
            source=src,
            section_end_lat_raw="24.371000", section_end_lon_raw="121.777500",
            section_end_address="台9線觀音隧道南口",
        )
        cleaned, review = clean_records([paired])
        self.assertEqual(len(review), 0)
        self.assertIsNotNone(cleaned[0].section_end)
        self.assertEqual(cleaned[0].section_end.address, "台9線觀音隧道南口")


class TestDeduplicationHardRules(unittest.TestCase):
    def test_dedup_merges_only_same_pos_same_dir_same_type(self) -> None:
        s1 = _sample_source("moi-npa-7320", "2027-01-01")
        s2 = _sample_source("hpb-13940", "2026-07-22")

        records = [
            # Camera A from source 1 (southbound)
            RawRecord("國道一號", "", "國道一號南向306.1K", "國道警", "", "23.164120", "120.231500", "往南", "110", s1),
            # Camera A duplicate from source 2 (~10m away, same direction, same type -> MUST MERGE)
            RawRecord("國道一號", "", "國道1號南向306.1K", "國道警", "", "23.164190", "120.231520", "北向南", "110", s2),
            # Camera B at SAME position but OPPOSITE direction (northbound -> MUST NOT MERGE)
            RawRecord("國道一號", "", "國道一號北向306.1K", "國道警", "", "23.164125", "120.231505", "往北", "110", s1),
            # Camera C at SAME position & SAME direction, DIFFERENT type (section vs fixed -> MUST NOT MERGE)
            RawRecord("國道一號", "", "國道一號南向306.1K(區間測速)", "國道警", "", "23.164125", "120.231505", "往南", "110", s1),
            # Camera D > 25m away (~500m), same direction & type -> MUST NOT MERGE
            RawRecord("國道一號", "", "國道一號南向306.6K", "國道警", "", "23.159500", "120.231500", "往南", "110", s1),
        ]
        cleaned, review = clean_records(records)
        self.assertEqual(len(review), 0)
        self.assertEqual(len(cleaned), 5)

        deduped, merged_count = deduplicate_cameras(cleaned)
        self.assertEqual(merged_count, 1)
        self.assertEqual(len(deduped), 4)

        # Verify sources list was preserved on the merged record
        merged_cam = next(c for c in deduped if c.type == "fixed" and c.heading == 180 and abs(c.lat - 23.16412) < 0.001)
        source_ids = [s.source_id for s in merged_cam.sources]
        self.assertEqual(source_ids, ["moi-npa-7320", "hpb-13940"])


if __name__ == "__main__":
    unittest.main()
