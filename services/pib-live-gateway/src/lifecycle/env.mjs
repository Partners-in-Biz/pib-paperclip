// Scrubbed child environment. A preview child gets exactly PATH, HOME, NODE_ENV, PORT and the
// profile's allowlist. Nothing is inherited from the gateway except PATH and HOME, so the
// gateway's signing key, PAPERCLIP_* and any credential the unit might carry never reach it.
// The allowlist itself is checked too: names that look like credentials are refused.

export const FIXED_KEYS = Object.freeze(["PATH", "HOME", "NODE_ENV", "PORT"]);
const NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const FORBIDDEN = [
  /^PAPERCLIP_/,
  /^LIVE_/,
  /^(PATH|HOME|NODE_ENV|PORT)$/,
  /^(LD|DYLD)_/,
  /^NODE_OPTIONS$/,
  /SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIAL|AUTH|COOKIE|SESSION/,
  /^(DATABASE_URL|DB_URL|.*_DSN|PG[A-Z]*|MYSQL_[A-Z_]*|REDIS_URL)$/,
];
const FALLBACK_PATH = "/usr/local/bin:/usr/bin:/bin";
const MAX_VALUE = 4096;

export class EnvError extends Error {
  constructor(message) {
    super(message);
    this.name = "EnvError";
    this.code = "env_refused";
  }
}

export function isForbiddenName(name) {
  return FORBIDDEN.some((re) => re.test(name));
}

/** Validates the profile's env allowlist {NAME: value}. Returns a frozen copy or throws. */
export function validateProfileEnv(env) {
  if (!env || typeof env !== "object" || Array.isArray(env)) throw new EnvError("env must be an object of NAME: value.");
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (!NAME_RE.test(name)) throw new EnvError(`env name "${name}" is invalid.`);
    if (isForbiddenName(name)) throw new EnvError(`env name "${name}" is not allowed in a preview (reserved or credential-like).`);
    if (typeof value !== "string" || value.length > MAX_VALUE || value.includes("\0")) {
      throw new EnvError(`env value for "${name}" must be a string under ${MAX_VALUE} chars.`);
    }
    out[name] = value;
  }
  return Object.freeze(out);
}

/** Builds the child env from scratch. `parentEnv` only supplies PATH and HOME. */
export function buildChildEnv({ profile, port, parentEnv = process.env }) {
  const env = {
    PATH: parentEnv.PATH || FALLBACK_PATH,
    HOME: parentEnv.HOME || "/nonexistent",
    NODE_ENV: profile.nodeEnv ?? "development",
    PORT: String(port),
  };
  for (const [k, v] of Object.entries(profile.env ?? {})) {
    if (!isForbiddenName(k)) env[k] = v;
  }
  return env;
}
