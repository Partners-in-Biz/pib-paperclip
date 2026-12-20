// Admin API on 127.0.0.1:41901. No bearer: every agent and plugin runs as uid `paperclip`,
// so same-uid is the stated boundary (plan rev 5, Quinn). Cheap guards against browsers:
// loopback peers only, the Host header must be the loopback address we listen on (DNS
// rebinding), and any request carrying an Origin header is refused.
//
//   GET  /health
//   GET  /ask?domain=<host>          Caddy on_demand_tls ask: 200 only for live preview hosts
//   GET  /previews
//   POST /previews                   {issueId, companyId, profile, upstreamPort?}
//   POST /previews/:id/token         {userId} -> {token, url, expiresAt}
//   POST /previews/:id/start         {profile: {...}} -> spawns the child (T2; see lifecycle/)
//   POST /previews/:id/run-ended     the agent run ended; idle stop 10 min later
//   POST /previews/:id/stop          verified kill, or `leaked` when the process cannot be verified
//   POST /previews/:id/clear-leaked  `leaked` -> `exited` only when the pid is gone and the leaf is empty
//   POST /previews/:id/snapshot      {path?, width?, height?} -> {name, at, bytes} (T5; 15 s, one at a time)
//   GET  /previews/:id/frames        -> {frames: [{name, at, bytes}]}, oldest first
//   GET  /previews/:id/frames/:name  -> image/png
//   POST /purge                      {issueId} -> {purged}: deletes the issue's frames (issue done/cancelled)

import { ACTIVE_STATUSES } from "./registry.mjs";
import { checkStart, readMemAvailable } from "./guards.mjs";
import { TOKEN_PARAM, mintToken } from "./token.mjs";
import { previewIdFromHost } from "./proxy.mjs";
import { CHILD_PORT_MIN, CHILD_PORT_MAX } from "./lifecycle/ports.mjs";
import { LifecycleError } from "./lifecycle/index.mjs";
import { SnapshotError } from "./snapshot/index.mjs";

export { CHILD_PORT_MIN, CHILD_PORT_MAX };
const MAX_BODY = 16 * 1024;
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const FIELD_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(data);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        const body = text ? JSON.parse(text) : {};
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
        resolve(body);
      } catch {
        reject(Object.assign(new Error("invalid JSON"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

/** The `ask` decision. Any error answers no. */
export function askAllows({ registry, hostSuffix }, domain) {
  try {
    const id = previewIdFromHost(String(domain ?? ""), hostSuffix);
    if (!id) return false;
    const preview = registry.get(id);
    return Boolean(preview && ACTIVE_STATUSES.has(preview.status));
  } catch {
    return false;
  }
}

export function createAdminHandler({ config, registry, keyring, log, lifecycle = null, snapshotter = null, readMem = readMemAvailable, bootTime, now = Date.now }) {
  const hostOf = (id) => `${id}.${config.hostSuffix}`;

  async function route(req, res, url) {
    const parts = url.pathname.split("/").filter(Boolean);
    if (req.method === "GET" && url.pathname === "/ask") {
      const yes = askAllows({ registry, hostSuffix: config.hostSuffix }, url.searchParams.get("domain"));
      log({ event: "ask", answer: yes ? "yes" : "no" });
      res.writeHead(yes ? 200 : 403, { "content-type": "text/plain" });
      return res.end(yes ? "yes" : "no");
    }
    if (req.method === "GET" && url.pathname === "/health") {
      const leaked = registry.list().filter((p) => p.status === "leaked").length;
      return json(res, 200, { ok: registry.usable, registry: registry.status, active: registry.active().length, leaked, isolation: lifecycle?.mode ?? null, bootTime });
    }
    if (req.method === "GET" && url.pathname === "/previews") {
      return json(res, 200, { previews: registry.list() });
    }
    if (req.method === "POST" && url.pathname === "/previews") {
      const body = await readJson(req);
      for (const f of ["issueId", "companyId", "profile"]) {
        if (typeof body[f] !== "string" || !FIELD_RE.test(body[f])) return json(res, 400, { error: "invalid_field", field: f });
      }
      const port = body.upstreamPort ?? null;
      if (port !== null && !(Number.isInteger(port) && port >= CHILD_PORT_MIN && port <= CHILD_PORT_MAX)) {
        return json(res, 400, { error: "invalid_field", field: "upstreamPort" });
      }
      const guard = checkStart({ registry, issueId: body.issueId, readMem, now: now() });
      if (!guard.ok) {
        log({ event: "start_refused", issueId: body.issueId, code: guard.code });
        return json(res, guard.status, { error: guard.code, message: guard.message });
      }
      const { preview, newHost } = registry.upsert({
        issueId: body.issueId,
        companyId: body.companyId,
        profile: body.profile,
        upstreamPort: port,
        now: now(),
      });
      log({ event: "preview_registered", preview: preview.id, issueId: preview.issueId, newHost });
      return json(res, newHost ? 201 : 200, { id: preview.id, host: hostOf(preview.id), newHost });
    }
    if (req.method === "POST" && url.pathname === "/purge") {
      const body = await readJson(req);
      if (typeof body.issueId !== "string" || !FIELD_RE.test(body.issueId)) return json(res, 400, { error: "invalid_field", field: "issueId" });
      const preview = registry.byIssue(body.issueId);
      const purged = preview && snapshotter ? snapshotter.purge(preview.id) : 0;
      log({ event: "purge", issueId: body.issueId, preview: preview?.id ?? null, frames: purged });
      return json(res, 200, { purged });
    }
    if (req.method === "GET" && parts[0] === "previews" && parts[2] === "frames" && (parts.length === 3 || parts.length === 4)) {
      const preview = registry.get(parts[1]);
      if (!preview || !snapshotter) return json(res, 404, { error: "not_found" });
      if (parts.length === 3) return json(res, 200, { frames: snapshotter.frames.list(preview.id) });
      const png = snapshotter.frames.read(preview.id, parts[3]);
      if (!png) return json(res, 404, { error: "not_found" });
      res.writeHead(200, { "content-type": "image/png", "content-length": png.length, "cache-control": "no-store" });
      return res.end(png);
    }
    if (req.method === "POST" && parts[0] === "previews" && parts.length === 3) {
      const preview = registry.get(parts[1]);
      if (!preview) return json(res, 404, { error: "not_found" });
      if (parts[2] === "stop") {
        if (!lifecycle) {
          registry.update(preview.id, { status: "stopped", upstreamPort: null, stoppedAt: now() });
          log({ event: "preview_stopped", preview: preview.id });
          return json(res, 200, { id: preview.id, status: "stopped" });
        }
        const after = await lifecycle.stop(preview.id, "requested");
        return json(res, after.status === "leaked" ? 409 : 200, { id: preview.id, status: after.status, ...(after.leakReason ? { reason: after.leakReason } : {}) });
      }
      if (parts[2] === "clear-leaked") {
        if (!lifecycle) return json(res, 501, { error: "lifecycle_disabled" });
        const cleared = await lifecycle.clearLeaked(preview.id);
        return json(res, 200, { id: cleared.id, status: cleared.status });
      }
      if (parts[2] === "start") {
        if (!lifecycle) return json(res, 501, { error: "lifecycle_disabled" });
        const body = await readJson(req);
        if (body.profile === undefined || body.profile === null) {
          log({ event: "start_refused", preview: preview.id, code: "no_profile" });
          return json(res, 400, { error: "no_profile", message: "No profile given; a preview never starts without one." });
        }
        const started = await lifecycle.start(preview.id, body.profile);
        return json(res, 200, { id: started.id, status: started.status, upstreamPort: started.upstreamPort, isolation: started.mode });
      }
      if (parts[2] === "snapshot") {
        if (!snapshotter) return json(res, 501, { error: "snapshot_disabled" });
        const body = await readJson(req);
        const frame = await snapshotter.snapshot(preview.id, { path: body.path, width: body.width, height: body.height });
        return json(res, 200, frame);
      }
      if (parts[2] === "run-ended") {
        if (!lifecycle) return json(res, 501, { error: "lifecycle_disabled" });
        const p = lifecycle.markRunEnded(preview.id);
        return json(res, 200, { id: p.id, runEndedAt: p.runEndedAt });
      }
      if (parts[2] === "token") {
        const body = await readJson(req);
        if (typeof body.userId !== "string" || !FIELD_RE.test(body.userId)) return json(res, 400, { error: "invalid_field", field: "userId" });
        if (!ACTIVE_STATUSES.has(preview.status)) return json(res, 409, { error: "not_active" });
        const { token, claims } = mintToken(keyring, { previewId: preview.id, userId: body.userId, now: now() });
        log({ event: "token_minted", preview: preview.id, user: body.userId });
        return json(res, 200, {
          token,
          url: `https://${hostOf(preview.id)}/?${TOKEN_PARAM}=${encodeURIComponent(token)}`,
          expiresAt: claims.exp,
        });
      }
    }
    return json(res, 404, { error: "not_found" });
  }

  return function onRequest(req, res) {
    const local = `127.0.0.1:${req.socket.localPort}`;
    const host = String(req.headers.host ?? "").toLowerCase();
    if (!LOOPBACK.has(req.socket.remoteAddress) || (host !== local && host !== `localhost:${req.socket.localPort}`) || req.headers.origin) {
      return json(res, 403, { error: "forbidden" });
    }
    let url;
    try {
      url = new URL(req.url, `http://${local}`);
    } catch {
      return json(res, 400, { error: "bad_request" });
    }
    route(req, res, url).catch((err) => {
      if (url.pathname === "/ask") {
        res.writeHead(403, { "content-type": "text/plain" });
        return res.end("no");
      }
      if (err instanceof SnapshotError) {
        log({ event: "snapshot_refused", path: url.pathname, code: err.code });
        if (!res.headersSent) json(res, err.status, { error: err.code, message: err.message });
        return;
      }
      if (err instanceof LifecycleError) {
        log({ event: "lifecycle_refused", path: url.pathname, code: err.code });
        if (!res.headersSent) json(res, err.status, { error: err.code, message: err.message });
        return;
      }
      log({ event: "admin_error", path: url.pathname, error: err.message });
      if (!res.headersSent) json(res, err.name === "RegistryUnavailableError" ? 503 : Number.isInteger(err.status) ? err.status : 500, { error: err.message });
    });
  };
}
