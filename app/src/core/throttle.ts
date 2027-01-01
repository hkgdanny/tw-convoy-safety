import type { GpsFix } from "../types.js";
import { haversineDistanceM } from "./geo.js";

export interface ThrottleOptions {
  /** Minimum movement distance to trigger an immediate send (m). Spec: 25m. */
  minDistanceM: number;
  /** Minimum time interval while moving (ms). Spec: 5000ms (5s). */
  movingIntervalMs: number;
  /** Reduced broadcast interval while stationary to save battery & data (ms). */
  stationaryIntervalMs: number;
  /** Speed below which vehicle is considered stationary (km/h). */
  stationarySpeedKmh: number;
}

export const DEFAULT_THROTTLE_OPTIONS: ThrottleOptions = {
  minDistanceM: 25,
  movingIntervalMs: 5_000,
  stationaryIntervalMs: 20_000,
  stationarySpeedKmh: 3,
};

/**
 * Location broadcast throttle encoded as a hard rule:
 *  - First fix is sent immediately
 *  - When moving: send if moved >= 25m OR >= 5s elapsed
 *  - When stationary (speed < 3 km/h and moved < 25m): reduce rate to every 20s
 */
export class LocationBroadcastThrottle {
  private lastSentFix: GpsFix | null = null;
  private readonly cfg: ThrottleOptions;

  constructor(options: Partial<ThrottleOptions> = {}) {
    this.cfg = { ...DEFAULT_THROTTLE_OPTIONS, ...options };
  }

  reset(): void {
    this.lastSentFix = null;
  }

  shouldSend(fix: GpsFix): boolean {
    if (!this.lastSentFix) {
      return true;
    }
    const elapsedMs = fix.timestamp - this.lastSentFix.timestamp;
    const movedM = haversineDistanceM(
      this.lastSentFix.lat,
      this.lastSentFix.lon,
      fix.lat,
      fix.lon
    );

    if (movedM >= this.cfg.minDistanceM) {
      return true;
    }

    const isStationary = fix.speedKmh < this.cfg.stationarySpeedKmh;
    if (isStationary) {
      return elapsedMs >= this.cfg.stationaryIntervalMs;
    }

    return elapsedMs >= this.cfg.movingIntervalMs;
  }

  markSent(fix: GpsFix): void {
    this.lastSentFix = fix;
  }
}
