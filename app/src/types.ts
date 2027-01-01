export type DirectionMode = "heading" | "bidirectional" | "unverified";
export type CameraType = "fixed" | "section" | "tech" | "red_light";
export type ConfidenceLevel = "high" | "medium" | "low";

export interface SectionEndPoint {
  lat: number;
  lon: number;
  address: string;
}

export interface SpeedCamera {
  id: string;
  city: string;
  region: string;
  address: string;
  lat: number;
  lon: number;
  direction_raw: string;
  direction_mode: DirectionMode;
  heading: number | null;
  direction_label: string;
  speed_limit: number | null;
  type: CameraType;
  confidence: ConfidenceLevel;
  source_ids?: string[];
  section_end?: SectionEndPoint;
}

export interface CameraDatasetMeta {
  version: string;
  updated_at: string;
  updated_date: string;
  total_cameras: number;
  review_queue_count: number;
  type_distribution: Record<string, number>;
  disclaimer: string;
  attribution: {
    government_data: { name: string; license: string; url: string };
    map_data: { name: string; license: string; url: string };
  };
}

export interface CameraDatasetBundle {
  meta: CameraDatasetMeta;
  cameras: SpeedCamera[];
}

export interface GpsFix {
  lat: number;
  lon: number;
  heading: number | null;
  speedKmh: number;
  accuracyM: number;
  timestamp: number;
}

export interface CorridorMatch {
  camera: SpeedCamera;
  distanceM: number;
  alongTrackM: number;
  crossTrackM: number;
  headingDeltaDeg: number | null;
}

export type AlertStage = 1000 | 500 | 200;

export interface ActiveCameraAlert {
  camera: SpeedCamera;
  distanceM: number;
  stage: AlertStage;
  isOverspeed: boolean;
  message: string;
  spokenText: string;
}

export interface SectionSpeedState {
  cameraId: string;
  address: string;
  speedLimit: number | null;
  enteredAt: number;
  totalDistanceM: number;
  remainingDistanceM: number;
  elapsedSec: number;
  averageSpeedKmh: number | null;
  gpsSignalLost: boolean;
  statusMessage: string;
}

export type PresetMessageCode = "at_service_area" | "traffic_jam" | "follow_me" | "arrived";

export const PRESET_MESSAGES: Record<PresetMessageCode, string> = {
  at_service_area: "我到服務區",
  traffic_jam: "塞車",
  follow_me: "跟著我",
  arrived: "已到達",
};

export type WaypointKind = "destination" | "meetup" | "service_area";

export interface Waypoint {
  id: string;
  kind: WaypointKind;
  name: string;
  lat: number;
  lon: number;
  updatedBy: string;
  updatedAt: number;
}

export interface MemberLocation {
  lat: number;
  lon: number;
  heading: number | null;
  speedKmh: number | null;
  accuracyM: number | null;
  updatedAt: number;
}

export interface MemberPublicState {
  deviceId: string;
  nickname: string;
  sharing: boolean;
  arrived: boolean;
  location: MemberLocation | null;
  lastPreset: { code: PresetMessageCode; label: string; at: number } | null;
  lastSeenAt: number;
}

export interface RoomPublicSnapshot {
  roomCode: string;
  createdAt: number;
  expiresAt: number;
  waypoints: Waypoint[];
  members: MemberPublicState[];
}
