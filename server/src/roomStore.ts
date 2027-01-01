import { randomInt } from "node:crypto";
import type {
  MemberLocation,
  MemberPublicState,
  PresetMessageCode,
  RoomPublicSnapshot,
  Waypoint,
  WaypointKind,
} from "./types.js";
import { PRESET_MESSAGES } from "./types.js";

interface InternalMember {
  deviceId: string;
  nickname: string;
  sharing: boolean;
  arrived: boolean;
  /** Pure in-memory single latest position only; NEVER a historical track array. */
  location: MemberLocation | null;
  lastPreset: { code: PresetMessageCode; label: string; at: number } | null;
  lastSeenAt: number;
}

interface InternalRoom {
  roomCode: string;
  createdAt: number;
  expiresAt: number;
  waypoints: Map<string, Waypoint>;
  members: Map<string, InternalMember>;
}

const ROOM_CODE_RE = /^\d{6}$/;

export function sanitizeNickname(raw: string): string | null {
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (trimmed.length < 1 || trimmed.length > 24) return null;
  return trimmed;
}

export function isValidRoomCode(code: string): boolean {
  return ROOM_CODE_RE.test(code);
}

export function isValidLatLon(lat: number, lon: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

/**
 * Pure in-memory convoy room registry.
 * Hard rules enforced here:
 *  - No persistent storage / no location history
 *  - Room auto-expires at `expiresAt`; expired room + all member locations are purged immediately
 *  - Pause sharing or leave immediately deletes that member's location from memory
 */
export class RoomStore {
  private readonly rooms = new Map<string, InternalRoom>();

  constructor(
    private readonly roomTtlMs: number,
    private readonly maxRoomMembers: number = 30,
    private readonly nowFn: () => number = () => Date.now()
  ) {}

  private generateUniqueCode(): string {
    for (let i = 0; i < 50; i++) {
      const code = String(randomInt(100_000, 1_000_000));
      if (!this.rooms.has(code)) return code;
    }
    throw new Error("Unable to allocate unique 6-digit room code");
  }

  private toPublicSnapshot(room: InternalRoom): RoomPublicSnapshot {
    const members: MemberPublicState[] = [];
    for (const m of room.members.values()) {
      members.push({
        deviceId: m.deviceId,
        nickname: m.nickname,
        sharing: m.sharing,
        arrived: m.arrived,
        // Hard privacy guard: never emit coordinates when sharing is paused
        location: m.sharing ? m.location : null,
        lastPreset: m.lastPreset,
        lastSeenAt: m.lastSeenAt,
      });
    }
    return {
      roomCode: room.roomCode,
      createdAt: room.createdAt,
      expiresAt: room.expiresAt,
      waypoints: Array.from(room.waypoints.values()),
      members,
    };
  }

  /** Returns null and deletes room immediately if expired. */
  private getActiveRoom(roomCode: string): { room: InternalRoom | null; expired: boolean } {
    const room = this.rooms.get(roomCode);
    if (!room) return { room: null, expired: false };
    if (this.nowFn() >= room.expiresAt) {
      room.members.clear();
      room.waypoints.clear();
      this.rooms.delete(roomCode);
      return { room: null, expired: true };
    }
    return { room, expired: false };
  }

  createRoom(deviceId: string, nickname: string): RoomPublicSnapshot {
    const now = this.nowFn();
    const roomCode = this.generateUniqueCode();
    const room: InternalRoom = {
      roomCode,
      createdAt: now,
      expiresAt: now + this.roomTtlMs,
      waypoints: new Map(),
      members: new Map(),
    };
    room.members.set(deviceId, {
      deviceId,
      nickname,
      sharing: true,
      arrived: false,
      location: null,
      lastPreset: null,
      lastSeenAt: now,
    });
    this.rooms.set(roomCode, room);
    return this.toPublicSnapshot(room);
  }

  joinRoom(
    roomCode: string,
    deviceId: string,
    nickname: string
  ): { ok: true; room: RoomPublicSnapshot } | { ok: false; reason: "ROOM_NOT_FOUND" | "ROOM_EXPIRED" | "ROOM_FULL" } {
    const { room, expired } = this.getActiveRoom(roomCode);
    if (expired) return { ok: false, reason: "ROOM_EXPIRED" };
    if (!room) return { ok: false, reason: "ROOM_NOT_FOUND" };

    if (!room.members.has(deviceId) && room.members.size >= this.maxRoomMembers) {
      return { ok: false, reason: "ROOM_FULL" };
    }

    const now = this.nowFn();
    const existing = room.members.get(deviceId);
    room.members.set(deviceId, {
      deviceId,
      nickname,
      sharing: true,
      arrived: existing?.arrived ?? false,
      location: existing?.location ?? null,
      lastPreset: existing?.lastPreset ?? null,
      lastSeenAt: now,
    });
    return { ok: true, room: this.toPublicSnapshot(room) };
  }

  /**
   * Single-group convenience mode: joins the specified 6-digit room if active,
   * or creates it fresh with standard TTL expiry if not yet created / expired.
   */
  joinOrCreateRoom(
    roomCode: string,
    deviceId: string,
    nickname: string
  ): { ok: true; room: RoomPublicSnapshot } | { ok: false; reason: "ROOM_FULL" } {
    const existing = this.joinRoom(roomCode, deviceId, nickname);
    if (existing.ok) return existing;
    if (existing.reason === "ROOM_FULL") return { ok: false, reason: "ROOM_FULL" };

    const now = this.nowFn();
    const room: InternalRoom = {
      roomCode,
      createdAt: now,
      expiresAt: now + this.roomTtlMs,
      waypoints: new Map(),
      members: new Map(),
    };
    room.members.set(deviceId, {
      deviceId,
      nickname,
      sharing: true,
      arrived: false,
      location: null,
      lastPreset: null,
      lastSeenAt: now,
    });
    this.rooms.set(roomCode, room);
    return { ok: true, room: this.toPublicSnapshot(room) };
  }

  updateLocation(
    roomCode: string,
    deviceId: string,
    loc: Omit<MemberLocation, "updatedAt">
  ): { ok: true; room: RoomPublicSnapshot } | { ok: false; expired: boolean } {
    const { room, expired } = this.getActiveRoom(roomCode);
    if (!room) return { ok: false, expired };
    const member = room.members.get(deviceId);
    if (!member) return { ok: false, expired: false };

    const now = this.nowFn();
    member.lastSeenAt = now;
    if (!member.sharing) {
      // Hard rule: ignore coordinates while paused
      member.location = null;
      return { ok: true, room: this.toPublicSnapshot(room) };
    }
    member.location = {
      lat: loc.lat,
      lon: loc.lon,
      heading: loc.heading,
      speedKmh: loc.speedKmh,
      accuracyM: loc.accuracyM,
      updatedAt: now,
    };
    return { ok: true, room: this.toPublicSnapshot(room) };
  }

  setSharing(
    roomCode: string,
    deviceId: string,
    sharing: boolean
  ): { ok: true; room: RoomPublicSnapshot } | { ok: false; expired: boolean } {
    const { room, expired } = this.getActiveRoom(roomCode);
    if (!room) return { ok: false, expired };
    const member = room.members.get(deviceId);
    if (!member) return { ok: false, expired: false };

    member.sharing = sharing;
    member.lastSeenAt = this.nowFn();
    if (!sharing) {
      // Hard privacy rule: immediately purge coordinates from memory on pause
      member.location = null;
    }
    return { ok: true, room: this.toPublicSnapshot(room) };
  }

  setArrived(
    roomCode: string,
    deviceId: string,
    arrived: boolean
  ): { ok: true; room: RoomPublicSnapshot } | { ok: false; expired: boolean } {
    const { room, expired } = this.getActiveRoom(roomCode);
    if (!room) return { ok: false, expired };
    const member = room.members.get(deviceId);
    if (!member) return { ok: false, expired: false };

    member.arrived = arrived;
    member.lastSeenAt = this.nowFn();
    return { ok: true, room: this.toPublicSnapshot(room) };
  }

  setPresetMessage(
    roomCode: string,
    deviceId: string,
    code: PresetMessageCode
  ): { ok: true; room: RoomPublicSnapshot; label: string; nickname: string; at: number } | { ok: false; expired: boolean } {
    const { room, expired } = this.getActiveRoom(roomCode);
    if (!room) return { ok: false, expired };
    const member = room.members.get(deviceId);
    if (!member) return { ok: false, expired: false };

    const now = this.nowFn();
    const label = PRESET_MESSAGES[code];
    member.lastPreset = { code, label, at: now };
    member.lastSeenAt = now;
    if (code === "arrived") {
      member.arrived = true;
    }
    return { ok: true, room: this.toPublicSnapshot(room), label, nickname: member.nickname, at: now };
  }

  setWaypoint(
    roomCode: string,
    deviceId: string,
    wp: { id: string; kind: WaypointKind; name: string; lat: number; lon: number }
  ): { ok: true; room: RoomPublicSnapshot } | { ok: false; expired: boolean } {
    const { room, expired } = this.getActiveRoom(roomCode);
    if (!room) return { ok: false, expired };
    const member = room.members.get(deviceId);
    if (!member) return { ok: false, expired: false };

    const name = wp.name.trim().slice(0, 48);
    if (!name || !isValidLatLon(wp.lat, wp.lon)) return { ok: false, expired: false };

    // Limit to max 10 waypoints per room to keep memory bounded
    if (!room.waypoints.has(wp.id) && room.waypoints.size >= 10) {
      const oldestKey = room.waypoints.keys().next().value;
      if (oldestKey) room.waypoints.delete(oldestKey);
    }

    room.waypoints.set(wp.id, {
      id: wp.id.slice(0, 32),
      kind: wp.kind,
      name,
      lat: wp.lat,
      lon: wp.lon,
      updatedBy: member.nickname,
      updatedAt: this.nowFn(),
    });
    return { ok: true, room: this.toPublicSnapshot(room) };
  }

  removeWaypoint(
    roomCode: string,
    id: string
  ): { ok: true; room: RoomPublicSnapshot } | { ok: false; expired: boolean } {
    const { room, expired } = this.getActiveRoom(roomCode);
    if (!room) return { ok: false, expired };
    room.waypoints.delete(id);
    return { ok: true, room: this.toPublicSnapshot(room) };
  }

  getMemberNickname(
    roomCode: string,
    deviceId: string
  ): { ok: true; nickname: string } | { ok: false; expired: boolean } {
    const { room, expired } = this.getActiveRoom(roomCode);
    if (!room) return { ok: false, expired };
    const member = room.members.get(deviceId);
    if (!member) return { ok: false, expired: false };
    member.lastSeenAt = this.nowFn();
    return { ok: true, nickname: member.nickname };
  }

  leaveRoom(roomCode: string, deviceId: string): RoomPublicSnapshot | null {
    const { room } = this.getActiveRoom(roomCode);
    if (!room) return null;
    // Immediately purge member and their coordinates from memory
    room.members.delete(deviceId);
    return this.toPublicSnapshot(room);
  }

  /** Sweep and immediately purge all expired rooms & locations from memory. */
  sweepExpiredRooms(): string[] {
    const now = this.nowFn();
    const expiredCodes: string[] = [];
    for (const [code, room] of this.rooms.entries()) {
      if (now >= room.expiresAt) {
        room.members.clear();
        room.waypoints.clear();
        this.rooms.delete(code);
        expiredCodes.push(code);
      }
    }
    return expiredCodes;
  }

  /** Diagnostic metrics (never exposes room codes or user locations). */
  getStats(): { activeRooms: number; activeMembers: number; activeLocations: number } {
    let activeMembers = 0;
    let activeLocations = 0;
    for (const room of this.rooms.values()) {
      activeMembers += room.members.size;
      for (const m of room.members.values()) {
        if (m.location !== null) activeLocations += 1;
      }
    }
    return {
      activeRooms: this.rooms.size,
      activeMembers,
      activeLocations,
    };
  }

  /** Used in tests to assert room and location deletion in memory. */
  hasRoom(roomCode: string): boolean {
    return this.rooms.has(roomCode);
  }
}
