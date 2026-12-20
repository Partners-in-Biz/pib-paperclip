// HTML injection hook. T4 ships the real live client; this module owns where it goes.

import { readFileSync } from "node:fs";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

export const CLIENT_PATH = "/__live/client.js";
export const CLIENT_TAG = `<script src="${CLIENT_PATH}" defer></script>`;
export const MAX_HTML_BYTES = 20 * 1024 * 1024;

const CLIENT_SOURCE = readFileSync(new URL("../client/live-client.js", import.meta.url), "utf8");

/** The client script with the parent origin (the only origin it talks to) in front. Served same-origin. */
export function buildClient(parentOrigin) {
  return `globalThis.__PIB_LIVE_CONFIG__=${JSON.stringify({ parentOrigin }).replace(/</g, "\\u003c")};\n${CLIENT_SOURCE}`;
}

export function isHtml(contentType) {
  return /^\s*text\/html\b/i.test(String(contentType ?? ""));
}

/** Default hook: put the client tag right after <head>, else before </body>, else at the end. */
export function injectClient(html) {
  if (html.includes(CLIENT_TAG)) return html;
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head) {
    const at = head.index + head[0].length;
    return html.slice(0, at) + CLIENT_TAG + html.slice(at);
  }
  const body = html.search(/<\/body\s*>/i);
  if (body !== -1) return html.slice(0, body) + CLIENT_TAG + html.slice(body);
  return html + CLIENT_TAG;
}

/**
 * Decodes a body by Content-Encoding (we ask for identity, but an upstream may ignore it).
 * Returns null for an encoding we do not handle, so the caller passes the body through as is.
 */
export function decodeBody(buffer, encoding) {
  const enc = String(encoding ?? "identity").trim().toLowerCase();
  if (enc === "" || enc === "identity") return buffer;
  if (enc === "gzip" || enc === "x-gzip") return gunzipSync(buffer);
  if (enc === "deflate") return inflateSync(buffer);
  if (enc === "br") return brotliDecompressSync(buffer);
  return null;
}
