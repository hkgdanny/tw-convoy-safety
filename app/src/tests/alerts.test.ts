import { describe, expect, it } from "vitest";
import { SafetyAlertEngine } from "../core/alerts.js";
import type { GpsFix, SpeedCamera } from "../types.js";

const FIXED_CAM: SpeedCamera = {
  id: "cam-fixed-1",
  city: "國道一號",
  region: "",
  address: "國道一號南向301.6公里",
  lat: 23.20419,
  lon: 120.23653,
  direction_raw: "往南",
  direction_mode: "heading",
  heading: 180,
  direction_label: "往南 (180°)",
  speed_limit: 110,
  type: "fixed",
  confidence: "high",
};

const SINGLE_POINT_SECTION_CAM: SpeedCamera = {
  id: "cam-sec-single",
  city: "宜蘭縣",
  region: "南澳鄉",
  address: "台9線觀音隧道(單點資料)",
  lat: 24.43331,
  lon: 121.77481,
  direction_raw: "往南(區間測速)",
  direction_mode: "heading",
  heading: 180,
  direction_label: "往南 (180°)",
  speed_limit: 70,
  type: "section",
  confidence: "high",
};

const PAIRED_SECTION_CAM: SpeedCamera = {
  ...SINGLE_POINT_SECTION_CAM,
  id: "cam-sec-paired",
  address: "台9線觀音隧道起點",
  section_end: {
    lat: 24.41531, // ~2000m south
    lon: 121.77481,
    address: "台9線觀音隧道終點",
  },
};

describe("Safety Alert Engine (1000m/500m/200m, Overspeed & Section-Speed Fault Tolerance)", () => {
  it("triggers 1000m, 500m, 200m once per stage and escalates when overspeeding", () => {
    const engine = new SafetyAlertEngine();
    const cams = [FIXED_CAM];

    // ~980m ahead, within speed limit (105 <= 110)
    const r1 = engine.evaluate(
      { lat: 23.2130, lon: 120.23653, heading: 180, speedKmh: 105, accuracyM: 5, timestamp: 1000 },
      cams
    );
    expect(r1.newlyTriggeredAlert?.stage).toBe(1000);
    expect(r1.newlyTriggeredAlert?.isOverspeed).toBe(false);

    // Same 1000m stage (~940m ahead) -> must NOT re-trigger voice spam
    const r1b = engine.evaluate(
      { lat: 23.2126, lon: 120.23653, heading: 180, speedKmh: 105, accuracyM: 5, timestamp: 2000 },
      cams
    );
    expect(r1b.newlyTriggeredAlert).toBeNull();
    expect(r1b.primaryAlert?.stage).toBe(1000);

    // ~500m ahead, OVERSPEED (122 > 110) -> triggers 500m with overspeed escalation
    const r2 = engine.evaluate(
      { lat: 23.2087, lon: 120.23653, heading: 180, speedKmh: 122, accuracyM: 5, timestamp: 3000 },
      cams
    );
    expect(r2.newlyTriggeredAlert?.stage).toBe(500);
    expect(r2.newlyTriggeredAlert?.isOverspeed).toBe(true);
    expect(r2.newlyTriggeredAlert?.spokenText).toContain("注意超速");

    // ~200m ahead -> triggers 200m stage
    const r3 = engine.evaluate(
      { lat: 23.2060, lon: 120.23653, heading: 180, speedKmh: 108, accuracyM: 5, timestamp: 4000 },
      cams
    );
    expect(r3.newlyTriggeredAlert?.stage).toBe(200);
  });

  it("treats single-point section camera as ahead reminder only (no bogus average speed)", () => {
    const engine = new SafetyAlertEngine();
    const res = engine.evaluate(
      { lat: 24.43331, lon: 121.77481, heading: 180, speedKmh: 65, accuracyM: 5, timestamp: 10_000 },
      [SINGLE_POINT_SECTION_CAM]
    );
    expect(res.sectionState).toBeNull();
  });

  it("computes average speed for paired section-speed camera and pauses cleanly on tunnel GPS loss", () => {
    const engine = new SafetyAlertEngine();
    const cams = [PAIRED_SECTION_CAM];

    // Enter paired section start
    const entryFix: GpsFix = {
      lat: 24.43331,
      lon: 121.77481,
      heading: 180,
      speedKmh: 68,
      accuracyM: 8,
      timestamp: 10_000,
    };
    const rEnter = engine.evaluate(entryFix, cams);
    expect(rEnter.sectionState).not.toBeNull();
    expect(rEnter.sectionState?.gpsSignalLost).toBe(false);

    // 10s later, traveled ~200m (~72 km/h)
    const midFix: GpsFix = {
      lat: 24.43151,
      lon: 121.77481,
      heading: 180,
      speedKmh: 70,
      accuracyM: 8,
      timestamp: 20_000,
    };
    const rMid = engine.evaluate(midFix, cams);
    expect(rMid.sectionState?.gpsSignalLost).toBe(false);
    expect(rMid.sectionState?.averageSpeedKmh).toBeGreaterThan(60);
    expect(rMid.sectionState?.averageSpeedKmh).toBeLessThan(85);

    // Tunnel GPS loss (accuracy drops to 250m or stale >12s) -> MUST pause average speed!
    const tunnelLostFix: GpsFix = {
      lat: 24.4250,
      lon: 121.77481,
      heading: 180,
      speedKmh: 70,
      accuracyM: 250,
      timestamp: 36_000,
    };
    const rTunnel = engine.evaluate(tunnelLostFix, cams);
    expect(rTunnel.sectionState?.gpsSignalLost).toBe(true);
    expect(rTunnel.sectionState?.averageSpeedKmh).toBeNull();
    expect(rTunnel.sectionState?.statusMessage).toBe("訊號遺失，暫停計算均速");
  });
});
