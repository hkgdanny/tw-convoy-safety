import type { CorridorMatch, GpsFix, SpeedCamera } from "../types.js";
import { headingDeltaDeg, projectOntoHeadingRay } from "./geo.js";

export interface CorridorOptions {
  /** Maximum ahead distance to consider (m). Default: 1100m (covers 1000m trigger). */
  maxLookaheadM: number;
  /** Maximum lateral perpendicular offset (cross-track distance, m). Spec: 30–50m, default 40m. */
  maxCrossTrackM: number;
  /** Maximum heading difference between vehicle and camera enforcement heading (deg). Spec: ±35°–45°, default 40°. */
  maxHeadingDeltaDeg: number;
  /** Minimum ahead distance (m) to avoid alerting on cameras already passed. */
  minAheadM: number;
}

export const DEFAULT_CORRIDOR_OPTIONS: CorridorOptions = {
  maxLookaheadM: 1150,
  maxCrossTrackM: 40,
  maxHeadingDeltaDeg: 40,
  minAheadM: 5,
};

/**
 * Forward corridor anti-false-positive matcher.
 * Hard rules simultaneously checked:
 *  1. Ahead distance: minAheadM <= alongTrackM <= maxLookaheadM (never alerts behind vehicle)
 *  2. Cross-track lateral offset: |crossTrackM| <= maxCrossTrackM (30–50m, prevents parallel/elevated/surface false positives)
 *  3. Heading delta: for directional cameras, headingDelta(vehicle, camera) <= maxHeadingDeltaDeg (±35°–45°, prevents opposite-lane alerts)
 *  4. Unverified cameras are NEVER alerted
 */
export function findCamerasInForwardCorridor(
  fix: GpsFix,
  cameras: readonly SpeedCamera[],
  options: Partial<CorridorOptions> = {}
): CorridorMatch[] {
  if (fix.heading === null || !Number.isFinite(fix.heading)) {
    return [];
  }

  const cfg: CorridorOptions = { ...DEFAULT_CORRIDOR_OPTIONS, ...options };
  // Fast bounding-box prefilter (~0.015 deg ≈ 1.6km)
  const latPad = cfg.maxLookaheadM / 111_000 + 0.002;
  const lonPad = cfg.maxLookaheadM / 95_000 + 0.002;

  const matches: CorridorMatch[] = [];

  for (const cam of cameras) {
    if (cam.direction_mode === "unverified") continue;
    if (Math.abs(cam.lat - fix.lat) > latPad || Math.abs(cam.lon - fix.lon) > lonPad) continue;

    // 1. Heading check FIRST for directional cameras (eliminates opposite-lane & cross-street cameras)
    let hDelta: number | null = null;
    if (cam.direction_mode === "heading") {
      if (cam.heading === null) continue;
      hDelta = headingDeltaDeg(fix.heading, cam.heading);
      if (hDelta > cfg.maxHeadingDeltaDeg) {
        continue;
      }
    }

    // 2. Project onto forward heading ray -> check ahead distance AND lateral cross-track offset
    const { alongTrackM, crossTrackM, distanceM } = projectOntoHeadingRay(
      fix.lat,
      fix.lon,
      fix.heading,
      cam.lat,
      cam.lon
    );

    if (alongTrackM < cfg.minAheadM || alongTrackM > cfg.maxLookaheadM) {
      continue;
    }

    if (Math.abs(crossTrackM) > cfg.maxCrossTrackM) {
      continue;
    }

    matches.push({
      camera: cam,
      distanceM,
      alongTrackM,
      crossTrackM,
      headingDeltaDeg: hDelta,
    });
  }

  matches.sort((a, b) => a.alongTrackM - b.alongTrackM);
  return matches;
}
