import { loadConfig } from "./config.js";
import { startConvoyServer } from "./server.js";

const config = loadConfig();

startConvoyServer(config)
  .then((handle) => {
    console.log(
      `[tw-convoy-server] listening on ws://${config.host}:${handle.port} (memory-only, roomTTL=${Math.round(
        config.roomTtlMs / 1000
      )}s, health=http://${config.host}:${handle.port}/health)`
    );

    const shutdown = async () => {
      console.log("[tw-convoy-server] shutting down, purging in-memory rooms...");
      await handle.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  })
  .catch((err) => {
    console.error("[tw-convoy-server] failed to start:", err);
    process.exit(1);
  });
