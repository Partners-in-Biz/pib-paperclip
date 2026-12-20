// Wires config, registry, keys and both listeners. main.mjs and the tests both use this.

import { createServer } from "node:http";
import { once } from "node:events";
import { loadConfig } from "./config.mjs";
import { Registry } from "./registry.mjs";
import { JtiStore, createKeyring } from "./token.mjs";
import { createPublicHandlers } from "./proxy.mjs";
import { createAdminHandler } from "./admin.mjs";
import { createLogger } from "./log.mjs";
import { Lifecycle } from "./lifecycle/index.mjs";
import { CgroupManager, detectCgroupRoot } from "./lifecycle/cgroup.mjs";
import { join } from "node:path";

/**
 * Starts the gateway. Throws ConfigError (before opening any port) when the signing key is
 * missing. Options: env, log, readMem, now, injectHtml, publicPort/adminPort overrides (0 in tests),
 * alert (leaked-process hook), cgroupFs/procRoot (tests), lifecycle overrides.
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

  // Isolation: delegated cgroup subtree when writable, else prlimit+nice (logged).
  let cgroupRoot = null;
  if (config.cgroupRoot === "auto") {
    try {
      cgroupRoot = detectCgroupRoot();
    } catch (err) {
      log({ event: "cgroup_detect_failed", error: err.message });
    }
  } else if (config.cgroupRoot !== "off") cgroupRoot = config.cgroupRoot;
  const cgroup = new CgroupManager({ root: cgroupRoot, fs: opts.cgroupFs, log });
  cgroup.init();
  const lifecycle = new Lifecycle({
    registry,
    cgroup,
    log,
    alert: opts.alert,
    now,
    logDir: join(config.stateDir, "logs"),
    ...(opts.procRoot ? { procRoot: opts.procRoot } : {}),
    ...(opts.lifecycle ?? {}),
  });
  lifecycle.reconcile();
  lifecycle.startTimer();

  const pub = createPublicHandlers({ config, registry, keyring, bootTime, jtiStore, log, injectHtml: opts.injectHtml, now });
  const publicServer = createServer(pub.onRequest);
  publicServer.on("upgrade", pub.onUpgrade);
  const adminServer = createServer(
    createAdminHandler({ config, registry, keyring, log, lifecycle, readMem: opts.readMem, bootTime, now }),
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
    lifecycle,
    cgroup,
    publicPort: publicServer.address().port,
    adminPort: adminServer.address().port,
    async close() {
      lifecycle.stopTimer();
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
