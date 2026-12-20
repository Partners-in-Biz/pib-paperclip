// Header rules for proxied and gateway-made responses.

import { COOKIE_NAME, stripCookie } from "./token.mjs";

export const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const REPLACED_RESPONSE = new Set(["x-frame-options", "x-robots-tag", "referrer-policy"]);

/** Headers every response from a preview host carries. */
export function securityHeaders(frameAncestor) {
  return {
    "content-security-policy": `frame-ancestors ${frameAncestor}`,
    "x-robots-tag": "noindex, nofollow",
    "referrer-policy": "no-referrer",
  };
}

/** Removes the frame-ancestors directive from one CSP value. Returns "" when nothing is left. */
export function stripFrameAncestors(csp) {
  return String(csp)
    .split(";")
    .map((d) => d.trim())
    .filter((d) => d && !/^frame-ancestors(\s|$)/i.test(d))
    .join("; ");
}

function isOurCookie(setCookie) {
  return String(setCookie).trimStart().split("=")[0].trim() === COOKIE_NAME;
}

/**
 * Upstream response headers -> headers we send. Strips hop-by-hop headers, X-Frame-Options,
 * any frame-ancestors directive, upstream attempts to set our cookie, and the headers we own;
 * then adds our frame-ancestors, X-Robots-Tag and Referrer-Policy.
 */
export function rewriteResponseHeaders(upstream, frameAncestor) {
  const out = {};
  const csp = [];
  for (const [rawName, value] of Object.entries(upstream)) {
    if (value === undefined) continue;
    const name = rawName.toLowerCase();
    if (HOP_BY_HOP.has(name) || REPLACED_RESPONSE.has(name)) continue;
    if (name === "content-security-policy" || name === "content-security-policy-report-only") {
      for (const v of [].concat(value)) {
        const kept = stripFrameAncestors(v);
        if (!kept) continue;
        if (name === "content-security-policy") csp.push(kept);
        else out[name] = [].concat(out[name] ?? [], kept);
      }
      continue;
    }
    if (name === "set-cookie") {
      const kept = [].concat(value).filter((c) => !isOurCookie(c));
      if (kept.length) out[name] = kept;
      continue;
    }
    out[name] = value;
  }
  const sec = securityHeaders(frameAncestor);
  out["content-security-policy"] = [...csp, sec["content-security-policy"]];
  out["x-robots-tag"] = sec["x-robots-tag"];
  out["referrer-policy"] = sec["referrer-policy"];
  return out;
}

/**
 * Browser request headers -> upstream request headers. Our cookie never reaches the
 * upstream, and we ask for an uncompressed body so HTML can be injected.
 */
export function rewriteRequestHeaders(incoming, { host, upstreamPort, remoteAddress, keepUpgrade = false }) {
  const out = {};
  for (const [rawName, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const name = rawName.toLowerCase();
    if (name.startsWith("x-forwarded-") || name === "forwarded") continue;
    if (HOP_BY_HOP.has(name) && !(keepUpgrade && (name === "connection" || name === "upgrade"))) continue;
    out[name] = value;
  }
  const cookie = stripCookie(incoming.cookie);
  if (cookie) out.cookie = cookie;
  else delete out.cookie;
  if (!keepUpgrade) out["accept-encoding"] = "identity";
  out.host = `127.0.0.1:${upstreamPort}`;
  out["x-forwarded-host"] = host;
  out["x-forwarded-proto"] = "https";
  if (remoteAddress) out["x-forwarded-for"] = remoteAddress;
  return out;
}
