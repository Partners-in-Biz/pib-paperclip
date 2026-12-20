#!/usr/bin/env node
// Entry point for the systemd unit.
//   node src/main.mjs                 run the gateway
//   node src/main.mjs init-registry   create an empty registry if none exists (install step)
// Exit 78 (EX_CONFIG) on bad config, e.g. a missing signing key: the unit must not restart-loop.

import { ConfigError, DEFAULTS } from "./config.mjs";
import { Registry } from "./registry.mjs";
import { startGateway } from "./gateway.mjs";

const EX_CONFIG = 78;

if (process.argv[2] === "init-registry") {
  const dir = process.env.LIVE_STATE_DIR || DEFAULTS.stateDir;
  console.log(Registry.init(dir) ? `created ${dir}/registry.json` : "registry exists; left unchanged");
  process.exit(0);
}

try {
  const gw = await startGateway();
  const stop = async () => {
    await gw.close();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(`pib-live-gateway: ${err.message}`);
    process.exit(EX_CONFIG);
  }
  throw err;
}
