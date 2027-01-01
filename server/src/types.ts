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

/**
 * Only the single latest location snapshot is held in memory.
 * History tracks are NEVER stored.
 */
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

export type ClientMessage =
  | {
      type: "create_room";
      deviceId: string;
      nickname: string;
      consentLocationShare: boolean;
    }
  | {
      type: "join_room";
      roomCode: string;
      deviceId: string;
      nickname: string;
      consentLocationShare: boolean;
    }
  | {
      type: "join_or_create_room";
      roomCode: string;
      deviceId: string;
      nickname: string;
      consentLocationShare: boolean;
    }
  | {
      type: "location_update";
      lat: number;
      lon: number;
      heading: number | null;
      speedKmh: number | null;
      accuracyM: number | null;
    }
  | {
      type: "pause_sharing";
    }
  | {
      type: "resume_sharing";
    }
  | {
      type: "set_arrived";
      arrived: boolean;
    }
  | {
      type: "preset_message";
      code: PresetMessageCode;
    }
  | {
      type: "set_waypoint";
      waypoint: {
        id: string;
        kind: WaypointKind;
        name: string;
        lat: number;
        lon: number;
      };
    }
  | {
      type: "remove_waypoint";
      id: string;
    }
  | {
      type: "voice_clip";
      mimeType: string;
      audioBase64: string;
      durationMs: number;
    }
  | {
      type: "leave_room";
    }
  | {
      type: "ping";
      ts: number;
    };

export type ServerMessage =
  | {
      type: "room_joined";
      room: RoomPublicSnapshot;
      selfDeviceId: string;
    }
  | {
      type: "room_state";
      room: RoomPublicSnapshot;
    }
  | {
      type: "preset_alert";
      roomCode: string;
      deviceId: string;
      nickname: string;
      code: PresetMessageCode;
      label: string;
      at: number;
    }
  | {
      type: "voice_clip_broadcast";
      roomCode: string;
      deviceId: string;
      nickname: string;
      mimeType: string;
      audioBase64: string;
      durationMs: number;
      at: number;
    }
  | {
      type: "voice_clip_ack";
      roomCode: string;
      deliveredTo: number;
      durationMs: number;
    }
  | {
      type: "room_expired";
      roomCode: string;
    }
  | {
      type: "left_room";
      roomCode: string;
    }
  | {
      type: "pong";
      ts: number;
      serverTime: number;
    }
  | {
      type: "error";
      code:
        | "INVALID_MESSAGE"
        | "CONSENT_REQUIRED"
        | "INVALID_NICKNAME"
        | "INVALID_ROOM_CODE"
        | "ROOM_NOT_FOUND"
        | "ROOM_EXPIRED"
        | "ROOM_FULL"
        | "RATE_LIMITED"
        | "VOICE_CLIP_INVALID"
        | "NOT_IN_ROOM";
      message: string;
    };
