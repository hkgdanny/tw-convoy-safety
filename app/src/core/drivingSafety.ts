export const DEFAULT_SAFETY_LOCK_SPEED_KMH = 25;

export interface DrivingSafetyState {
  locked: boolean;
  speedKmh: number;
  thresholdKmh: number;
  notice: string;
}

/**
 * Hard driving safety rule:
 * When speed exceeds thresholdKmh (default 25 km/h), lock text inputs and complex settings.
 * Leave only large one-tap buttons & voice alerts; prompt passenger operation.
 */
export function evaluateDrivingSafety(
  speedKmh: number,
  thresholdKmh: number = DEFAULT_SAFETY_LOCK_SPEED_KMH
): DrivingSafetyState {
  const safeSpeed = Number.isFinite(speedKmh) && speedKmh > 0 ? speedKmh : 0;
  const locked = safeSpeed >= thresholdKmh;
  return {
    locked,
    speedKmh: safeSpeed,
    thresholdKmh,
    notice: locked
      ? `行車安全模式（>${thresholdKmh} km/h）：已鎖定打字與複雜設定，請由副駕操作或停車後調整`
      : "已停車／低速：可編輯車隊與集合點設定",
  };
}
