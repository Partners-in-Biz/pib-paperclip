// Live tokens and session cookies.
//
// Token (minted by the plugin's `live.token` action or the admin API):
//   "v1." + base64url(JSON {pid, uid, jti, iat, exp}) + "." + base64url(HMAC-SHA256(key, "live-token.v1." + payload))
// iat/exp are epoch milliseconds. Lifetime at most 30 minutes, single use (jti), bound to one preview id.
// Session cookie `__Host-live` uses the same shape with the "live-session.v1." context, so a session
// value can never be replayed as a token or the other way round.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const TOKEN_TTL_MS = 30 * 60 * 1000;
export const SESSION_TTL_MS = 30 * 60 * 1000;
export const KEY_OVERLAP_MS = 30 * 60 * 1000;
export const CLOCK_SKEW_MS = 60 * 1000;
export const COOKIE_NAME = "__Host-live";
export const TOKEN_PARAM = "__live_token";

const TOKEN_CTX = "live-token.v1.";
const SESSION_CTX = "live-session.v1.";

export class TokenError extends Error {
  constructor(code) {
    super(`token refused: ${code}`);
    this.name = "TokenError";
    this.code = code;
  }
}

/**
 * Current key plus an optional previous key. The previous key is accepted for
 * KEY_OVERLAP_MS after `rotatedAt` (the gateway's boot time: rotation means a
 * restart with a new EnvironmentFile), while the plugin picks up the new secret.
 */
export function createKeyring({ current, previous = null, rotatedAt = Date.now() }) {
  if (!current) throw new Error("current key required");
  return { current, previous, previousUntil: previous ? rotatedAt + KEY_OVERLAP_MS : 0 };
}

function sign(key, ctx, payload) {
  return createHmac("sha256", key).update(ctx + payload).digest("base64url");
}

function safeEqual(a, b) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function encode(key, ctx, claims) {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `v1.${payload}.${sign(key, ctx, payload)}`;
}

function decode(keyring, ctx, value, now) {
  if (typeof value !== "string" || value.length > 2048) throw new TokenError("malformed");
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== "v1" || !parts[1] || !parts[2]) throw new TokenError("malformed");
  const [, payload, sig] = parts;
  let ok = safeEqual(sig, sign(keyring.current, ctx, payload));
  if (!ok && keyring.previous && now < keyring.previousUntil) {
    ok = safeEqual(sig, sign(keyring.previous, ctx, payload));
  }
  if (!ok) throw new TokenError("bad_signature");
  let claims;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    throw new TokenError("malformed");
  }
  if (!claims || typeof claims !== "object") throw new TokenError("malformed");
  return claims;
}

export function mintToken(keyring, { previewId, userId, now = Date.now(), ttlMs = TOKEN_TTL_MS }) {
  if (!previewId || !userId) throw new Error("previewId and userId required");
  const claims = {
    pid: previewId,
    uid: String(userId),
    jti: randomBytes(16).toString("base64url"),
    iat: now,
    exp: now + Math.min(ttlMs, TOKEN_TTL_MS),
  };
  return { token: encode(keyring.current, TOKEN_CTX, claims), claims };
}

/** In-memory single-use store. Lost on restart by design: the iat < boot rule covers that gap. */
export class JtiStore {
  constructor() {
    this.used = new Map();
  }
  prune(now) {
    for (const [jti, exp] of this.used) if (exp <= now) this.used.delete(jti);
  }
  has(jti) {
    return this.used.has(jti);
  }
  add(jti, exp) {
    this.used.set(jti, exp);
  }
  get size() {
    return this.used.size;
  }
}

/**
 * Verifies a token for `previewId`. Marks the jti used only when every other check passed.
 * Throws TokenError with a code: malformed, bad_signature, expired, not_yet_valid,
 * lifetime, before_boot, wrong_preview, replay.
 */
export function verifyToken(keyring, token, { previewId, bootTime, jtiStore, now = Date.now() }) {
  const c = decode(keyring, TOKEN_CTX, token, now);
  if (typeof c.pid !== "string" || typeof c.uid !== "string" || typeof c.jti !== "string" || !c.jti) {
    throw new TokenError("malformed");
  }
  if (!Number.isFinite(c.iat) || !Number.isFinite(c.exp)) throw new TokenError("malformed");
  if (c.exp - c.iat > TOKEN_TTL_MS || c.exp <= c.iat) throw new TokenError("lifetime");
  if (c.exp <= now) throw new TokenError("expired");
  if (c.iat > now + CLOCK_SKEW_MS) throw new TokenError("not_yet_valid");
  if (c.iat < bootTime) throw new TokenError("before_boot");
  if (c.pid !== previewId) throw new TokenError("wrong_preview");
  jtiStore.prune(now);
  if (jtiStore.has(c.jti)) throw new TokenError("replay");
  jtiStore.add(c.jti, c.exp);
  return { previewId: c.pid, userId: c.uid, exp: c.exp };
}

export function mintSession(keyring, { previewId, userId, now = Date.now() }) {
  return encode(keyring.current, SESSION_CTX, { pid: previewId, uid: userId, exp: now + SESSION_TTL_MS });
}

/** Returns {previewId, userId} or null. Never throws. */
export function verifySession(keyring, value, { previewId, now = Date.now() }) {
  try {
    const c = decode(keyring, SESSION_CTX, value, now);
    if (c.pid !== previewId || typeof c.uid !== "string" || !Number.isFinite(c.exp) || c.exp <= now) return null;
    if (c.exp - now > SESSION_TTL_MS + CLOCK_SKEW_MS) return null;
    return { previewId: c.pid, userId: c.uid };
  } catch {
    return null;
  }
}

export function sessionCookie(value) {
  return `${COOKIE_NAME}=${value}; Max-Age=${SESSION_TTL_MS / 1000}; Path=/; Secure; HttpOnly; SameSite=Lax`;
}

/** Reads one cookie value from a Cookie header. */
export function readCookie(header, name = COOKIE_NAME) {
  if (!header) return null;
  for (const part of String(header).split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/** Removes one cookie from a Cookie header so it never reaches the upstream. */
export function stripCookie(header, name = COOKIE_NAME) {
  if (!header) return undefined;
  const kept = String(header)
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p && p.split("=")[0].trim() !== name);
  return kept.length ? kept.join("; ") : undefined;
}
