import type {
  ActiveCameraAlert,
  AlertStage,
  CameraType,
  CorridorMatch,
  GpsFix,
  SectionSpeedState,
  SpeedCamera,
} from "../types.js";
import { findCamerasInForwardCorridor, type CorridorOptions } from "./corridor.js";
import { haversineDistanceM } from "./geo.js";

const ALERT_STAGES: readonly AlertStage[] = [1000, 500, 200];
const STAGE_TRIGGER_BUFFER_M = 45;
const SECTION_ENTRY_RADIUS_M = 55;
const SECTION_EXIT_RADIUS_M = 65;
const GPS_STALE_TUNNEL_MS = 12_000;
const GPS_POOR_ACCURACY_M = 150;

export function cameraTypeLabel(type: CameraType): string {
  switch (type) {
    case "fixed":
      return "固定測速";
    case "section":
      return "區間測速";
    case "tech":
      return "科技執法";
    case "red_light":
      return "闖紅燈與測速";
  }
}

export interface AlertEvaluationResult {
  corridorMatches: CorridorMatch[];
  primaryAlert: ActiveCameraAlert | null;
  newlyTriggeredAlert: ActiveCameraAlert | null;
  sectionState: SectionSpeedState | null;
}

interface ActiveSectionTracker {
  camera: SpeedCamera;
  enteredAt: number;
  totalDistanceM: number;
  lastValidFixAt: number;
}

export class SafetyAlertEngine {
  /** Maps cameraId -> set of stages already spoken during this approach. */
  private readonly spokenStages = new Map<string, Set<AlertStage>>();
  private activeSection: ActiveSectionTracker | null = null;

  reset(): void {
    this.spokenStages.clear();
    this.activeSection = null;
  }

  evaluate(
    fix: GpsFix,
    cameras: readonly SpeedCamera[],
    corridorOptions?: Partial<CorridorOptions>,
    gpsSignalLostFlag: boolean = false
  ): AlertEvaluationResult {
    const matches = findCamerasInForwardCorridor(fix, cameras, corridorOptions);

    // Clean up spoken history for cameras no longer near us (>1400m)
    const activeIds = new Set(matches.map((m) => m.camera.id));
    for (const camId of this.spokenStages.keys()) {
      if (!activeIds.has(camId)) {
        this.spokenStages.delete(camId);
      }
    }

    let primaryAlert: ActiveCameraAlert | null = null;
    let newlyTriggeredAlert: ActiveCameraAlert | null = null;

    if (matches.length > 0) {
      const nearest = matches[0];
      const stage = this.resolveStage(nearest.alongTrackM);
      if (stage !== null) {
        const alert = this.buildAlert(nearest.camera, nearest.alongTrackM, stage, fix.speedKmh);
        primaryAlert = alert;

        let triggered = this.spokenStages.get(nearest.camera.id);
        if (!triggered) {
          triggered = new Set<AlertStage>();
          this.spokenStages.set(nearest.camera.id, triggered);
        }
        if (!triggered.has(stage)) {
          triggered.add(stage);
          newlyTriggeredAlert = alert;
        }
      }
    }

    const sectionState = this.evaluateSectionSpeed(fix, cameras, gpsSignalLostFlag);

    return {
      corridorMatches: matches,
      primaryAlert,
      newlyTriggeredAlert,
      sectionState,
    };
  }

  /**
   * Handle tunnel / GPS blackout while inside a paired section-speed zone.
   * Hard rule: Never compute bogus average speeds when GPS signal is lost.
   */
  markGpsSignalLost(nowMs: number = Date.now()): SectionSpeedState | null {
    if (!this.activeSection) return null;
    const elapsedSec = Math.max(0, (nowMs - this.activeSection.enteredAt) / 1000);
    return {
      cameraId: this.activeSection.camera.id,
      address: this.activeSection.camera.address,
      speedLimit: this.activeSection.camera.speed_limit,
      enteredAt: this.activeSection.enteredAt,
      totalDistanceM: this.activeSection.totalDistanceM,
      remainingDistanceM: this.activeSection.totalDistanceM,
      elapsedSec,
      averageSpeedKmh: null,
      gpsSignalLost: true,
      statusMessage: "訊號遺失，暫停計算均速",
    };
  }

  private resolveStage(alongTrackM: number): AlertStage | null {
    // Check tightest stage first (200 -> 500 -> 1000)
    if (alongTrackM <= 200 + STAGE_TRIGGER_BUFFER_M) return 200;
    if (alongTrackM <= 500 + STAGE_TRIGGER_BUFFER_M) return 500;
    if (alongTrackM <= 1000 + STAGE_TRIGGER_BUFFER_M) return 1000;
    return null;
  }

  private buildAlert(
    camera: SpeedCamera,
    alongTrackM: number,
    stage: AlertStage,
    speedKmh: number
  ): ActiveCameraAlert {
    const label = cameraTypeLabel(camera.type);
    const limit = camera.speed_limit;
    const isOverspeed = limit !== null && speedKmh > limit;
    const distRounded = Math.max(10, Math.round(alongTrackM / 10) * 10);
    const limitText = limit !== null ? `速限 ${limit} 公里` : "請注意現場速限";

    const sectionNote =
      camera.type === "section" && !camera.section_end ? "（單點提示）" : "";

    const message = isOverspeed
      ? `注意減速！前方 ${distRounded} 公尺 ${label}${sectionNote}，${limitText}`
      : `前方 ${distRounded} 公尺 ${label}${sectionNote}，${limitText}`;

    const spokenText = isOverspeed
      ? `注意超速，請減速！前方 ${stage} 公尺${label}，${limitText}`
      : `前方 ${stage} 公尺${label}，${limitText}`;

    return {
      camera,
      distanceM: alongTrackM,
      stage,
      isOverspeed,
      message,
      spokenText,
    };
  }

  /**
   * Section speed fault-tolerant state machine:
   *  - ONLY enters average-speed calculation when official camera record has explicit `section_end` paired coordinates.
   *  - Single-point section cameras are handled purely as standard ahead alerts above.
   *  - Tunnel / poor-accuracy / stale GPS immediately displays "訊號遺失，暫停計算均速" with averageSpeedKmh = null.
   */
  private evaluateSectionSpeed(
    fix: GpsFix,
    cameras: readonly SpeedCamera[],
    gpsSignalLostFlag: boolean
  ): SectionSpeedState | null {
    // Check if entering a paired section-speed start point
    if (!this.activeSection) {
      for (const cam of cameras) {
        if (cam.type !== "section" || !cam.section_end) continue;
        const distToStart = haversineDistanceM(fix.lat, fix.lon, cam.lat, cam.lon);
        if (distToStart <= SECTION_ENTRY_RADIUS_M) {
          const totalDistanceM = haversineDistanceM(
            cam.lat,
            cam.lon,
            cam.section_end.lat,
            cam.section_end.lon
          );
          if (totalDistanceM >= 150) {
            this.activeSection = {
              camera: cam,
              enteredAt: fix.timestamp,
              totalDistanceM,
              lastValidFixAt: fix.timestamp,
            };
            break;
          }
        }
      }
    }

    if (!this.activeSection) return null;

    const sec = this.activeSection;
    const end = sec.camera.section_end!;
    const elapsedSec = Math.max(0, (fix.timestamp - sec.enteredAt) / 1000);
    const gapMs = fix.timestamp - sec.lastValidFixAt;

    const isSignalLost =
      gpsSignalLostFlag ||
      fix.accuracyM > GPS_POOR_ACCURACY_M ||
      gapMs > GPS_STALE_TUNNEL_MS;

    if (isSignalLost) {
      return {
        cameraId: sec.camera.id,
        address: sec.camera.address,
        speedLimit: sec.camera.speed_limit,
        enteredAt: sec.enteredAt,
        totalDistanceM: sec.totalDistanceM,
        remainingDistanceM: haversineDistanceM(fix.lat, fix.lon, end.lat, end.lon),
        elapsedSec,
        averageSpeedKmh: null,
        gpsSignalLost: true,
        statusMessage: "訊號遺失，暫停計算均速",
      };
    }

    sec.lastValidFixAt = fix.timestamp;
    const remainingDistanceM = haversineDistanceM(fix.lat, fix.lon, end.lat, end.lon);

    // Exited section
    if (remainingDistanceM <= SECTION_EXIT_RADIUS_M && elapsedSec > 3) {
      this.activeSection = null;
      return null;
    }

    const coveredM = Math.max(0, sec.totalDistanceM - remainingDistanceM);
    // Avoid unrealistic spikes in the first 3 seconds or <50m covered
    let averageSpeedKmh: number | null = null;
    if (elapsedSec >= 3 && coveredM >= 50) {
      const avg = (coveredM / elapsedSec) * 3.6;
      if (Number.isFinite(avg) && avg >= 0 && avg <= 250) {
        averageSpeedKmh = Math.round(avg * 10) / 10;
      }
    }

    return {
      cameraId: sec.camera.id,
      address: sec.camera.address,
      speedLimit: sec.camera.speed_limit,
      enteredAt: sec.enteredAt,
      totalDistanceM: sec.totalDistanceM,
      remainingDistanceM,
      elapsedSec,
      averageSpeedKmh,
      gpsSignalLost: false,
      statusMessage:
        averageSpeedKmh !== null
          ? `區間均速 ${averageSpeedKmh} km/h，剩餘 ${Math.round(remainingDistanceM)} 公尺`
          : `已進入區間測速，剩餘 ${Math.round(remainingDistanceM)} 公尺`,
    };
  }
}

export { ALERT_STAGES };
