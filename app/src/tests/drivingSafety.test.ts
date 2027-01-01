import { describe, expect, it } from "vitest";
import { DEFAULT_SAFETY_LOCK_SPEED_KMH, evaluateDrivingSafety } from "../core/drivingSafety.js";

describe("Driving Safety Lock", () => {
  it("unlocks inputs when parked or moving slowly and locks above threshold", () => {
    expect(evaluateDrivingSafety(0).locked).toBe(false);
    expect(evaluateDrivingSafety(DEFAULT_SAFETY_LOCK_SPEED_KMH - 1).locked).toBe(false);

    const locked = evaluateDrivingSafety(DEFAULT_SAFETY_LOCK_SPEED_KMH);
    expect(locked.locked).toBe(true);
    expect(locked.notice).toContain("副駕");
  });
});
