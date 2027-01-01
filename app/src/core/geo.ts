const EARTH_RADIUS_M = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export function haversineDistanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const phi1 = lat1 * DEG_TO_RAD;
  const phi2 = lat2 * DEG_TO_RAD;
  const dPhi = (lat2 - lat1) * DEG_TO_RAD;
  const dLambda = (lon2 - lon1) * DEG_TO_RAD;
  const a =
    Math.sin(dPhi / 2) ** 2 +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

/** Initial compass bearing from point 1 to point 2 in [0, 360). */
export function bearingDeg(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const phi1 = lat1 * DEG_TO_RAD;
  const phi2 = lat2 * DEG_TO_RAD;
  const dLambda = (lon2 - lon1) * DEG_TO_RAD;
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  return ((Math.atan2(y, x) * RAD_TO_DEG) + 360) % 360;
}

/** Smallest angular difference between two headings in [0, 180]. */
export function headingDeltaDeg(h1: number, h2: number): number {
  const diff = Math.abs((((h1 - h2) % 360) + 360) % 360);
  return Math.min(diff, 360 - diff);
}

/**
 * Projects a target point onto the vehicle's forward heading ray using local tangent plane math
 * (accurate to sub-meter precision within 2km).
 *
 * Returns:
 *   - alongTrackM: signed forward distance (+ ahead, - behind)
 *   - crossTrackM: signed perpendicular lateral offset (+ right, - left)
 */
export function projectOntoHeadingRay(
  originLat: number,
  originLon: number,
  headingDegValue: number,
  targetLat: number,
  targetLon: number
): { alongTrackM: number; crossTrackM: number; distanceM: number } {
  const distanceM = haversineDistanceM(originLat, originLon, targetLat, targetLon);
  if (distanceM < 0.01) {
    return { alongTrackM: 0, crossTrackM: 0, distanceM: 0 };
  }
  const bearingToTarget = bearingDeg(originLat, originLon, targetLat, targetLon);
  const relAngleRad = ((bearingToTarget - headingDegValue) * DEG_TO_RAD);
  const alongTrackM = distanceM * Math.cos(relAngleRad);
  const crossTrackM = distanceM * Math.sin(relAngleRad);
  return { alongTrackM, crossTrackM, distanceM };
}

export function formatDistance(meters: number): string {
  if (meters >= 1000) {
    return `${(meters / 1000).toFixed(1)} 公里`;
  }
  return `${Math.round(meters)} 公尺`;
}

export function estimateEtaMinutes(distanceM: number, speedKmh: number | null): number | null {
  const effectiveSpeed = speedKmh && speedKmh >= 10 ? speedKmh : 60;
  if (!Number.isFinite(distanceM) || distanceM < 0) return null;
  return Math.max(1, Math.round((distanceM / 1000 / effectiveSpeed) * 60));
}
