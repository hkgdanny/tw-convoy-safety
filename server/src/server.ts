import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import type { ServerConfig } from "./config.js";
import { JoinRateLimiter } from "./rateLimiter.js";
import { isValidLatLon, isValidRoomCode, RoomStore, sanitizeNickname } from "./roomStore.js";
import { PRESET_MESSAGES, type ClientMessage, type PresetMessageCode, type ServerMessage } from "./types.js";

interface SocketSession {
  ws: WebSocket;
  clientIp: string;
  roomCode: string | null;
  deviceId: string | null;
  isAlive: boolean;
  lastVoiceClipAt: number;
}

const ALLOWED_VOICE_MIME_PREFIXES = [
  "audio/mp4",
  "audio/aac",
  "audio/x-m4a",
  "audio/webm",
  "audio/ogg",
  "audio/mpeg",
  "audio/wav",
  "video/mp4",
];
const MAX_VOICE_BASE64_CHARS = 800_000; // ~600 KB raw compressed audio (covers iPhone AAC up to 15s)
const MIN_VOICE_DURATION_MS = 250;
const MAX_VOICE_DURATION_MS = 18_000;
const VOICE_COOLDOWN_MS = 800;

export function isValidVoiceMimeType(mimeType: string): boolean {
  const lower = mimeType.trim().toLowerCase();
  return ALLOWED_VOICE_MIME_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(`${prefix};`));
}

export interface ConvoyServerHandle {
  httpServer: http.Server;
  wss: WebSocketServer;
  store: RoomStore;
  port: number;
  close: () => Promise<void>;
}

function sendJson(ws: WebSocket, msg: ServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

export function createConvoyServer(config: ServerConfig): ConvoyServerHandle {
  const store = new RoomStore(config.roomTtlMs, config.maxRoomMembers);
  const rateLimiter = new JoinRateLimiter(config.joinRateLimitMax, config.joinRateLimitWindowMs);

  const sessions = new Set<SocketSession>();
  const roomSockets = new Map<string, Set<SocketSession>>();

  function attachToRoom(session: SocketSession, roomCode: string, deviceId: string): void {
    if (session.roomCode && session.roomCode !== roomCode) {
      detachFromRoom(session, true);
    }
    session.roomCode = roomCode;
    session.deviceId = deviceId;
    let set = roomSockets.get(roomCode);
    if (!set) {
      set = new Set();
      roomSockets.set(roomCode, set);
    }
    set.add(session);
  }

  function detachFromRoom(session: SocketSession, notifyPeers: boolean): void {
    const oldCode = session.roomCode;
    const oldDevice = session.deviceId;
    session.roomCode = null;
    session.deviceId = null;

    if (!oldCode) return;
    const set = roomSockets.get(oldCode);
    if (set) {
      set.delete(session);
      if (set.size === 0) roomSockets.delete(oldCode);
    }
    if (oldDevice) {
      const updated = store.leaveRoom(oldCode, oldDevice);
      if (notifyPeers && updated) {
        broadcastToRoom(oldCode, { type: "room_state", room: updated });
      }
    }
  }

  function broadcastToRoom(roomCode: string, msg: ServerMessage, excludeSession?: SocketSession): number {
    const set = roomSockets.get(roomCode);
    if (!set) return 0;
    const payload = JSON.stringify(msg);
    let sent = 0;
    for (const s of set) {
      if (excludeSession && s === excludeSession) continue;
      if (s.ws.readyState === WebSocket.OPEN) {
        s.ws.send(payload);
        sent += 1;
      }
    }
    return sent;
  }

  function expireRoomSockets(roomCode: string): void {
    const set = roomSockets.get(roomCode);
    if (!set) return;
    for (const s of set) {
      sendJson(s.ws, { type: "room_expired", roomCode });
      s.roomCode = null;
      s.deviceId = null;
    }
    roomSockets.delete(roomCode);
  }

  const httpServer = http.createServer((req, res) => {
    if (req.url === "/" || req.url === "/health") {
      const stats = store.getStats();
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(
        JSON.stringify({
          status: "ok",
          service: "tw-convoy-safety-ws",
          storage: "memory-only",
          roomTtlMs: config.roomTtlMs,
          activeRooms: stats.activeRooms,
          activeMembers: stats.activeMembers,
        })
      );
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not Found" }));
  });

  const wss = new WebSocketServer({ server: httpServer, maxPayload: 1024 * 1024 });

  wss.on("connection", (ws, req) => {
    const forwardedFor = req.headers["x-forwarded-for"];
    const clientIp =
      typeof forwardedFor === "string"
        ? forwardedFor.split(",")[0].trim()
        : req.socket.remoteAddress || "unknown";

    const session: SocketSession = {
      ws,
      clientIp,
      roomCode: null,
      deviceId: null,
      isAlive: true,
      lastVoiceClipAt: 0,
    };
    sessions.add(session);

    ws.on("pong", () => {
      session.isAlive = true;
    });

    ws.on("message", (raw) => {
      session.isAlive = true;
      let msg: ClientMessage;
      try {
        msg = JSON.parse(raw.toString("utf8")) as ClientMessage;
      } catch {
        sendJson(ws, { type: "error", code: "INVALID_MESSAGE", message: "無效的 JSON 訊息格式" });
        return;
      }

      if (!msg || typeof msg.type !== "string") {
        sendJson(ws, { type: "error", code: "INVALID_MESSAGE", message: "缺少訊息類型" });
        return;
      }

      switch (msg.type) {
        case "ping": {
          sendJson(ws, { type: "pong", ts: Number(msg.ts) || Date.now(), serverTime: Date.now() });
          return;
        }

        case "create_room": {
          if (!rateLimiter.allow(session.clientIp)) {
            sendJson(ws, { type: "error", code: "RATE_LIMITED", message: "操作過於頻繁，請稍後再試" });
            return;
          }
          if (msg.consentLocationShare !== true) {
            sendJson(ws, { type: "error", code: "CONSENT_REQUIRED", message: "必須明確同意分享即時位置才能建立房間" });
            return;
          }
          const nickname = sanitizeNickname(String(msg.nickname ?? ""));
          const deviceId = String(msg.deviceId ?? "").trim().slice(0, 64);
          if (!nickname || !deviceId) {
            sendJson(ws, { type: "error", code: "INVALID_NICKNAME", message: "請輸入 1–24 字暱稱" });
            return;
          }
          const room = store.createRoom(deviceId, nickname);
          attachToRoom(session, room.roomCode, deviceId);
          sendJson(ws, { type: "room_joined", room, selfDeviceId: deviceId });
          return;
        }

        case "join_room": {
          if (!rateLimiter.allow(session.clientIp)) {
            sendJson(ws, { type: "error", code: "RATE_LIMITED", message: "加入房間嘗試過於頻繁，請稍後再試" });
            return;
          }
          if (msg.consentLocationShare !== true) {
            sendJson(ws, { type: "error", code: "CONSENT_REQUIRED", message: "必須明確同意分享即時位置才能加入房間" });
            return;
          }
          const code = String(msg.roomCode ?? "").trim();
          if (!isValidRoomCode(code)) {
            sendJson(ws, { type: "error", code: "INVALID_ROOM_CODE", message: "房間碼必須為 6 位數字" });
            return;
          }
          const nickname = sanitizeNickname(String(msg.nickname ?? ""));
          const deviceId = String(msg.deviceId ?? "").trim().slice(0, 64);
          if (!nickname || !deviceId) {
            sendJson(ws, { type: "error", code: "INVALID_NICKNAME", message: "請輸入 1–24 字暱稱" });
            return;
          }

          const res = store.joinRoom(code, deviceId, nickname);
          if (!res.ok) {
            if (res.reason === "ROOM_EXPIRED") {
              expireRoomSockets(code);
              sendJson(ws, { type: "error", code: "ROOM_EXPIRED", message: "房間已過期並清除資料" });
            } else if (res.reason === "ROOM_FULL") {
              sendJson(ws, { type: "error", code: "ROOM_FULL", message: "房間人數已滿" });
            } else {
              sendJson(ws, { type: "error", code: "ROOM_NOT_FOUND", message: "找不到此房間或已過期" });
            }
            return;
          }

          attachToRoom(session, code, deviceId);
          sendJson(ws, { type: "room_joined", room: res.room, selfDeviceId: deviceId });
          broadcastToRoom(code, { type: "room_state", room: res.room });
          return;
        }

        case "join_or_create_room": {
          if (!rateLimiter.allow(session.clientIp)) {
            sendJson(ws, { type: "error", code: "RATE_LIMITED", message: "加入車隊嘗試過於頻繁，請稍後再試" });
            return;
          }
          if (msg.consentLocationShare !== true) {
            sendJson(ws, { type: "error", code: "CONSENT_REQUIRED", message: "必須明確同意分享即時位置才能加入車隊" });
            return;
          }
          const code = String(msg.roomCode ?? "").trim();
          if (!isValidRoomCode(code)) {
            sendJson(ws, { type: "error", code: "INVALID_ROOM_CODE", message: "房間碼必須為 6 位數字" });
            return;
          }
          const nickname = sanitizeNickname(String(msg.nickname ?? ""));
          const deviceId = String(msg.deviceId ?? "").trim().slice(0, 64);
          if (!nickname || !deviceId) {
            sendJson(ws, { type: "error", code: "INVALID_NICKNAME", message: "請輸入 1–24 字暱稱" });
            return;
          }
          const res = store.joinOrCreateRoom(code, deviceId, nickname);
          if (!res.ok) {
            sendJson(ws, { type: "error", code: "ROOM_FULL", message: "車隊人數已滿" });
            return;
          }
          attachToRoom(session, code, deviceId);
          sendJson(ws, { type: "room_joined", room: res.room, selfDeviceId: deviceId });
          broadcastToRoom(code, { type: "room_state", room: res.room });
          return;
        }

        case "location_update": {
          if (!session.roomCode || !session.deviceId) {
            sendJson(ws, { type: "error", code: "NOT_IN_ROOM", message: "尚未加入車隊房間" });
            return;
          }
          if (!isValidLatLon(msg.lat, msg.lon)) {
            sendJson(ws, { type: "error", code: "INVALID_MESSAGE", message: "座標格式無效" });
            return;
          }
          const res = store.updateLocation(session.roomCode, session.deviceId, {
            lat: msg.lat,
            lon: msg.lon,
            heading: typeof msg.heading === "number" && Number.isFinite(msg.heading) ? msg.heading : null,
            speedKmh: typeof msg.speedKmh === "number" && Number.isFinite(msg.speedKmh) ? msg.speedKmh : null,
            accuracyM: typeof msg.accuracyM === "number" && Number.isFinite(msg.accuracyM) ? msg.accuracyM : null,
          });
          if (!res.ok) {
            if (res.expired) expireRoomSockets(session.roomCode);
            return;
          }
          broadcastToRoom(session.roomCode, { type: "room_state", room: res.room });
          return;
        }

        case "pause_sharing":
        case "resume_sharing": {
          if (!session.roomCode || !session.deviceId) {
            sendJson(ws, { type: "error", code: "NOT_IN_ROOM", message: "尚未加入車隊房間" });
            return;
          }
          const res = store.setSharing(session.roomCode, session.deviceId, msg.type === "resume_sharing");
          if (!res.ok) {
            if (res.expired) expireRoomSockets(session.roomCode);
            return;
          }
          broadcastToRoom(session.roomCode, { type: "room_state", room: res.room });
          return;
        }

        case "set_arrived": {
          if (!session.roomCode || !session.deviceId) {
            sendJson(ws, { type: "error", code: "NOT_IN_ROOM", message: "尚未加入車隊房間" });
            return;
          }
          const res = store.setArrived(session.roomCode, session.deviceId, Boolean(msg.arrived));
          if (!res.ok) {
            if (res.expired) expireRoomSockets(session.roomCode);
            return;
          }
          broadcastToRoom(session.roomCode, { type: "room_state", room: res.room });
          return;
        }

        case "preset_message": {
          if (!session.roomCode || !session.deviceId) {
            sendJson(ws, { type: "error", code: "NOT_IN_ROOM", message: "尚未加入車隊房間" });
            return;
          }
          const code = msg.code as PresetMessageCode;
          if (!(code in PRESET_MESSAGES)) {
            sendJson(ws, { type: "error", code: "INVALID_MESSAGE", message: "不支援的預設訊息代碼" });
            return;
          }
          const res = store.setPresetMessage(session.roomCode, session.deviceId, code);
          if (!res.ok) {
            if (res.expired) expireRoomSockets(session.roomCode);
            return;
          }
          broadcastToRoom(session.roomCode, {
            type: "preset_alert",
            roomCode: session.roomCode,
            deviceId: session.deviceId,
            nickname: res.nickname,
            code,
            label: res.label,
            at: res.at,
          });
          broadcastToRoom(session.roomCode, { type: "room_state", room: res.room });
          return;
        }

        case "set_waypoint": {
          if (!session.roomCode || !session.deviceId || !msg.waypoint) {
            sendJson(ws, { type: "error", code: "NOT_IN_ROOM", message: "尚未加入車隊房間" });
            return;
          }
          const res = store.setWaypoint(session.roomCode, session.deviceId, msg.waypoint);
          if (!res.ok) {
            if (res.expired) expireRoomSockets(session.roomCode);
            return;
          }
          broadcastToRoom(session.roomCode, { type: "room_state", room: res.room });
          return;
        }

        case "remove_waypoint": {
          if (!session.roomCode || !session.deviceId) {
            sendJson(ws, { type: "error", code: "NOT_IN_ROOM", message: "尚未加入車隊房間" });
            return;
          }
          const res = store.removeWaypoint(session.roomCode, String(msg.id ?? ""));
          if (!res.ok) {
            if (res.expired) expireRoomSockets(session.roomCode);
            return;
          }
          broadcastToRoom(session.roomCode, { type: "room_state", room: res.room });
          return;
        }

        case "voice_clip": {
          if (!session.roomCode || !session.deviceId) {
            sendJson(ws, { type: "error", code: "NOT_IN_ROOM", message: "尚未加入車隊房間" });
            return;
          }
          const now = Date.now();
          if (now - session.lastVoiceClipAt < VOICE_COOLDOWN_MS) {
            sendJson(ws, { type: "error", code: "RATE_LIMITED", message: "對講機發送過於頻繁，請稍候" });
            return;
          }
          const mimeType = String(msg.mimeType ?? "").trim();
          const audioBase64 = String(msg.audioBase64 ?? "");
          const durationMs = Number(msg.durationMs);
          if (
            !isValidVoiceMimeType(mimeType) ||
            !audioBase64 ||
            audioBase64.length > MAX_VOICE_BASE64_CHARS ||
            !Number.isFinite(durationMs) ||
            durationMs < MIN_VOICE_DURATION_MS ||
            durationMs > MAX_VOICE_DURATION_MS
          ) {
            sendJson(ws, {
              type: "error",
              code: "VOICE_CLIP_INVALID",
              message: "語音格式不支援或超過 15 秒長度限制",
            });
            return;
          }
          const memberRes = store.getMemberNickname(session.roomCode, session.deviceId);
          if (!memberRes.ok) {
            if (memberRes.expired) expireRoomSockets(session.roomCode);
            return;
          }
          session.lastVoiceClipAt = now;
          // Pure pass-through relay to peers in the same room ONLY (never stored in memory or disk)
          const deliveredTo = broadcastToRoom(
            session.roomCode,
            {
              type: "voice_clip_broadcast",
              roomCode: session.roomCode,
              deviceId: session.deviceId,
              nickname: memberRes.nickname,
              mimeType,
              audioBase64,
              durationMs,
              at: now,
            },
            session
          );
          sendJson(ws, {
            type: "voice_clip_ack",
            roomCode: session.roomCode,
            deliveredTo,
            durationMs,
          });
          console.log(
            `[tw-convoy-server] ptt_relay mime=${mimeType} b64len=${audioBase64.length} durationMs=${durationMs} deliveredTo=${deliveredTo}`
          );
          return;
        }

        case "leave_room": {
          const oldCode = session.roomCode;
          detachFromRoom(session, true);
          if (oldCode) {
            sendJson(ws, { type: "left_room", roomCode: oldCode });
          }
          return;
        }

        default: {
          sendJson(ws, { type: "error", code: "INVALID_MESSAGE", message: "未知的訊息類型" });
        }
      }
    });

    ws.on("close", () => {
      detachFromRoom(session, true);
      sessions.delete(session);
    });
  });

  // Periodic room expiry sweep
  const sweepTimer = setInterval(() => {
    const expiredCodes = store.sweepExpiredRooms();
    for (const code of expiredCodes) {
      expireRoomSockets(code);
    }
    rateLimiter.prune();
  }, config.sweepIntervalMs);
  sweepTimer.unref();

  // WebSocket native ping/pong liveness heartbeat
  const pingTimer = setInterval(() => {
    for (const s of sessions) {
      if (!s.isAlive) {
        s.ws.terminate();
        continue;
      }
      s.isAlive = false;
      if (s.ws.readyState === WebSocket.OPEN) {
        s.ws.ping();
      }
    }
  }, config.pingIntervalMs);
  pingTimer.unref();

  const handle: ConvoyServerHandle = {
    httpServer,
    wss,
    store,
    port: config.port,
    close: async () => {
      clearInterval(sweepTimer);
      clearInterval(pingTimer);
      for (const s of sessions) {
        s.ws.terminate();
      }
      sessions.clear();
      roomSockets.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };

  return handle;
}

export async function startConvoyServer(config: ServerConfig): Promise<ConvoyServerHandle> {
  const handle = createConvoyServer(config);
  await new Promise<void>((resolve, reject) => {
    handle.httpServer.once("error", reject);
    handle.httpServer.listen(config.port, config.host, () => {
      handle.httpServer.off("error", reject);
      const addr = handle.httpServer.address() as AddressInfo;
      handle.port = addr.port;
      resolve();
    });
  });
  return handle;
}
