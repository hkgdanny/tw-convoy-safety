import type { GpsFix, SpeedCamera } from "../types.js";

/**
 * Deterministic National Highway 1 (國道一號南向 300.5K -> 302.1K) simulation route
 * anchored to REAL official cameras from dataset 7320:
 *   - 國道一號南向301.6公里 (23.20419, 120.23653, heading 180°, limit 110) -> SHOULD ALERT
 *   - 國道一號北向301.5公里 (23.20487, 120.23672, heading 0°,   limit 110) -> OPPOSITE LANE, MUST NOT ALERT
 *   - Off-corridor parallel road test camera (~85m east, heading 180°)     -> CROSS-TRACK > 40m, MUST NOT ALERT
 */
export interface SimulatedStep {
  lat: number;
  lon: number;
  heading: number;
  speedKmh: number;
  accuracyM: number;
  label: string;
}

export const HIGHWAY1_DEMO_ROUTE: SimulatedStep[] = [
  { lat: 23.2141, lon: 120.23653, heading: 180, speedKmh: 105, accuracyM: 6, label: "距南向 301.6K 約 1,100m" },
  { lat: 23.2130, lon: 120.23653, heading: 180, speedKmh: 108, accuracyM: 6, label: "距南向 301.6K 約 980m（1000m 提醒）" },
  { lat: 23.2108, lon: 120.23653, heading: 180, speedKmh: 112, accuracyM: 6, label: "距南向 301.6K 約 735m" },
  { lat: 23.2087, lon: 120.23653, heading: 180, speedKmh: 116, accuracyM: 6, label: "距南向 301.6K 約 500m（超速加強提醒；忽略北向對面線與側向偏離點）" },
  { lat: 23.2060, lon: 120.23653, heading: 180, speedKmh: 106, accuracyM: 6, label: "距南向 301.6K 約 200m（200m 提醒）" },
  { lat: 23.2044, lon: 120.23653, heading: 180, speedKmh: 104, accuracyM: 6, label: "通過 301.6K 測速點" },
  { lat: 23.2020, lon: 120.23653, heading: 180, speedKmh: 102, accuracyM: 6, label: "已通過測速點（後方點位不再誤報）" },
];

/** Synthetic off-corridor camera used only in unit tests / demo verification overlay. */
export const DEMO_OFF_CORRIDOR_CAMERA: SpeedCamera = {
  id: "demo-parallel-road",
  city: "臺南市",
  region: "麻豆區",
  address: "平面側車道（橫向偏移約 85m，不應誤報）",
  lat: 23.20419,
  lon: 120.23736, // ~85m east of 120.23653
  direction_raw: "往南",
  direction_mode: "heading",
  heading: 180,
  direction_label: "往南 (180°)",
  speed_limit: 50,
  type: "fixed",
  confidence: "high",
};

export class RouteSimulator {
  private timer: number | null = null;
  private idx = 0;

  isRunning(): boolean {
    return this.timer !== null;
  }

  start(onFix: (fix: GpsFix, stepLabel: string) => void, intervalMs: number = 1400): void {
    this.stop();
    this.idx = 0;
    const emit = () => {
      const step = HIGHWAY1_DEMO_ROUTE[this.idx];
      onFix(
        {
          lat: step.lat,
          lon: step.lon,
          heading: step.heading,
          speedKmh: step.speedKmh,
          accuracyM: step.accuracyM,
          timestamp: Date.now(),
        },
        step.label
      );
      this.idx = (this.idx + 1) % HIGHWAY1_DEMO_ROUTE.length;
    };
    emit();
    this.timer = window.setInterval(emit, intervalMs);
  }

  stop(): void {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
  }
}
