import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { connect } from "node:net";
import { once } from "node:events";
import { gzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startGateway } from "../src/gateway.mjs";
import { Registry } from "../src/registry.mjs";
import { askAllows } from "../src/admin.mjs";
import { CLIENT_TAG } from "../src/inject.mjs";
import { ConfigError } from "../src/config.mjs";
import { GB, KEY, adminCall, http, tempDir } from "./helpers.mjs";

const SUFFIX = "live.test";
const ORIGIN = "https://paperclip.test";
let gw;
let upstream;
let upstreamPort;
let lastUpstreamReq;
const logs = [];

before(async () => {
  upstream = createServer((req, res) => {
    lastUpstreamReq = { url: req.url, headers: req.headers };
    if (req.url.startsWith("/gz")) {
      res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip", "x-frame-options": "DENY" });
      return res.end(gzipSync("<html><head></head><body>gz</body></html>"));
    }
    if (req.url.startsWith("/asset")) {
      res.writeHead(200, { "content-type": "application/javascript" });
      return res.end("console.log(1)");
    }
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "x-frame-options": "SAMEORIGIN",
      "content-security-policy": "frame-ancestors 'self'; default-src 'self'",
    });
    res.end("<html><head><title>x</title></head><body>hello</body></html>");
  });
  upstream.on("upgrade", (req, socket) => {
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    socket.on("data", (d) => socket.write(d));
  });
  // Child ports must sit in the admin API's 41000-41899 range: try random ports there.
  for (let attempt = 0; ; attempt++) {
    const port = 41000 + Math.floor(Math.random() * 900);
    try {
      upstream.listen(port, "127.0.0.1");
      await once(upstream, "listening");
      break;
    } catch (err) {
      if (err.code !== "EADDRINUSE" || attempt > 20) throw err;
    }
  }
  upstreamPort = upstream.address().port;

  const stateDir = tempDir();
  Registry.init(stateDir);
  gw = await startGateway({
    env: { LIVE_SIGNING_KEY: KEY, LIVE_STATE_DIR: stateDir, LIVE_HOST_SUFFIX: SUFFIX, LIVE_FRAME_ANCESTOR: ORIGIN },
    publicPort: 0,
    adminPort: 0,
    readMem: () => 8 * GB,
    log: (e) => logs.push(JSON.stringify(e)),
  });
});

after(async () => {
  await gw?.close();
  upstream?.closeAllConnections();
  upstream?.close();
});

async function register(issueId, port = upstreamPort) {
  // Stay under the cap of 3: stop the oldest active previews from earlier tests.
  const active = (await adminCall(gw, "GET", "/previews")).json.previews
    .filter((p) => p.status === "registered" || p.status === "running")
    .sort((x, y) => x.startedAt - y.startedAt);
  for (const p of active.slice(0, Math.max(0, active.length - 1))) await adminCall(gw, "POST", `/previews/${p.id}/stop`);
  const r = await adminCall(gw, "POST", "/previews", { issueId, companyId: "co", profile: "storybook", upstreamPort: port });
  assert.ok(r.status === 201 || r.status === 200, JSON.stringify(r.json));
  return r.json;
}

async function tokenFor(id, userId = "user-1") {
  const r = await adminCall(gw, "POST", `/previews/${id}/token`, { userId });
  assert.equal(r.status, 200);
  return r.json;
}

function pub(host, path, headers = {}) {
  return http({ port: gw.publicPort, path, headers: { host, ...headers } });
}

async function exchange(host, token, path = "/") {
  return pub(host, `${path}${path.includes("?") ? "&" : "?"}__live_token=${encodeURIComponent(token)}`);
}

test("token exchange: 302 to the same URL without the token and a __Host-live cookie", async () => {
  const p = await register("issue-ex");
  const { token, url } = await tokenFor(p.id);
  assert.ok(url.startsWith(`https://${p.host}/?__live_token=`));
  const r = await exchange(p.host, token, "/docs?x=1");
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, "/docs?x=1");
  assert.equal(r.headers["referrer-policy"], "no-referrer");
  assert.match(r.headers["set-cookie"][0], /^__Host-live=v1\.[^;]+; Max-Age=1800; Path=\/; Secure; HttpOnly; SameSite=Lax$/);
  const cookie = r.headers["set-cookie"][0].split(";")[0];

  const page = await pub(p.host, "/docs?x=1", { cookie: `${cookie}; app=7` });
  assert.equal(page.status, 200);
  assert.ok(page.body.includes(`<head>${CLIENT_TAG}<title>`), "client injected after <head>");
  assert.equal(page.headers["x-frame-options"], undefined);
  assert.equal(page.headers["content-security-policy"], `default-src 'self', frame-ancestors ${ORIGIN}`);
  assert.equal(page.headers["x-robots-tag"], "noindex, nofollow");
  assert.equal(page.headers["referrer-policy"], "no-referrer");
  assert.equal(lastUpstreamReq.headers.cookie, "app=7", "our cookie is stripped before upstream");
  assert.equal(lastUpstreamReq.headers["accept-encoding"], "identity");
  assert.equal(lastUpstreamReq.headers.host, `127.0.0.1:${upstreamPort}`);

  const gz = await pub(p.host, "/gz", { cookie });
  assert.ok(gz.body.includes(CLIENT_TAG));
  assert.equal(gz.headers["content-encoding"], undefined);
  const asset = await pub(p.host, "/asset.js", { cookie });
  assert.equal(asset.body, "console.log(1)");
  assert.equal(asset.headers["x-robots-tag"], "noindex, nofollow");
});

test("replay refused; wrong-preview token refused; no cookie refused", async () => {
  const a = await register("issue-a");
  const b = await register("issue-b");
  const { token } = await tokenFor(a.id);
  assert.equal((await exchange(a.host, token)).status, 302);
  const replay = await exchange(a.host, token);
  assert.equal(replay.status, 401);
  assert.equal(replay.headers["set-cookie"], undefined);

  const { token: tokA } = await tokenFor(a.id);
  const wrong = await exchange(b.host, tokA);
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers["set-cookie"], undefined);

  assert.equal((await pub(a.host, "/")).status, 401);
  const cookieA = (await exchange(a.host, tokA)).headers["set-cookie"][0].split(";")[0];
  assert.equal((await pub(b.host, "/", { cookie: cookieA })).status, 401, "a's cookie does not open b");
});

test("the 302 never leaves the preview host", async () => {
  const p = await register("issue-redirect");
  for (const path of ["//evil.example/x", "/\\evil.example/x", "///evil.example/x"]) {
    const { token: t } = await tokenFor(p.id);
    const r = await pub(p.host, `${path}?__live_token=${encodeURIComponent(t)}`);
    assert.equal(r.status, 302, path);
    assert.match(r.headers.location, /^\/(?![/\\])/, `${path} -> ${r.headers.location}`);
  }
});

test("token never appears in the log", async () => {
  const p = await register("issue-log");
  const { token } = await tokenFor(p.id);
  await exchange(p.host, token);
  await exchange(p.host, token);
  const all = logs.join("\n");
  assert.ok(!all.includes(token), "raw token logged");
  assert.ok(!all.includes(token.split(".")[2]), "token signature logged");
  assert.ok(all.includes('"exchange":"replay"'));
});

test("robots.txt disallows everything, on any host, without auth", async () => {
  const r = await pub("anything.example", "/robots.txt");
  assert.equal(r.status, 200);
  assert.equal(r.body, "User-agent: *\nDisallow: /\n");
  assert.equal(r.headers["x-robots-tag"], "noindex, nofollow");
});

test("unknown and stopped hosts 404", async () => {
  assert.equal((await pub(`${"f".repeat(32)}.${SUFFIX}`, "/")).status, 404);
  assert.equal((await pub("evil.example", "/")).status, 404);
  const p = await register("issue-stop");
  await adminCall(gw, "POST", `/previews/${p.id}/stop`);
  assert.equal((await pub(p.host, "/")).status, 404);
  assert.equal((await tokenFor(p.id).catch(() => null)), null);
});

test("ask: yes only for live preview hosts", async () => {
  const p = await register("issue-ask");
  const yes = await http({ port: gw.adminPort, path: `/ask?domain=${p.host}`, headers: { host: `127.0.0.1:${gw.adminPort}` } });
  assert.equal(yes.status, 200);
  assert.equal(yes.body, "yes");
  for (const d of [`${"0".repeat(32)}.${SUFFIX}`, "paperclip.test", SUFFIX, "", `${p.id}.other.test`]) {
    const r = await http({ port: gw.adminPort, path: `/ask?domain=${encodeURIComponent(d)}`, headers: { host: `127.0.0.1:${gw.adminPort}` } });
    assert.equal(r.status, 403, d);
  }
  await adminCall(gw, "POST", `/previews/${p.id}/stop`);
  const stopped = await http({ port: gw.adminPort, path: `/ask?domain=${p.host}`, headers: { host: `127.0.0.1:${gw.adminPort}` } });
  assert.equal(stopped.status, 403);
});

test("fail closed: ask answers no when the registry lookup throws", () => {
  const broken = { get() { throw new Error("disk gone"); } };
  assert.equal(askAllows({ registry: broken, hostSuffix: SUFFIX }, `${"a".repeat(32)}.${SUFFIX}`), false);
  const working = { get: () => ({ status: "running" }) };
  assert.equal(askAllows({ registry: working, hostSuffix: SUFFIX }, `${"a".repeat(32)}.${SUFFIX}`), true);
});

test("admin API refuses browser-shaped requests", async () => {
  const withOrigin = await http({ port: gw.adminPort, path: "/health", headers: { host: `127.0.0.1:${gw.adminPort}`, origin: "https://evil.example" } });
  assert.equal(withOrigin.status, 403);
  const rebound = await http({ port: gw.adminPort, path: "/health", headers: { host: "evil.example" } });
  assert.equal(rebound.status, 403);
  const ok = await adminCall(gw, "GET", "/health");
  assert.equal(ok.status, 200);
  assert.equal(ok.json.registry, "ok");
  const bad = await adminCall(gw, "POST", "/previews", { issueId: "../../x", companyId: "c", profile: "p" });
  assert.equal(bad.status, 400);
  const badPort = await adminCall(gw, "POST", "/previews", { issueId: "i", companyId: "c", profile: "p", upstreamPort: 22 });
  assert.equal(badPort.status, 400);
});

function rawUpgrade(host, origin, cookie) {
  return new Promise((resolve, reject) => {
    const s = connect(gw.publicPort, "127.0.0.1", () => {
      s.write(
        `GET /hmr HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          (origin ? `Origin: ${origin}\r\n` : "") +
          (cookie ? `Cookie: ${cookie}\r\n` : "") +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
      );
    });
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString();
      if (buf.includes("\r\n\r\n")) {
        const status = Number(buf.split(" ")[1]);
        if (status === 101) {
          s.write("ping");
          s.once("data", (echo) => {
            s.destroy();
            resolve({ status, echo: echo.toString() });
          });
        } else {
          s.destroy();
          resolve({ status });
        }
      }
    });
    s.on("error", reject);
  });
}

test("WebSocket: Origin must be the preview host, plus a valid session", async () => {
  const p = await register("issue-ws");
  const { token } = await tokenFor(p.id);
  const cookie = (await exchange(p.host, token)).headers["set-cookie"][0].split(";")[0];
  assert.equal((await rawUpgrade(p.host, "https://evil.example", cookie)).status, 403);
  assert.equal((await rawUpgrade(p.host, null, cookie)).status, 403);
  assert.equal((await rawUpgrade(p.host, `https://${p.host}`, null)).status, 401);
  const ok = await rawUpgrade(p.host, `https://${p.host}`, cookie);
  assert.equal(ok.status, 101);
  assert.equal(ok.echo, "ping");
});

test("guards over the admin API: 4th refused with a message", async () => {
  const stateDir = tempDir();
  Registry.init(stateDir);
  const g = await startGateway({
    env: { LIVE_SIGNING_KEY: KEY, LIVE_STATE_DIR: stateDir, LIVE_HOST_SUFFIX: SUFFIX, LIVE_FRAME_ANCESTOR: ORIGIN },
    publicPort: 0,
    adminPort: 0,
    readMem: () => 8 * GB,
    log: () => {},
  });
  try {
    for (const i of [1, 2, 3]) assert.equal((await adminCall(g, "POST", "/previews", { issueId: `g${i}`, companyId: "c", profile: "p" })).status, 201);
    const fourth = await adminCall(g, "POST", "/previews", { issueId: "g4", companyId: "c", profile: "p" });
    assert.equal(fourth.status, 409);
    assert.equal(fourth.json.error, "cap_reached");
    assert.match(fourth.json.message, /Stop one before starting another/);
  } finally {
    await g.close();
  }
});

test("fail closed: missing registry -> health not ok, starts refused", async () => {
  const g = await startGateway({
    env: { LIVE_SIGNING_KEY: KEY, LIVE_STATE_DIR: tempDir(), LIVE_HOST_SUFFIX: SUFFIX, LIVE_FRAME_ANCESTOR: ORIGIN },
    publicPort: 0,
    adminPort: 0,
    readMem: () => 8 * GB,
    log: () => {},
  });
  try {
    const health = await adminCall(g, "GET", "/health");
    assert.equal(health.json.ok, false);
    assert.equal(health.json.registry, "missing");
    const start = await adminCall(g, "POST", "/previews", { issueId: "x", companyId: "c", profile: "p" });
    assert.equal(start.status, 503);
    assert.equal(start.json.error, "registry_unavailable");
  } finally {
    await g.close();
  }
});

test("fail closed: key missing -> gateway does not start", async () => {
  await assert.rejects(startGateway({ env: { LIVE_STATE_DIR: tempDir() }, publicPort: 0, adminPort: 0, log: () => {} }), ConfigError);
  await assert.rejects(startGateway({ env: { LIVE_SIGNING_KEY: "short" }, publicPort: 0, adminPort: 0, log: () => {} }), ConfigError);
  const main = fileURLToPath(new URL("../src/main.mjs", import.meta.url));
  const r = spawnSync(process.execPath, [main], { env: { PATH: process.env.PATH, LIVE_PUBLIC_PORT: "1", LIVE_ADMIN_PORT: "2" }, encoding: "utf8", timeout: 10_000 });
  assert.equal(r.status, 78, r.stderr);
  assert.match(r.stderr, /LIVE_SIGNING_KEY is missing; refusing to start/);
});

test("key rotation end to end: a restart with a new key refuses tokens minted before boot", async () => {
  const stateDir = tempDir();
  Registry.init(stateDir);
  const env = { LIVE_SIGNING_KEY: KEY, LIVE_STATE_DIR: stateDir, LIVE_HOST_SUFFIX: SUFFIX, LIVE_FRAME_ANCESTOR: ORIGIN };
  const g1 = await startGateway({ env, publicPort: 0, adminPort: 0, readMem: () => 8 * GB, log: () => {} });
  const p = (await adminCall(g1, "POST", "/previews", { issueId: "rot", companyId: "c", profile: "p", upstreamPort })).json;
  const old = (await adminCall(g1, "POST", `/previews/${p.id}/token`, { userId: "u" })).json.token;
  await g1.close();
  await new Promise((r) => setTimeout(r, 5));
  const g2 = await startGateway({
    env: { ...env, LIVE_SIGNING_KEY: "n".repeat(40), LIVE_SIGNING_KEY_PREVIOUS: KEY },
    publicPort: 0,
    adminPort: 0,
    readMem: () => 8 * GB,
    log: () => {},
  });
  try {
    const r = await http({ port: g2.publicPort, path: `/?__live_token=${old}`, headers: { host: p.host } });
    assert.equal(r.status, 401, "iat < boot refused even though the key is still accepted");
    const fresh = (await adminCall(g2, "POST", `/previews/${p.id}/token`, { userId: "u" })).json.token;
    assert.equal((await http({ port: g2.publicPort, path: `/?__live_token=${fresh}`, headers: { host: p.host } })).status, 302);
  } finally {
    await g2.close();
  }
});
