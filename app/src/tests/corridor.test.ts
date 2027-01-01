import { describe, expect, it } from "vitest";
import { findCamerasInForwardCorridor } from "../core/corridor.js";
import { DEMO_OFF_CORRIDOR_CAMERA, HIGHWAY1_DEMO_ROUTE } from "../core/simulator.js";
import type { GpsFix, SpeedCamera } from "../types.js";

const SOUTHBOUND_301_6K: SpeedCamera = {
  id: "hw1-s-3016",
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

const NORTHBOUND_OPPOSITE_301_5K: SpeedCamera = {
  id: "hw1-n-3015",
  city: "國道一號",
  region: "",
  address: "國道一號北向301.5公里",
  lat: 23.20487,
  lon: 120.23672, // ~19m east (same highway median!), opposite heading 0°
  direction_raw: "往北",
  direction_mode: "heading",
  heading: 0,
  direction_label: "往北 (0°)",
  speed_limit: 110,
  type: "fixed",
  confidence: "high",
};

const CROSS_STREET_EASTBOUND: SpeedCamera = {
  id: "cross-east",
  city: "臺南市",
  region: "麻豆區",
  address: "橫向平面道路東向",
  lat: 23.20419,
  lon: 120.23653,
  direction_raw: "往東",
  direction_mode: "heading",
  heading: 90,
  direction_label: "往東 (90°)",
  speed_limit: 50,
  type: "fixed",
  confidence: "high",
};

const BIDIRECTIONAL_AHEAD: SpeedCamera = {
  id: "bidir-ahead",
  city: "臺南市",
  region: "麻豆區",
  address: "雙向測速點",
  lat: 23.2060,
  lon: 120.23655,
  direction_raw: "南北雙向",
  direction_mode: "bidirectional",
  heading: null,
  direction_label: "南北雙向",
  speed_limit: 70,
  type: "fixed",
  confidence: "medium",
};

const UNVERIFIED_CAM: SpeedCamera = {
  id: "unverified-cam",
  city: "桃園市",
  region: "中壢區",
  address: "未核實方向點",
  lat: 23.2060,
  lon: 120.23653,
  direction_raw: "往市區",
  direction_mode: "unverified",
  heading: null,
  direction_label: "待確認",
  speed_limit: 50,
  type: "fixed",
  confidence: "low",
};

describe("Forward Corridor Anti-False-Positive Algorithm", () => {
  const cameras: SpeedCamera[] = [
    SOUTHBOUND_301_6K,
    NORTHBOUND_OPPOSITE_301_5K,
    DEMO_OFF_CORRIDOR_CAMERA, // ~85m east, same heading 180°
    CROSS_STREET_EASTBOUND,
    UNVERIFIED_CAM,
  ];

  it("alerts ONLY on same-direction ahead camera and rejects opposite-lane, off-corridor, cross-street, and unverified cameras", () => {
    const fix: GpsFix = {
      lat: 23.2087, // ~500m north of 301.6K
      lon: 120.23653,
      heading: 180, // driving southbound
      speedKmh: 108,
      accuracyM: 6,
      timestamp: 1000,
    };

    const matches = findCamerasInForwardCorridor(fix, cameras);
    expect(matches).toHaveLength(1);
    expect(matches[0].camera.id).toBe("hw1-s-3016");
    expect(Math.abs(matches[0].crossTrackM)).toBeLessThan(15);
    expect(matches[0].alongTrackM).toBeGreaterThan(450);
    expect(matches[0].alongTrackM).toBeLessThan(550);
  });

  it("rejects camera after passing it (behind vehicle)", () => {
    const passedFix: GpsFix = {
      lat: 23.2020, // south of 301.6K while still heading south
      lon: 120.23653,
      heading: 180,
      speedKmh: 105,
      accuracyM: 6,
      timestamp: 2000,
    };
    const matches = findCamerasInForwardCorridor(passedFix, cameras);
    expect(matches).toHaveLength(0);
  });

  it("allows bidirectional camera ahead within cross-track limit, but rejects if laterally >40m", () => {
    const fix: GpsFix = {
      lat: 23.2087,
      lon: 120.23653,
      heading: 180,
      speedKmh: 70,
      accuracyM: 6,
      timestamp: 3000,
    };
    const farBidir: SpeedCamera = { ...BIDIRECTIONAL_AHEAD, id: "bidir-far", lon: 120.2374 }; // ~90m east
    const matches = findCamerasInForwardCorridor(fix, [BIDIRECTIONAL_AHEAD, farBidir]);
    expect(matches.map((m) => m.camera.id)).toEqual(["bidir-ahead"]);
  });

  it("verifies full Highway 1 simulated route never false-alerts on opposite-lane or parallel off-corridor camera", () => {
    const matchedIds = new Set<string>();
    for (const step of HIGHWAY1_DEMO_ROUTE) {
      const matches = findCamerasInForwardCorridor(
        {
          lat: step.lat,
          lon: step.lon,
          heading: step.heading,
          speedKmh: step.speedKmh,
          accuracyM: step.accuracyM,
          timestamp: Date.now(),
        },
        cameras
      );
      for (const m of matches) {
        matchedIds.add(m.camera.id);
      }
    }
    expect(Array.from(matchedIds)).toEqual(["hw1-s-3016"]);
  });
});
