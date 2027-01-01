export interface ServerConfig {
  port: number;
  host: string;
  roomTtlMs: number;
  sweepIntervalMs: number;
  joinRateLimitMax: number;
  joinRateLimitWindowMs: number;
  pingIntervalMs: number;
  maxRoomMembers: number;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  return {
    port: parsePositiveInt(env.PORT, 8799),
    host: env.HOST || "0.0.0.0",
    roomTtlMs: parsePositiveInt(env.ROOM_TTL_MS, 24 * 60 * 60 * 1000),
    sweepIntervalMs: parsePositiveInt(env.SWEEP_INTERVAL_MS, 10_000),
    joinRateLimitMax: parsePositiveInt(env.JOIN_RATE_LIMIT_MAX, 15),
    joinRateLimitWindowMs: parsePositiveInt(env.JOIN_RATE_LIMIT_WINDOW_MS, 60_000),
    pingIntervalMs: parsePositiveInt(env.PING_INTERVAL_MS, 25_000),
    maxRoomMembers: parsePositiveInt(env.MAX_ROOM_MEMBERS, 30),
  };
}
