import { createHash, createHmac } from "node:crypto";

/**
 * Voter keys of Planning Canvas Engage (PAR-21337, check 4, Quinn Q-4a).
 *
 * `voter_key = HMAC-SHA256(K, uuidBytes(sessionId) || sha256(userId))`, both
 * parts fixed width, where `K = HMAC-SHA256(secret, "planning-canvas-engage-voter-v1")`
 * and the secret is `PAPERCLIP_ENGAGE_VOTER_SECRET` from the server env.
 *
 * Fails closed: a missing secret, one shorter than 32 bytes, a known dev
 * default, or a read that throws all throw `PlanningCanvasEngageSecretError`
 * (routes answer 503 with a clear message). Never a fallback to the raw user id or a
 * constant. Rotating the secret lets every person answer again and loses
 * `mine` on open sessions. The secret value is never logged.
 */
export const PLANNING_CANVAS_ENGAGE_VOTER_SECRET_ENV = "PAPERCLIP_ENGAGE_VOTER_SECRET";
const VOTER_KEY_LABEL = "planning-canvas-engage-voter-v1";
const SECRET_MIN_BYTES = 32;
const KNOWN_DEV_SECRETS = new Set([
  "changeme",
  "change-me",
  "secret",
  "paperclip",
  "development",
  "dev-secret",
  "test-secret",
  "paperclip-dev-secret",
  "paperclip-engage-voter-secret",
  "please-change-this-secret-in-production",
  "replace-me-with-a-long-random-secret-value",
]);

export class PlanningCanvasEngageSecretError extends Error {
  constructor() {
    super("Engage voter secret is unavailable");
    this.name = "PlanningCanvasEngageSecretError";
  }
}

/** Reads the raw env value. Its own export so a test can make the read throw. */
export function readPlanningCanvasEngageVoterSecret(): string | undefined {
  return process.env[PLANNING_CANVAS_ENGAGE_VOTER_SECRET_ENV];
}

function usableSecret(raw: string | undefined): raw is string {
  if (typeof raw !== "string") return false;
  const value = raw.trim();
  if (Buffer.byteLength(value, "utf8") < SECRET_MIN_BYTES) return false;
  if (KNOWN_DEV_SECRETS.has(value.toLowerCase())) return false;
  // One repeated character ("aaaa...", "0000...") is a placeholder, not a secret.
  if (new Set(value).size === 1) return false;
  return true;
}

/** The derived key K. Throws `PlanningCanvasEngageSecretError` on any problem. */
export function planningCanvasEngageVoterKeyMaterial(read: () => string | undefined = readPlanningCanvasEngageVoterSecret): Buffer {
  let raw: string | undefined;
  try {
    raw = read();
  } catch {
    throw new PlanningCanvasEngageSecretError();
  }
  if (!usableSecret(raw)) throw new PlanningCanvasEngageSecretError();
  return createHmac("sha256", raw.trim()).update(VOTER_KEY_LABEL).digest();
}

function uuidBytes(id: string): Buffer {
  const hex = id.replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new PlanningCanvasEngageSecretError();
  return Buffer.from(hex, "hex");
}

export function planningCanvasEngageVoterKey(key: Buffer, sessionId: string, userId: string): string {
  const person = createHash("sha256").update(userId, "utf8").digest();
  return createHmac("sha256", key).update(Buffer.concat([uuidBytes(sessionId), person])).digest("hex");
}
