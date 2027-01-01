import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { loadConfig } from "../src/config.js";
import { startConvoyServer, type ConvoyServerHandle } from "../src/server.js";
import type { ServerMessage } from "../src/types.js";

function openClient(port: number): Promise<{
  ws: WebSocket;
  nextMessage: (predicate?: (m: ServerMessage) => boolean, timeoutMs?: number) => Promise<ServerMessage>;
  send: (payload: unknown) => void;
  close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const queue: ServerMessage[] = [];
    const waiters: Array<{
      predicate: (m: ServerMessage) => boolean;
      resolve: (m: ServerMessage) => void;
      reject: (e: Error) => void;
      timer: NodeJS.Timeout;
    }> = [];

    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString("utf8")) as ServerMessage;
      const idx = waiters.findIndex((w) => w.predicate(msg));
      if (idx >= 0) {
        const [waiter] = waiters.splice(idx, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      } else {
        queue.push(msg);
      }
    });

    ws.once("open", () => {
      resolve({
        ws,
        send: (payload) => ws.send(JSON.stringify(payload)),
        nextMessage: (predicate = () => true, timeoutMs = 3000) => {
          const existingIdx = queue.findIndex(predicate);
          if (existingIdx >= 0) {
            return Promise.resolve(queue.splice(existingIdx, 1)[0]);
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const i = waiters.findIndex((w) => w.resolve === res);
              if (i >= 0) waiters.splice(i, 1);
              rej(new Error(`Timed out waiting for WS message (${timeoutMs}ms)`));
            }, timeoutMs);
            waiters.push({ predicate, resolve: res, reject: rej, timer });
          });
        },
        close: () =>
          new Promise<void>((res) => {
            if (ws.readyState === WebSocket.CLOSED) return res();
            ws.once("close", () => res());
            ws.close();
          }),
      });
    });
    ws.once("error", reject);
  });
}

describe("Convoy WebSocket Server (Hard Privacy, Expiry & Rate Limit Rules)", () => {
  let server: ConvoyServerHandle | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it("enforces explicit location consent before creating or joining a room", async () => {
    server = await startConvoyServer({ ...loadConfig({}), port: 0, host: "127.0.0.1" });
    const c = await openClient(server.port);
    c.send({
      type: "create_room",
      deviceId: "dev-a",
      nickname: "小美",
      consentLocationShare: false,
    });
    const err = await c.nextMessage((m) => m.type === "error");
    expect(err.type === "error" && err.code).toBe("CONSENT_REQUIRED");
    await c.close();
  });

  it("syncs 2 clients in the same room and immediately purges location on pause or leave", async () => {
    server = await startConvoyServer({ ...loadConfig({}), port: 0, host: "127.0.0.1" });
    const alice = await openClient(server.port);
    const bob = await openClient(server.port);

    // Alice creates room
    alice.send({ type: "create_room", deviceId: "dev-alice", nickname: "阿明露營車", consentLocationShare: true });
    const created = await alice.nextMessage((m) => m.type === "room_joined");
    expect(created.type).toBe("room_joined");
    if (created.type !== "room_joined") throw new Error("unreachable");
    const roomCode = created.room.roomCode;
    expect(roomCode).toMatch(/^\d{6}$/);

    // Bob joins room
    bob.send({ type: "join_room", roomCode, deviceId: "dev-bob", nickname: "小花休旅", consentLocationShare: true });
    const bobJoined = await bob.nextMessage((m) => m.type === "room_joined");
    expect(bobJoined.type).toBe("room_joined");

    // Alice broadcasts location + waypoint + preset
    alice.send({
      type: "location_update",
      lat: 24.8012,
      lon: 120.9921,
      heading: 180,
      speedKmh: 98,
      accuracyM: 8,
    });
    const bobSeesAlice = await bob.nextMessage(
      (m) => m.type === "room_state" && m.room.members.some((u) => u.deviceId === "dev-alice" && u.location !== null)
    );
    expect(bobSeesAlice.type).toBe("room_state");
    if (bobSeesAlice.type === "room_state") {
      const a = bobSeesAlice.room.members.find((u) => u.deviceId === "dev-alice");
      expect(a?.location?.lat).toBeCloseTo(24.8012, 4);
      expect(a?.location?.speedKmh).toBe(98);
    }

    // Alice sends preset message "我到服務區"
    alice.send({ type: "preset_message", code: "at_service_area" });
    const presetAlert = await bob.nextMessage((m) => m.type === "preset_alert");
    expect(presetAlert.type === "preset_alert" && presetAlert.label).toBe("我到服務區");

    // Alice pauses sharing -> her coordinates MUST immediately be deleted from memory & broadcast as null
    alice.send({ type: "pause_sharing" });
    const bobSeesPaused = await bob.nextMessage(
      (m) => m.type === "room_state" && m.room.members.some((u) => u.deviceId === "dev-alice" && !u.sharing)
    );
    if (bobSeesPaused.type === "room_state") {
      const a = bobSeesPaused.room.members.find((u) => u.deviceId === "dev-alice");
      expect(a?.sharing).toBe(false);
      expect(a?.location).toBeNull();
    }
    expect(server.store.getStats().activeLocations).toBe(0);

    // Even if paused client sends location_update, server ignores it
    alice.send({ type: "location_update", lat: 24.5, lon: 120.8, heading: 180, speedKmh: 100, accuracyM: 5 });
    const afterPausedLoc = await bob.nextMessage((m) => m.type === "room_state");
    if (afterPausedLoc.type === "room_state") {
      expect(afterPausedLoc.room.members.find((u) => u.deviceId === "dev-alice")?.location).toBeNull();
    }

    // Alice leaves room -> immediately removed from Bob's view
    alice.send({ type: "leave_room" });
    const bobSeesLeft = await bob.nextMessage(
      (m) => m.type === "room_state" && !m.room.members.some((u) => u.deviceId === "dev-alice")
    );
    expect(bobSeesLeft.type).toBe("room_state");

    await alice.close();
    await bob.close();
  });

  it("isolates rooms strictly so members never see another room's location", async () => {
    server = await startConvoyServer({ ...loadConfig({}), port: 0, host: "127.0.0.1" });
    const c1 = await openClient(server.port);
    const c2 = await openClient(server.port);

    c1.send({ type: "create_room", deviceId: "d1", nickname: "車隊A", consentLocationShare: true });
    c2.send({ type: "create_room", deviceId: "d2", nickname: "車隊B", consentLocationShare: true });
    const r1 = await c1.nextMessage((m) => m.type === "room_joined");
    const r2 = await c2.nextMessage((m) => m.type === "room_joined");
    expect(r1.type === "room_joined" && r2.type === "room_joined" && r1.room.roomCode !== r2.room.roomCode).toBe(true);

    c1.send({ type: "location_update", lat: 25.03, lon: 121.56, heading: 90, speedKmh: 80, accuracyM: 10 });
    // Send ping on c2 and verify no leaked room_state from c1 arrives before pong
    c2.send({ type: "ping", ts: 12345 });
    const reply = await c2.nextMessage();
    expect(reply.type).toBe("pong");

    await c1.close();
    await c2.close();
  });

  it("automatically expires rooms after short TTL and purges all in-memory location data", async () => {
    server = await startConvoyServer({
      ...loadConfig({}),
      port: 0,
      host: "127.0.0.1",
      roomTtlMs: 350,
      sweepIntervalMs: 100,
    });
    const alice = await openClient(server.port);
    alice.send({ type: "create_room", deviceId: "dev-ttl", nickname: "測試車", consentLocationShare: true });
    const joined = await alice.nextMessage((m) => m.type === "room_joined");
    if (joined.type !== "room_joined") throw new Error("expected room_joined");
    const code = joined.room.roomCode;

    alice.send({ type: "location_update", lat: 24.15, lon: 120.68, heading: 180, speedKmh: 90, accuracyM: 5 });
    await alice.nextMessage((m) => m.type === "room_state");
    expect(server.store.hasRoom(code)).toBe(true);
    expect(server.store.getStats().activeLocations).toBe(1);

    // Wait for automatic expiry broadcast
    const expiredMsg = await alice.nextMessage((m) => m.type === "room_expired", 2000);
    expect(expiredMsg.type).toBe("room_expired");
    expect(server.store.hasRoom(code)).toBe(false);
    expect(server.store.getStats()).toEqual({ activeRooms: 0, activeMembers: 0, activeLocations: 0 });

    // Joining expired room must fail
    const bob = await openClient(server.port);
    bob.send({ type: "join_room", roomCode: code, deviceId: "dev-bob", nickname: "遲到車", consentLocationShare: true });
    const err = await bob.nextMessage((m) => m.type === "error");
    expect(err.type === "error" && (err.code === "ROOM_NOT_FOUND" || err.code === "ROOM_EXPIRED")).toBe(true);

    await alice.close();
    await bob.close();
  });

  it("rate-limits 6-digit room join brute-force attempts", async () => {
    server = await startConvoyServer({
      ...loadConfig({}),
      port: 0,
      host: "127.0.0.1",
      joinRateLimitMax: 3,
      joinRateLimitWindowMs: 60_000,
    });
    const attacker = await openClient(server.port);

    for (let i = 0; i < 3; i++) {
      attacker.send({
        type: "join_room",
        roomCode: String(100000 + i),
        deviceId: "dev-x",
        nickname: "probe",
        consentLocationShare: true,
      });
      const res = await attacker.nextMessage((m) => m.type === "error");
      expect(res.type === "error" && res.code).toBe("ROOM_NOT_FOUND");
    }

    // 4th attempt within window must be RATE_LIMITED
    attacker.send({
      type: "join_room",
      roomCode: "100009",
      deviceId: "dev-x",
      nickname: "probe",
      consentLocationShare: true,
    });
    const blocked = await attacker.nextMessage((m) => m.type === "error");
    expect(blocked.type === "error" && blocked.code).toBe("RATE_LIMITED");

    await attacker.close();
  });

  it("relays Push-to-Talk voice clips only to peers in the same room without storing them, and validates payload limits", async () => {
    server = await startConvoyServer({ ...loadConfig({}), port: 0, host: "127.0.0.1" });
    const alice = await openClient(server.port);
    const bob = await openClient(server.port);
    const outsider = await openClient(server.port);

    alice.send({ type: "create_room", deviceId: "dev-a", nickname: "阿明", consentLocationShare: true });
    const rA = await alice.nextMessage((m) => m.type === "room_joined");
    if (rA.type !== "room_joined") throw new Error("expected room_joined");
    const code = rA.room.roomCode;

    bob.send({ type: "join_room", roomCode: code, deviceId: "dev-b", nickname: "小花", consentLocationShare: true });
    await bob.nextMessage((m) => m.type === "room_joined");

    outsider.send({ type: "create_room", deviceId: "dev-c", nickname: "路人", consentLocationShare: true });
    await outsider.nextMessage((m) => m.type === "room_joined");

    // 1. Invalid mimeType MUST be rejected
    alice.send({
      type: "voice_clip",
      mimeType: "application/javascript",
      audioBase64: "AAAA",
      durationMs: 1200,
    });
    const badMime = await alice.nextMessage((m) => m.type === "error");
    expect(badMime.type === "error" && badMime.code).toBe("VOICE_CLIP_INVALID");

    // 2. Valid voice clip (including larger iOS AAC payload) -> Bob receives it + Alice receives voice_clip_ack
    const fakeIosAac = Buffer.alloc(180_000, 0x41).toString("base64");
    alice.send({
      type: "voice_clip",
      mimeType: "audio/mp4;codecs=mp4a.40.2",
      audioBase64: fakeIosAac,
      durationMs: 9500,
    });
    const ackToAlice = await alice.nextMessage((m) => m.type === "voice_clip_ack");
    expect(ackToAlice.type === "voice_clip_ack" && ackToAlice.deliveredTo).toBe(1);

    const receivedByBob = await bob.nextMessage((m) => m.type === "voice_clip_broadcast");
    expect(receivedByBob.type).toBe("voice_clip_broadcast");
    if (receivedByBob.type === "voice_clip_broadcast") {
      expect(receivedByBob.nickname).toBe("阿明");
      expect(receivedByBob.durationMs).toBe(9500);
      expect(receivedByBob.audioBase64.length).toBe(fakeIosAac.length);
    }

    // Verify outsider receives pong cleanly without any leaked voice_clip_broadcast
    outsider.send({ type: "ping", ts: 999 });
    const outsiderReply = await outsider.nextMessage();
    expect(outsiderReply.type).toBe("pong");

    await alice.close();
    await bob.close();
    await outsider.close();
  });

  it("supports single-group join_or_create_room so friends auto-join the same fixed room", async () => {
    server = await startConvoyServer({ ...loadConfig({}), port: 0, host: "127.0.0.1" });
    const c1 = await openClient(server.port);
    const c2 = await openClient(server.port);

    c1.send({ type: "join_or_create_room", roomCode: "888888", deviceId: "d1", nickname: "阿明", consentLocationShare: true });
    const r1 = await c1.nextMessage((m) => m.type === "room_joined");
    expect(r1.type === "room_joined" && r1.room.roomCode).toBe("888888");

    c2.send({ type: "join_or_create_room", roomCode: "888888", deviceId: "d2", nickname: "小花", consentLocationShare: true });
    const r2 = await c2.nextMessage((m) => m.type === "room_joined");
    expect(r2.type === "room_joined" && r2.room.members).toHaveLength(2);

    await c1.close();
    await c2.close();
  });
});
