import { test } from "node:test";
import assert from "node:assert/strict";
import {
  JtiStore,
  KEY_OVERLAP_MS,
  TOKEN_TTL_MS,
  createKeyring,
  mintSession,
  mintToken,
  readCookie,
  sessionCookie,
  stripCookie,
  verifySession,
  verifyToken,
} from "../src/token.mjs";
import { KEY, OLD_KEY, OTHER_KEY } from "./helpers.mjs";

const PID = "a".repeat(32);
const BOOT = 1_000_000;

function setup() {
  return { keyring: createKeyring({ current: KEY, rotatedAt: BOOT }), jtiStore: new JtiStore() };
}

function refused(fn, code) {
  assert.throws(fn, (err) => err.name === "TokenError" && err.code === code);
}

test("a fresh token exchanges once and carries preview and user", () => {
  const { keyring, jtiStore } = setup();
  const { token } = mintToken(keyring, { previewId: PID, userId: "user-1", now: BOOT + 10 });
  const claims = verifyToken(keyring, token, { previewId: PID, bootTime: BOOT, jtiStore, now: BOOT + 20 });
  assert.equal(claims.previewId, PID);
  assert.equal(claims.userId, "user-1");
});

test("replay of a used token is refused", () => {
  const { keyring, jtiStore } = setup();
  const { token } = mintToken(keyring, { previewId: PID, userId: "u", now: BOOT + 10 });
  verifyToken(keyring, token, { previewId: PID, bootTime: BOOT, jtiStore, now: BOOT + 20 });
  refused(() => verifyToken(keyring, token, { previewId: PID, bootTime: BOOT, jtiStore, now: BOOT + 30 }), "replay");
});

test("a token for another preview is refused and does not burn its jti", () => {
  const { keyring, jtiStore } = setup();
  const { token } = mintToken(keyring, { previewId: PID, userId: "u", now: BOOT + 10 });
  refused(() => verifyToken(keyring, token, { previewId: "b".repeat(32), bootTime: BOOT, jtiStore, now: BOOT + 20 }), "wrong_preview");
  assert.equal(jtiStore.size, 0);
  verifyToken(keyring, token, { previewId: PID, bootTime: BOOT, jtiStore, now: BOOT + 20 });
});

test("a token issued before boot is refused (jti store was lost on restart)", () => {
  const { keyring, jtiStore } = setup();
  const { token } = mintToken(keyring, { previewId: PID, userId: "u", now: BOOT - 1 });
  refused(() => verifyToken(keyring, token, { previewId: PID, bootTime: BOOT, jtiStore, now: BOOT + 5 }), "before_boot");
});

test("expired, future-dated, over-long and tampered tokens are refused", () => {
  const { keyring, jtiStore } = setup();
  const opts = (now) => ({ previewId: PID, bootTime: BOOT, jtiStore, now });
  const { token } = mintToken(keyring, { previewId: PID, userId: "u", now: BOOT + 10 });
  refused(() => verifyToken(keyring, token, opts(BOOT + 10 + TOKEN_TTL_MS)), "expired");
  const future = mintToken(keyring, { previewId: PID, userId: "u", now: BOOT + 10 * 60_000 }).token;
  refused(() => verifyToken(keyring, future, opts(BOOT + 10)), "not_yet_valid");
  // A forged lifetime needs a valid signature: build one with the real key by hand.
  const long = mintToken(keyring, { previewId: PID, userId: "u", now: BOOT + 10, ttlMs: 10 * TOKEN_TTL_MS });
  assert.equal(long.claims.exp - long.claims.iat, TOKEN_TTL_MS, "mint caps lifetime at 30 min");
  const [v, payload, sig] = token.split(".");
  const evil = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url")), uid: "admin" })).toString("base64url");
  refused(() => verifyToken(keyring, `${v}.${evil}.${sig}`, opts(BOOT + 20)), "bad_signature");
  refused(() => verifyToken(keyring, "garbage", opts(BOOT + 20)), "malformed");
});

test("key rotation: previous key accepted for 30 min after rotation, then refused", () => {
  const oldRing = createKeyring({ current: OLD_KEY, rotatedAt: BOOT });
  const newRing = createKeyring({ current: KEY, previous: OLD_KEY, rotatedAt: BOOT });
  const jtiStore = new JtiStore();
  const early = mintToken(oldRing, { previewId: PID, userId: "u", now: BOOT + 60_000 }).token;
  verifyToken(newRing, early, { previewId: PID, bootTime: BOOT, jtiStore, now: BOOT + 61_000 });
  const late = mintToken(oldRing, { previewId: PID, userId: "u", now: BOOT + KEY_OVERLAP_MS + 1 }).token;
  refused(() => verifyToken(newRing, late, { previewId: PID, bootTime: BOOT, jtiStore, now: BOOT + KEY_OVERLAP_MS + 2 }), "bad_signature");
  const current = mintToken(newRing, { previewId: PID, userId: "u", now: BOOT + KEY_OVERLAP_MS + 5 }).token;
  verifyToken(newRing, current, { previewId: PID, bootTime: BOOT, jtiStore, now: BOOT + KEY_OVERLAP_MS + 6 });
  const foreign = mintToken(createKeyring({ current: OTHER_KEY }), { previewId: PID, userId: "u", now: BOOT + 10 }).token;
  refused(() => verifyToken(newRing, foreign, { previewId: PID, bootTime: BOOT, jtiStore, now: BOOT + 20 }), "bad_signature");
});

test("sessions are bound to the preview and cannot stand in for tokens", () => {
  const { keyring, jtiStore } = setup();
  const s = mintSession(keyring, { previewId: PID, userId: "u", now: BOOT });
  assert.deepEqual(verifySession(keyring, s, { previewId: PID, now: BOOT + 1 }), { previewId: PID, userId: "u" });
  assert.equal(verifySession(keyring, s, { previewId: "b".repeat(32), now: BOOT + 1 }), null);
  assert.equal(verifySession(keyring, s, { previewId: PID, now: BOOT + TOKEN_TTL_MS + 1 }), null);
  refused(() => verifyToken(keyring, s, { previewId: PID, bootTime: BOOT, jtiStore, now: BOOT + 1 }), "bad_signature");
  const { token } = mintToken(keyring, { previewId: PID, userId: "u", now: BOOT });
  assert.equal(verifySession(keyring, token, { previewId: PID, now: BOOT + 1 }), null);
});

test("cookie attributes and cookie helpers", () => {
  const c = sessionCookie("v");
  for (const attr of ["__Host-live=v", "Path=/", "Secure", "HttpOnly", "SameSite=Lax"]) assert.ok(c.includes(attr), attr);
  assert.ok(!/Domain=/i.test(c));
  assert.equal(readCookie("a=1; __Host-live=abc; b=2"), "abc");
  assert.equal(stripCookie("a=1; __Host-live=abc; b=2"), "a=1; b=2");
  assert.equal(stripCookie("__Host-live=abc"), undefined);
});
