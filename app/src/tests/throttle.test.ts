import { describe, expect, it } from "vitest";
import { LocationBroadcastThrottle } from "../core/throttle.js";
import type { GpsFix } from "../types.js";

function makeFix(lat: number, lon: number, speedKmh: number, timestamp: number): GpsFix {
  return { lat, lon, heading: 180, speedKmh, accuracyM: 6, timestamp };
}

describe("Location Broadcast Throttle (25m or 5s; reduced when stationary)", () => {
  it("sends immediately on first fix, throttles <25m/<5s, sends on >=25m or >=5s moving, and slows down when stationary", () => {
    const throttle = new LocationBroadcastThrottle();
    const f0 = makeFix(24.0, 120.7, 60, 10_000);
    expect(throttle.shouldSend(f0)).toBe(true);
    throttle.markSent(f0);

    // 2s later, moved ~5m -> throttled
    const f1 = makeFix(23.99995, 120.7, 60, 12_000);
    expect(throttle.shouldSend(f1)).toBe(false);

    // 2.5s later, moved ~35m (>= 25m) -> MUST send immediately
    const f2 = makeFix(23.99968, 120.7, 60, 12_500);
    expect(throttle.shouldSend(f2)).toBe(true);
    throttle.markSent(f2);

    // 5.1s later, moving slowly (10 km/h) <25m -> MUST send (>= 5s)
    const f3 = makeFix(23.99960, 120.7, 10, 17_600);
    expect(throttle.shouldSend(f3)).toBe(true);
    throttle.markSent(f3);

    // Stationary (0 km/h, 0m moved): at 6s and 15s -> throttled; at 20s -> sent
    expect(throttle.shouldSend(makeFix(23.99960, 120.7, 0, 23_600))).toBe(false);
    expect(throttle.shouldSend(makeFix(23.99960, 120.7, 0, 32_600))).toBe(false);
    expect(throttle.shouldSend(makeFix(23.99960, 120.7, 0, 37_700))).toBe(true);
  });
});
