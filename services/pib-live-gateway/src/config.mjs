// Gateway configuration from the environment (systemd EnvironmentFile, 0600).
// Fail closed: without a signing key the gateway must not start.

export const DEFAULTS = Object.freeze({
  publicPort: 41900,
  adminPort: 41901,
  bindHost: "127.0.0.1",
  hostSuffix: "live.partnersinbiz.online",
  frameAncestor: "https://paperclip.partnersinbiz.online",
  stateDir: "/var/lib/pib-live-gateway",
  cgroupRoot: "auto",
  chromiumPath: null,
});

export const MIN_KEY_LENGTH = 32;

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

function port(value, fallback, name) {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new ConfigError(`${name} is not a valid port`);
  return n;
}

function key(value, name) {
  if (value === undefined || value === "") return null;
  if (value.length < MIN_KEY_LENGTH) throw new ConfigError(`${name} must be at least ${MIN_KEY_LENGTH} characters`);
  return value;
}

// "auto" (default): our own cgroup from /proc/self/cgroup (the unit has Delegate=yes).
// "off": always prlimit+nice. Otherwise an absolute path (tests, odd layouts).
function cgroupRoot(value) {
  if (value === undefined || value === "" || value === "auto") return DEFAULTS.cgroupRoot;
  if (value === "off") return "off";
  if (!value.startsWith("/") || value.split("/").includes("..")) throw new ConfigError("LIVE_CGROUP_ROOT must be auto, off or an absolute path");
  return value;
}

// Snapshot Chromium binary (T5). Unset: snapshots are off (the admin API answers 501).
function chromiumPath(value) {
  if (value === undefined || value === "") return DEFAULTS.chromiumPath;
  if (!value.startsWith("/") || value.split("/").includes("..")) throw new ConfigError("LIVE_CHROMIUM_PATH must be an absolute path");
  return value;
}

/** Reads config from an env object. Throws ConfigError when the signing key is missing or weak. */
export function loadConfig(env = process.env) {
  const signingKey = key(env.LIVE_SIGNING_KEY, "LIVE_SIGNING_KEY");
  if (!signingKey) throw new ConfigError("LIVE_SIGNING_KEY is missing; refusing to start");
  const previousKey = key(env.LIVE_SIGNING_KEY_PREVIOUS, "LIVE_SIGNING_KEY_PREVIOUS");
  if (previousKey && previousKey === signingKey) {
    throw new ConfigError("LIVE_SIGNING_KEY_PREVIOUS must differ from LIVE_SIGNING_KEY");
  }
  const hostSuffix = (env.LIVE_HOST_SUFFIX || DEFAULTS.hostSuffix).toLowerCase().replace(/^\.+/, "");
  const frameAncestor = env.LIVE_FRAME_ANCESTOR || DEFAULTS.frameAncestor;
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(frameAncestor)) {
    throw new ConfigError("LIVE_FRAME_ANCESTOR must be a bare https origin");
  }
  return {
    signingKey,
    previousKey,
    publicPort: port(env.LIVE_PUBLIC_PORT, DEFAULTS.publicPort, "LIVE_PUBLIC_PORT"),
    adminPort: port(env.LIVE_ADMIN_PORT, DEFAULTS.adminPort, "LIVE_ADMIN_PORT"),
    bindHost: DEFAULTS.bindHost,
    hostSuffix,
    frameAncestor,
    stateDir: env.LIVE_STATE_DIR || DEFAULTS.stateDir,
    cgroupRoot: cgroupRoot(env.LIVE_CGROUP_ROOT),
    chromiumPath: chromiumPath(env.LIVE_CHROMIUM_PATH),
  };
}
