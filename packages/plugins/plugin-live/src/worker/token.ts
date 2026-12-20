/**
 * Preview tokens, in the gateway's exact format (`services/pib-live-gateway/src/token.mjs`; plan rev 5, Approach 1):
 *   "v1." + base64url(JSON {pid, uid, jti, iat, exp}) + "." + base64url(HMAC-SHA256(key, "live-token.v1." + payload))
 * 30 minutes, bound to one preview id and one user, single-use jti, issued-at stamp (epoch ms).
 * tests/token.spec.ts verifies a token minted here with the gateway's own `verifyToken`.
 */
import { createHmac, randomBytes } from "node:crypto";

export const TOKEN_TTL_MS = 30 * 60 * 1000;
export const TOKEN_PARAM = "__live_token";
const TOKEN_CTX = "live-token.v1.";

export interface MintedToken {
  token: string;
  expiresAt: number;
}

export function mintPreviewToken(key: string, input: { previewId: string; userId: string; now: number }): MintedToken {
  if (!key) throw new Error("signing key required");
  if (!input.previewId || !input.userId) throw new Error("previewId and userId required");
  const claims = { pid: input.previewId, uid: input.userId, jti: randomBytes(16).toString("base64url"), iat: input.now, exp: input.now + TOKEN_TTL_MS };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const sig = createHmac("sha256", key).update(TOKEN_CTX + payload).digest("base64url");
  return { token: `v1.${payload}.${sig}`, expiresAt: claims.exp };
}

/** The open URL. The gateway swaps the token for its `__Host-live` cookie and 302s to the same URL without it. */
export function previewUrl(host: string, token: string): string {
  return `https://${host}/?${TOKEN_PARAM}=${encodeURIComponent(token)}`;
}
