// The snapshot relay: the only endpoint the snapshot Chromium can reach.
//
// Chromium starts with --host-resolver-rules="MAP * 127.0.0.1:<relay port>", which sends every
// host it resolves to this listener, IP literals included (127.0.0.1:<other port>, [::1],
// 0.0.0.0, localhost, 2130706433 all map here; checked on chromium-1248). It also uses the relay
// as its HTTP proxy, so a path that skips the resolver still lands here.
//
// The relay forwards a request only when:
//   - a job is active (one job at a time), and
//   - the request is for the snapshot host (SNAPSHOT_HOST, port 80).
// It then sends it to 127.0.0.1:<that job's preview port>, with Host rewritten to
// 127.0.0.1:<port> (Storybook/Vite refuse other hosts). Everything else gets 403, and CONNECT
// is always refused. So a page can reach its own preview and nothing else on loopback.
//
// Same-uid boundary as the admin API: any local process could also connect here, but only
// while a job runs, and only to that job's preview.

import { createServer, request } from "node:http";
import { connect } from "node:net";
import { once } from "node:events";

export const SNAPSHOT_HOST = "snapshot.pib-live.invalid";
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);

/** {host, path} of a request in origin form ("/x" + Host) or proxy form ("http://h/x"). */
export function requestTarget(req) {
  const raw = req.url ?? "";
  if (raw.startsWith("/")) {
    return { host: String(req.headers.host ?? "").toLowerCase(), path: raw };
  }
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:") return null;
    return { host: u.host.toLowerCase(), path: `${u.pathname}${u.search}` };
  } catch {
    return null;
  }
}

export class SnapshotRelay {
  constructor({ log = () => {} } = {}) {
    this.log = log;
    this.job = null;
    this.refused = [];
    this.server = createServer((req, res) => this.onRequest(req, res));
    this.server.on("upgrade", (req, socket, head) => this.onUpgrade(req, socket, head));
    this.server.on("connect", (req, socket) => {
      this.refuse(`CONNECT ${req.url}`);
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    });
    this.sockets = new Set();
    this.server.on("connection", (s) => {
      this.sockets.add(s);
      s.on("close", () => this.sockets.delete(s));
    });
  }

  async listen() {
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    this.port = this.server.address().port;
    return this.port;
  }

  /** Opens the relay for one job. */
  open(upstreamPort) {
    this.job = { upstreamPort };
  }

  /** Closes it again and drops any connection still open to the preview. */
  closeJob() {
    this.job = null;
    for (const s of this.sockets) s.destroy();
  }

  refuse(what) {
    this.refused.push(what);
    if (this.refused.length > 100) this.refused.shift();
    this.log({ event: "snapshot_relay_refused", target: what.slice(0, 200) });
  }

  allowed(req) {
    const t = requestTarget(req);
    if (!this.job || !t || t.host !== SNAPSHOT_HOST) {
      this.refuse(t ? `${t.host}${t.path}` : String(req.url));
      return null;
    }
    return t;
  }

  headersFor(req) {
    const port = this.job.upstreamPort;
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) headers[k] = v;
    headers.host = `127.0.0.1:${port}`;
    if (headers.origin) headers.origin = `http://127.0.0.1:${port}`;
    if (headers.referer) delete headers.referer;
    return headers;
  }

  onRequest(req, res) {
    const t = this.allowed(req);
    if (!t) {
      res.writeHead(403, { "content-type": "text/plain", connection: "close" });
      return res.end("forbidden");
    }
    const up = request({ host: "127.0.0.1", port: this.job.upstreamPort, method: req.method, path: t.path, headers: this.headersFor(req) }, (ur) => {
      const headers = {};
      for (const [k, v] of Object.entries(ur.headers)) if (!HOP.has(k)) headers[k] = v;
      res.writeHead(ur.statusCode ?? 502, headers);
      ur.pipe(res);
    });
    up.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end("bad gateway");
    });
    req.pipe(up);
  }

  onUpgrade(req, socket, head) {
    const t = this.allowed(req);
    if (!t) return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    const headers = this.headersFor(req);
    headers.connection = "Upgrade";
    headers.upgrade = req.headers.upgrade;
    const up = connect(this.job.upstreamPort, "127.0.0.1", () => {
      const lines = [`${req.method} ${t.path} HTTP/1.1`];
      for (const [k, v] of Object.entries(headers)) for (const one of [].concat(v)) lines.push(`${k}: ${one}`);
      up.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head?.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    const done = () => {
      up.destroy();
      socket.destroy();
    };
    up.on("error", done);
    socket.on("error", done);
    socket.on("close", done);
  }

  async close() {
    this.closeJob();
    await new Promise((r) => this.server.close(() => r()));
  }
}
