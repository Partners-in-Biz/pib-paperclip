// Wires config, registry, keys and both listeners. main.mjs and the tests both use this.

import { createServer } from "node:http";
import { once } from "node:events";
import { loadConfig } from "./config.mjs";
import { Registry } from "./registry.mjs";
import { JtiStore, createKeyring } from "./token.mjs";
import { createPublicHandlers } from "./proxy.mjs";
import { createAdminHandler } from "./admin.mjs";
import { createLogger } from "./log.mjs";

/**
 * Starts the gateway. Throws ConfigError (before opening any port) when the signing key is
 * missing. Options: env, log, readMem, now, injectHtml, publicPort/adminPort overrides (0 in tests).
 */
export async function startGateway(opts = {}) {
  const config = loadConfig(opts.env ?? process.env);
  const now = opts.now ?? Date.now;
  const log = opts.log ?? createLogger();
  const bootTime = now();
  const keyring = createKeyring({ current: config.signingKey, previous: config.previousKey, rotatedAt: bootTime });
  const registry = Registry.load(config.stateDir);
  if (!registry.usable) log({ event: "registry_unusable", status: registry.status });
  const jtiStore = new JtiStore();

  const pub = createPublicHandlers({ config, registry, keyring, bootTime, jtiStore, log, injectHtml: opts.injectHtml, now });
  const publicServer = createServer(pub.onRequest);
  publicServer.on("upgrade", pub.onUpgrade);
  const adminServer = createServer(
    createAdminHandler({ config, registry, keyring, log, readMem: opts.readMem, bootTime, now }),
  );

  publicServer.listen(opts.publicPort ?? config.publicPort, config.bindHost);
  adminServer.listen(opts.adminPort ?? config.adminPort, config.bindHost);
  await Promise.all([once(publicServer, "listening"), once(adminServer, "listening")]);
  log({ event: "started", publicPort: publicServer.address().port, adminPort: adminServer.address().port, registry: registry.status });

  return {
    config,
    registry,
    keyring,
    bootTime,
    publicPort: publicServer.address().port,
    adminPort: adminServer.address().port,
    async close() {
      pub.closeTunnels();
      publicServer.closeAllConnections?.();
      adminServer.closeAllConnections?.();
      await Promise.all([
        new Promise((r) => publicServer.close(() => r())),
        new Promise((r) => adminServer.close(() => r())),
      ]);
    },
  };
}
