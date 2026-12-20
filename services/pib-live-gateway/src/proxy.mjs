// Public listener (127.0.0.1:41900, behind Caddy): host routing, token -> cookie exchange,
// header rules, HTML injection and WebSocket (HMR) pass-through with an Origin check.

import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { ACTIVE_STATUSES, ID_RE } from "./registry.mjs";
import { rewriteRequestHeaders, rewriteResponseHeaders, securityHeaders } from "./headers.mjs";
import { CLIENT_PATH, MAX_HTML_BYTES, buildClient, decodeBody, injectClient, isHtml } from "./inject.mjs";
import {
  TOKEN_PARAM,
  TokenError,
  mintSession,
  readCookie,
  sessionCookie,
  verifySession,
  verifyToken,
} from "./token.mjs";

const VIEW_TOUCH_MS = 60 * 1000;
const ROBOTS = "User-agent: *\nDisallow: /\n";

/** "<32 hex>.<suffix>" (any port stripped) -> preview id, else null. */
export function previewIdFromHost(hostHeader, suffix) {
  if (typeof hostHeader !== "string") return null;
  const host = hostHeader.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  const tail = `.${suffix}`;
  if (!host.endsWith(tail)) return null;
  const label = host.slice(0, -tail.length);
  return ID_RE.test(label) ? label : null;
}

export function createPublicHandlers({ config, registry, keyring, bootTime, jtiStore, log, injectHtml = injectClient, now = Date.now }) {
  const sec = securityHeaders(config.frameAncestor);
  const clientJs = buildClient(config.frameAncestor);

  function send(res, status, body, extra = {}) {
    res.writeHead(status, { ...sec, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...extra });
    res.end(body);
  }

  function resolve(req) {
    const id = previewIdFromHost(req.headers.host, config.hostSuffix);
    if (!id) return { error: [404, "Unknown host.\n"] };
    const host = `${id}.${config.hostSuffix}`;
    const preview = registry.get(id);
    if (!preview || !ACTIVE_STATUSES.has(preview.status)) return { id, host, error: [404, "No live preview here.\n"] };
    return { id, host, preview };
  }

  function touchViewer(preview) {
    const t = now();
    if (!preview.lastViewerAt || t - preview.lastViewerAt > VIEW_TOUCH_MS) {
      try {
        registry.update(preview.id, { lastViewerAt: t });
      } catch {
        // A registry write failure must not break viewing; lifecycle (T2) reports it.
      }
    }
  }

  function onRequest(req, res) {
    let url;
    try {
      url = new URL(req.url, "http://placeholder");
    } catch {
      return send(res, 400, "Bad request.\n");
    }
    const finish = (status, extra = {}) => log({ event: "request", path: url.pathname, status, ...extra });
    if (url.pathname === "/robots.txt") {
      finish(200);
      return send(res, 200, ROBOTS);
    }
    const r = resolve(req);
    if (r.error) {
      finish(r.error[0], { preview: r.id ?? null });
      return send(res, ...r.error);
    }
    const { preview, host } = r;

    if (url.searchParams.has(TOKEN_PARAM)) {
      const token = url.searchParams.get(TOKEN_PARAM);
      url.searchParams.delete(TOKEN_PARAM);
      try {
        const claims = verifyToken(keyring, token, { previewId: preview.id, bootTime, jtiStore, now: now() });
        const session = mintSession(keyring, { previewId: preview.id, userId: claims.userId, now: now() });
        finish(302, { preview: preview.id, user: claims.userId, exchange: "ok" });
        touchViewer(preview);
        // Collapse leading slashes so "//other.host/" stays on this host (no open redirect).
        const location = url.pathname.replace(/^[/\\]+/, "/") + url.search;
        return send(res, 302, "", { location, "set-cookie": sessionCookie(session) });
      } catch (err) {
        const code = err instanceof TokenError ? err.code : "error";
        finish(401, { preview: preview.id, exchange: code });
        return send(res, 401, "This live link has expired or was already used. Reopen it from the task.\n");
      }
    }

    const session = verifySession(keyring, readCookie(req.headers.cookie), { previewId: preview.id, now: now() });
    if (!session) {
      finish(401, { preview: preview.id });
      return send(res, 401, "Open this preview from its task in Paperclip.\n");
    }
    touchViewer(preview);

    if (url.pathname === CLIENT_PATH) {
      finish(200, { preview: preview.id });
      return send(res, 200, clientJs, { "content-type": "text/javascript; charset=utf-8" });
    }
    if (!preview.upstreamPort) {
      finish(503, { preview: preview.id });
      return send(res, 503, "The preview is starting.\n", { "retry-after": "2" });
    }

    const upstream = httpRequest({
      host: "127.0.0.1",
      port: preview.upstreamPort,
      method: req.method,
      path: url.pathname + url.search,
      headers: rewriteRequestHeaders(req.headers, {
        host,
        upstreamPort: preview.upstreamPort,
        remoteAddress: req.socket.remoteAddress,
      }),
    });
    upstream.on("error", () => {
      finish(502, { preview: preview.id });
      if (!res.headersSent) send(res, 502, "The preview is not reachable.\n");
      else res.destroy();
    });
    upstream.on("response", (up) => {
      const headers = rewriteResponseHeaders(up.headers, config.frameAncestor, { publicHost: host, upstreamPort: preview.upstreamPort });
      const injectable = isHtml(up.headers["content-type"]) && req.method !== "HEAD" && up.statusCode !== 204 && up.statusCode !== 304;
      if (!injectable) {
        finish(up.statusCode, { preview: preview.id });
        res.writeHead(up.statusCode, headers);
        up.pipe(res);
        return;
      }
      const chunks = [];
      let size = 0;
      up.on("data", (c) => {
        size += c.length;
        if (size > MAX_HTML_BYTES) {
          up.destroy();
          if (!res.headersSent) send(res, 502, "The page is too large to preview.\n");
          return;
        }
        chunks.push(c);
      });
      up.on("end", () => {
        if (res.headersSent) return;
        const raw = Buffer.concat(chunks);
        let decoded;
        try {
          decoded = decodeBody(raw, up.headers["content-encoding"]);
        } catch {
          decoded = null;
        }
        if (decoded === null) {
          finish(up.statusCode, { preview: preview.id, injected: false });
          res.writeHead(up.statusCode, { ...headers, "content-length": raw.length });
          return res.end(raw);
        }
        const body = Buffer.from(injectHtml(decoded.toString("utf8"), preview));
        delete headers["content-encoding"];
        delete headers.etag;
        headers["content-length"] = body.length;
        finish(up.statusCode, { preview: preview.id, injected: true });
        res.writeHead(up.statusCode, headers);
        res.end(body);
      });
      up.on("error", () => res.destroy());
    });
    req.pipe(upstream);
  }

  function reject(socket, status, reason) {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }

  // Upgraded sockets leave the HTTP server's connection tracking; keep them so close() can end them.
  const tunnels = new Set();

  function closeTunnels() {
    for (const s of tunnels) s.destroy();
    tunnels.clear();
  }

  function onUpgrade(req, socket, head) {
    socket.on("error", () => socket.destroy());
    tunnels.add(socket);
    socket.on("close", () => tunnels.delete(socket));
    const path = (req.url ?? "/").split("?")[0];
    const r = resolve(req);
    if (r.error) {
      log({ event: "upgrade", path, status: r.error[0] });
      return reject(socket, r.error[0], "Not Found");
    }
    const { preview, host } = r;
    const origin = String(req.headers.origin ?? "").toLowerCase();
    if (origin !== `https://${host}`) {
      log({ event: "upgrade", path, preview: preview.id, status: 403, reason: "origin" });
      return reject(socket, 403, "Forbidden");
    }
    if (!verifySession(keyring, readCookie(req.headers.cookie), { previewId: preview.id, now: now() })) {
      log({ event: "upgrade", path, preview: preview.id, status: 401 });
      return reject(socket, 401, "Unauthorized");
    }
    if (!preview.upstreamPort) return reject(socket, 503, "Service Unavailable");
    const headers = rewriteRequestHeaders(req.headers, {
      host,
      upstreamPort: preview.upstreamPort,
      remoteAddress: req.socket.remoteAddress,
      keepUpgrade: true,
    });
    const upstream = connect(preview.upstreamPort, "127.0.0.1", () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (const [k, v] of Object.entries(headers)) for (const item of [].concat(v)) lines.push(`${k}: ${item}`);
      upstream.write(lines.join("\r\n") + "\r\n\r\n");
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
      log({ event: "upgrade", path, preview: preview.id, status: 101 });
    });
    upstream.on("error", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
  }

  return { onRequest, onUpgrade, closeTunnels };
}
