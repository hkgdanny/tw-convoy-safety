import type { PresetMessageCode, RoomPublicSnapshot, WaypointKind } from "../types.js";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface ConvoyClientCallbacks {
  onConnectionChange: (state: ConnectionState, detail?: string) => void;
  onRoomUpdate: (room: RoomPublicSnapshot | null) => void;
  onPresetAlert: (alert: { nickname: string; label: string; code: PresetMessageCode; at: number }) => void;
  onVoiceClip?: (clip: { nickname: string; mimeType: string; audioBase64: string; durationMs: number; at: number }) => void;
  onVoiceClipAck?: (ack: { deliveredTo: number; durationMs: number }) => void;
  onRoomExpired: (roomCode: string) => void;
  onError: (code: string, message: string) => void;
}

interface PendingJoinIntent {
  mode: "create" | "join" | "join_or_create";
  roomCode?: string;
  nickname: string;
  consentLocationShare: boolean;
}

const DEVICE_ID_KEY = "tw-convoy-safety:random-device-id";

export function getOrCreateRandomDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_KEY);
    if (existing) return existing;
    const id =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? `dev-${crypto.randomUUID().slice(0, 12)}`
        : `dev-${Math.random().toString(36).slice(2, 14)}`;
    localStorage.setItem(DEVICE_ID_KEY, id);
    return id;
  } catch {
    return `dev-${Math.random().toString(36).slice(2, 14)}`;
  }
}

/**
 * Resilient WebSocket client for convoy rooms:
 *  - Supports ws:// (local dev) and wss:// (HTTPS production)
 *  - Application-level ping/pong heartbeat every 20s
 *  - Exponential backoff auto-reconnect (1s -> 2s -> 4s -> 8s -> max 15s) for highway cell handovers & tunnels
 *  - Auto-rejoins active room upon reconnect
 */
export class ConvoyClient {
  private ws: WebSocket | null = null;
  private readonly deviceId: string;
  private room: RoomPublicSnapshot | null = null;
  private intent: PendingJoinIntent | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private manualDisconnect = false;

  constructor(
    private readonly wsUrl: string,
    private readonly callbacks: ConvoyClientCallbacks,
    deviceId?: string
  ) {
    this.deviceId = deviceId ?? getOrCreateRandomDeviceId();
  }

  getDeviceId(): string {
    return this.deviceId;
  }

  getRoom(): RoomPublicSnapshot | null {
    return this.room;
  }

  createRoom(nickname: string, consentLocationShare: boolean): void {
    this.manualDisconnect = false;
    this.intent = { mode: "create", nickname, consentLocationShare };
    this.ensureConnectedAndSend(() => {
      this.sendRaw({
        type: "create_room",
        deviceId: this.deviceId,
        nickname,
        consentLocationShare,
      });
    });
  }

  joinRoom(roomCode: string, nickname: string, consentLocationShare: boolean): void {
    this.manualDisconnect = false;
    this.intent = { mode: "join", roomCode, nickname, consentLocationShare };
    this.ensureConnectedAndSend(() => {
      this.sendRaw({
        type: "join_room",
        roomCode,
        deviceId: this.deviceId,
        nickname,
        consentLocationShare,
      });
    });
  }

  joinOrCreateRoom(roomCode: string, nickname: string, consentLocationShare: boolean): void {
    this.manualDisconnect = false;
    this.intent = { mode: "join_or_create", roomCode, nickname, consentLocationShare };
    this.ensureConnectedAndSend(() => {
      this.sendRaw({
        type: "join_or_create_room",
        roomCode,
        deviceId: this.deviceId,
        nickname,
        consentLocationShare,
      });
    });
  }

  sendLocation(lat: number, lon: number, heading: number | null, speedKmh: number | null, accuracyM: number | null): void {
    if (!this.room) return;
    this.sendRaw({
      type: "location_update",
      lat,
      lon,
      heading,
      speedKmh,
      accuracyM,
    });
  }

  pauseSharing(): void {
    this.sendRaw({ type: "pause_sharing" });
  }

  resumeSharing(): void {
    this.sendRaw({ type: "resume_sharing" });
  }

  sendPreset(code: PresetMessageCode): void {
    this.sendRaw({ type: "preset_message", code });
  }

  sendVoiceClip(mimeType: string, audioBase64: string, durationMs: number): void {
    if (!this.room) return;
    this.sendRaw({
      type: "voice_clip",
      mimeType,
      audioBase64,
      durationMs,
    });
  }

  setWaypoint(wp: { id: string; kind: WaypointKind; name: string; lat: number; lon: number }): void {
    this.sendRaw({ type: "set_waypoint", waypoint: wp });
  }

  removeWaypoint(id: string): void {
    this.sendRaw({ type: "remove_waypoint", id });
  }

  leaveRoom(): void {
    this.manualDisconnect = true;
    this.intent = null;
    this.clearTimers();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendRaw({ type: "leave_room" });
      this.ws.close();
    }
    this.ws = null;
    this.room = null;
    this.callbacks.onRoomUpdate(null);
    this.callbacks.onConnectionChange("disconnected", "已離開房間");
  }

  private ensureConnectedAndSend(onOpenAction: () => void): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      onOpenAction();
      return;
    }
    this.connect(onOpenAction);
  }

  private connect(onOpenAction?: () => void): void {
    this.clearTimers();
    this.callbacks.onConnectionChange(
      this.reconnectAttempt > 0 ? "reconnecting" : "connecting",
      this.reconnectAttempt > 0 ? `斷線重連中（第 ${this.reconnectAttempt} 次）` : "連線車隊伺服器中..."
    );

    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      this.reconnectAttempt = 0;
      this.callbacks.onConnectionChange("connected", "已連線");
      this.startHeartbeat();
      if (onOpenAction) {
        onOpenAction();
      } else if (this.intent) {
        // Auto-rejoin existing room after tunnel/cell reconnect
        const roomCode = this.room?.roomCode ?? this.intent.roomCode;
        if (roomCode) {
          this.sendRaw({
            type: this.intent.mode === "join_or_create" ? "join_or_create_room" : "join_room",
            roomCode,
            deviceId: this.deviceId,
            nickname: this.intent.nickname,
            consentLocationShare: this.intent.consentLocationShare,
          });
        }
      }
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        switch (msg.type) {
          case "room_joined":
          case "room_state": {
            const room = msg.room as RoomPublicSnapshot;
            this.room = room;
            if (this.intent) {
              this.intent = { ...this.intent, mode: "join", roomCode: room.roomCode };
            }
            this.callbacks.onRoomUpdate(room);
            break;
          }
          case "preset_alert": {
            this.callbacks.onPresetAlert({
              nickname: String(msg.nickname ?? ""),
              label: String(msg.label ?? ""),
              code: msg.code as PresetMessageCode,
              at: Number(msg.at ?? Date.now()),
            });
            break;
          }
          case "voice_clip_broadcast": {
            this.callbacks.onVoiceClip?.({
              nickname: String(msg.nickname ?? ""),
              mimeType: String(msg.mimeType ?? "audio/mp4"),
              audioBase64: String(msg.audioBase64 ?? ""),
              durationMs: Number(msg.durationMs ?? 0),
              at: Number(msg.at ?? Date.now()),
            });
            break;
          }
          case "voice_clip_ack": {
            this.callbacks.onVoiceClipAck?.({
              deliveredTo: Number(msg.deliveredTo ?? 0),
              durationMs: Number(msg.durationMs ?? 0),
            });
            break;
          }
          case "room_expired": {
            const code = String(msg.roomCode ?? "");
            this.room = null;
            this.intent = null;
            this.manualDisconnect = true;
            this.callbacks.onRoomUpdate(null);
            this.callbacks.onRoomExpired(code);
            break;
          }
          case "error": {
            this.callbacks.onError(String(msg.code ?? "ERROR"), String(msg.message ?? "發生錯誤"));
            break;
          }
        }
      } catch {
        // ignore malformed frames
      }
    };

    ws.onclose = () => {
      this.stopHeartbeat();
      if (!this.manualDisconnect && this.intent) {
        this.scheduleReconnect();
      } else {
        this.callbacks.onConnectionChange("disconnected", "已中斷連線");
      }
    };

    ws.onerror = () => {
      // onclose handles backoff reconnect
    };
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = window.setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.sendRaw({ type: "ping", ts: Date.now() });
      }
    }, 20_000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    this.reconnectAttempt += 1;
    const delayMs = Math.min(15_000, 1000 * 2 ** (this.reconnectAttempt - 1));
    this.callbacks.onConnectionChange(
      "reconnecting",
      `連線中斷，${Math.round(delayMs / 1000)} 秒後自動重連...`
    );
    this.reconnectTimer = window.setTimeout(() => {
      this.connect();
    }, delayMs);
  }

  private clearTimers(): void {
    this.stopHeartbeat();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private sendRaw(payload: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }
}
