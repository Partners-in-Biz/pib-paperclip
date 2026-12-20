// T5 snapshotter: resolver lock, timeout kill, snapshot/ containment (fake cgroup root),
// purge on close, 7-day sweep. Tests that need Chromium run when LIVE_TEST_CHROMIUM (or the
// shared Playwright chromium-1248) exists and are skipped otherwise.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Snapshotter, SnapshotError, chromiumArgs, jobOptions } from "../src/snapshot/index.mjs";
import { SNAPSHOT_HOST, SnapshotRelay, requestTarget } from "../src/snapshot/relay.mjs";
import { FrameStore, RETENTION_MS } from "../src/snapshot/frames.mjs";
import { CgroupManager, SNAPSHOT_LEAF } from "../src/lifecycle/cgroup.mjs";
import { startGateway } from "../src/gateway.mjs";
import { Registry } from "../src/registry.mjs";
import { GB, KEY, adminCall, http, tempDir } from "./helpers.mjs";

const DEFAULT_CHROME = join(homedir(), ".cache/ms-playwright/chromium-1248/chrome-linux64/chrome");
const CHROME = process.env.LIVE_TEST_CHROMIUM || (existsSync(DEFAULT_CHROME) ? DEFAULT_CHROME : null);
const needsChrome = CHROME ? {} : { skip: "no Chromium (set LIVE_TEST_CHROMIUM)" };
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const ID = "a".repeat(32);
const DAY = 24 * 60 * 60 * 1000;

const servers = [];
after(() => {
  for (const s of servers) {
    s.closeAllConnections?.();
    s.close();
  }
});

async function listen(handler) {
  const s = createServer(handler);
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  servers.push(s);
  return { server: s, port: s.address().port };
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end && alive(pid)) await new Promise((r) => setTimeout(r, 25));
  return !alive(pid);
}

function stubRegistry(upstreamPort) {
  const preview = { id: ID, issueId: "i1", status: "running", upstreamPort };
  return { get: (id) => (id === ID ? preview : null) };
}

function make({ upstreamPort, cgroup = null, logs = [], ...rest }) {
  const dir = tempDir();
  const frames = new FrameStore({ dir: join(dir, "frames") });
  const snap = new Snapshotter({
    chromiumPath: CHROME,
    registry: stubRegistry(upstreamPort),
    frames,
    cgroup,
    workDir: join(dir, "snapshot"),
    log: (e) => logs.push(e),
    settleMs: 300,
    ...rest,
  });
  return { snap, frames, logs, dir };
}

const pidOf = (logs) => logs.find((e) => e.event === "snapshot_browser_ready")?.pid;

// ---------------------------------------------------------------- no Chromium needed

test("chromium args: every host maps to the relay, CDP over a pipe, no debugging port", () => {
  const args = chromiumArgs({ relayPort: 4321, userDataDir: "/x" });
  assert.ok(args.includes("--host-resolver-rules=MAP * 127.0.0.1:4321"));
  assert.ok(args.includes("--proxy-server=http://127.0.0.1:4321"));
  assert.ok(args.includes("--proxy-bypass-list=<-loopback>"));
  assert.ok(args.includes("--remote-debugging-pipe"));
  assert.ok(!args.some((a) => a.startsWith("--remote-debugging-port")));
  assert.ok(!chromiumArgs({ relayPort: 1, userDataDir: "/x", proxy: false }).some((a) => a.startsWith("--proxy")));
});

test("job options: paths stay on the snapshot host; sizes bounded", () => {
  assert.equal(jobOptions({ path: "/?path=/story/x" }).url, `http://${SNAPSHOT_HOST}/?path=/story/x`);
  for (const path of ["//evil.com/x", "http://127.0.0.1:1/", "x", "/a b", "/\\evil"]) {
    assert.throws(() => jobOptions({ path }), (e) => e instanceof SnapshotError && e.status === 400, path);
  }
  assert.throws(() => jobOptions({ width: 99999 }), SnapshotError);
  assert.throws(() => jobOptions({ height: "800" }), SnapshotError);
});

test("relay: forwards only the snapshot host of the active job; CONNECT refused", async () => {
  const hits = [];
  const target = await listen((req, res) => {
    hits.push({ url: req.url, host: req.headers.host });
    res.end("ok");
  });
  const relay = new SnapshotRelay();
  const port = await relay.listen();
  const send = (opts) =>
    new Promise((resolve, reject) => {
      const r = request({ host: "127.0.0.1", port, ...opts }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      r.on("error", reject);
      r.end();
    });
  try {
    assert.equal(await send({ path: "/", headers: { host: SNAPSHOT_HOST } }), 403, "no job open");
    relay.open(target.port);
    assert.equal(await send({ path: "/a?b=1", headers: { host: SNAPSHOT_HOST } }), 200);
    assert.equal(await send({ path: `http://${SNAPSHOT_HOST}/proxy-form`, headers: { host: SNAPSHOT_HOST } }), 200);
    assert.equal(await send({ path: "/", headers: { host: "127.0.0.1:41901" } }), 403);
    assert.equal(await send({ path: "http://127.0.0.1:41901/previews", headers: { host: "127.0.0.1:41901" } }), 403);
    assert.equal(await send({ path: "/", headers: { host: `${SNAPSHOT_HOST}:8080` } }), 403);
    assert.deepEqual(hits, [
      { url: "/a?b=1", host: `127.0.0.1:${target.port}` },
      { url: "/proxy-form", host: `127.0.0.1:${target.port}` },
    ]);
    const connect = await new Promise((resolve) => {
      const r = request({ host: "127.0.0.1", port, method: "CONNECT", path: "127.0.0.1:41901" });
      r.on("connect", (res, socket) => {
        socket.destroy();
        resolve(res.statusCode);
      });
      r.on("response", (res) => resolve(res.statusCode));
      r.end();
    });
    assert.equal(connect, 403);
    assert.equal(requestTarget({ url: "https://x/", headers: {} }), null);
  } finally {
    await relay.close();
  }
});

test("7-day sweep deletes frames older than 7 days and keeps newer ones", () => {
  const dir = tempDir();
  let t = Date.UTC(2026, 11, 1);
  const store = new FrameStore({ dir, now: () => t });
  const old = store.save(ID, PNG_MAGIC);
  t += 6 * DAY;
  const recent = store.save(ID, PNG_MAGIC);
  const other = "b".repeat(32);
  store.save(other, PNG_MAGIC);
  t = old.at + RETENTION_MS + 1;
  assert.equal(store.sweep(), 1);
  assert.deepEqual(store.list(ID).map((f) => f.name), [recent.name]);
  t = recent.at + RETENTION_MS + 1;
  assert.equal(store.sweep(), 2);
  assert.deepEqual(store.list(ID), []);
  assert.equal(existsSync(join(dir, ID)), false, "empty preview dir removed");
  assert.equal(existsSync(join(dir, other)), false);
});

test("frame store: per-preview cap, names cannot traverse", () => {
  let t = 1_700_000_000_000;
  const store = new FrameStore({ dir: tempDir(), now: () => t++, maxPerPreview: 3 });
  const saved = [1, 2, 3, 4, 5].map(() => store.save(ID, PNG_MAGIC));
  assert.deepEqual(store.list(ID).map((f) => f.name), saved.slice(2).map((f) => f.name));
  assert.equal(store.read(ID, "../registry.json"), null);
  assert.equal(store.read(ID, saved[4].name).equals(PNG_MAGIC), true);
  assert.throws(() => store.save("../x", PNG_MAGIC));
});

test("purge on close: POST /purge {issueId} deletes the issue's frames; the boot sweep runs", async () => {
  const stateDir = tempDir();
  Registry.init(stateDir);
  // A frame from 8 days ago is on disk before boot: the boot sweep removes it.
  const staleDir = join(stateDir, "frames", "c".repeat(32));
  mkdirSync(staleDir, { recursive: true });
  writeFileSync(join(staleDir, `${String(Date.now() - 8 * DAY).padStart(13, "0")}-00000000.png`), PNG_MAGIC);
  const g = await startGateway({
    env: { LIVE_SIGNING_KEY: KEY, LIVE_STATE_DIR: stateDir, LIVE_CGROUP_ROOT: "off" },
    publicPort: 0,
    adminPort: 0,
    readMem: () => 8 * GB,
    log: () => {},
  });
  try {
    assert.equal(existsSync(staleDir), false);
    const a = (await adminCall(g, "POST", "/previews", { issueId: "issue-a", companyId: "c", profile: "p" })).json.id;
    const b = (await adminCall(g, "POST", "/previews", { issueId: "issue-b", companyId: "c", profile: "p" })).json.id;
    g.frames.save(a, PNG_MAGIC);
    const fa = g.frames.save(a, PNG_MAGIC);
    g.frames.save(b, PNG_MAGIC);
    const list = await adminCall(g, "GET", `/previews/${a}/frames`);
    assert.equal(list.json.frames.length, 2);
    const one = await http({ port: g.adminPort, path: `/previews/${a}/frames/${fa.name}`, headers: { host: `127.0.0.1:${g.adminPort}` } });
    assert.equal(one.status, 200);
    assert.equal(one.headers["content-type"], "image/png");
    assert.equal((await adminCall(g, "GET", `/previews/${a}/frames/..%2Fregistry.json`)).status, 404);

    const purge = await adminCall(g, "POST", "/purge", { issueId: "issue-a" });
    assert.equal(purge.status, 200);
    assert.equal(purge.json.purged, 2);
    assert.equal(existsSync(join(stateDir, "frames", a)), false);
    assert.deepEqual((await adminCall(g, "GET", `/previews/${a}/frames`)).json.frames, []);
    assert.equal(g.frames.list(b).length, 1, "other issues keep their frames");
    assert.equal((await adminCall(g, "POST", "/purge", { issueId: "unknown" })).json.purged, 0);
    assert.equal((await adminCall(g, "POST", "/purge", { issueId: "../x" })).status, 400);
    // No Chromium configured: snapshots answer 501, never a crash.
    assert.equal((await adminCall(g, "POST", `/previews/${a}/snapshot`, {})).status, 501);
  } finally {
    await g.close();
  }
});

// ---------------------------------------------------------------- real Chromium

for (const [label, proxy] of [["resolver lock alone", false], ["resolver lock + proxy (shipped)", true]]) {
test(`${label}: the page reaches its own preview and no other loopback port`, needsChrome, async () => {
  const canaryHits = [];
  const canary = await listen((req, res) => {
    canaryHits.push(`${req.headers.host}${req.url}`);
    res.end("x");
  });
  const c = canary.port;
  const previewHits = [];
  const preview = await listen((req, res) => {
    previewHits.push(req.url);
    if (req.url === "/") {
      res.setHeader("content-type", "text/html");
      return res.end(`<!doctype html><body style="background:#2a7">preview
        <img src="/own.png">
        <img src="http://127.0.0.1:${c}/ip"><img src="http://localhost:${c}/localhost">
        <img src="http://[::1]:${c}/v6"><img src="http://0.0.0.0:${c}/zero">
        <img src="http://2130706433:${c}/int"><img src="http://example.com/external">
        <script>for (const u of ["http://127.0.0.1:${c}/fetch", "http://localhost:${c}/fetch2"]) fetch(u).catch(() => {});
        new WebSocket("ws://127.0.0.1:${c}/ws");</script></body>`);
    }
    res.statusCode = 404;
    res.end();
  });
  const { snap, frames } = make({ upstreamPort: preview.port, proxy });
  try {
    const frame = await snap.snapshot(ID);
    assert.ok(frames.read(ID, frame.name).subarray(0, 4).equals(PNG_MAGIC));
    assert.deepEqual(canaryHits, [], "nothing reached the other loopback port");
    assert.ok(previewHits.includes("/own.png"), "same-origin subresource reached the preview");
    assert.ok(snap.relay.refused.some((r) => r.startsWith(`127.0.0.1:${c}`)), "relay refused the IP-literal request");
  } finally {
    await snap.close();
  }
});
}

test("timeout kills the job: Chromium is killed and the next job gets a fresh one", needsChrome, async () => {
  const preview = await listen((req, res) => {
    if (req.url === "/hang") return; // never answers
    res.setHeader("content-type", "text/html");
    res.end("<body>ok</body>");
  });
  const { snap, logs, frames } = make({ upstreamPort: preview.port, jobTimeoutMs: 2000 });
  try {
    const t0 = Date.now();
    await assert.rejects(snap.snapshot(ID, { path: "/hang" }), (e) => e.code === "snapshot_timeout" && e.status === 504);
    assert.ok(Date.now() - t0 < 6000);
    const pid = pidOf(logs);
    assert.ok(pid);
    assert.ok(await waitDead(pid), "Chromium is gone after the timeout");
    assert.equal(snap.browser, null);
    assert.equal(frames.list(ID).length, 0);

    logs.length = 0;
    const frame = await snap.snapshot(ID);
    assert.ok(frame.bytes > 0);
    assert.notEqual(pidOf(logs), pid, "a new Chromium");
  } finally {
    await snap.close();
  }
});

test("containment: with a (fake) cgroup root Chromium joins snapshot/ before it loads a page", needsChrome, async () => {
  const root = tempDir();
  writeFileSync(join(root, "cgroup.controllers"), "cpu memory pids\n");
  const cgroup = new CgroupManager({ root });
  assert.equal(cgroup.init(), "cgroup");
  const preview = await listen((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end("<body>ok</body>");
  });
  const { snap, logs } = make({ upstreamPort: preview.port, cgroup });
  try {
    await snap.snapshot(ID);
    const pid = pidOf(logs);
    const leaf = join(root, SNAPSHOT_LEAF);
    assert.equal(readFileSync(join(leaf, "cgroup.procs"), "utf8").trim(), String(pid), "the wrapper wrote Chromium's own pid");
    assert.equal(readFileSync(join(leaf, "memory.max"), "utf8"), String(1024 ** 3));
    assert.equal(readFileSync(join(leaf, "pids.max"), "utf8"), "256");
    const events = logs.map((e) => e.event);
    const joined = events.indexOf("snapshot_browser_joined");
    assert.ok(joined !== -1 && joined < events.indexOf("snapshot_navigate"), "joined before the first navigation");
    await snap.killBrowser("test");
    assert.equal(readFileSync(join(leaf, "cgroup.kill"), "utf8"), "1", "stop writes cgroup.kill");
    assert.ok(await waitDead(pid));
  } finally {
    await snap.close();
  }
});

test("containment fails closed: Chromium outside snapshot/ never loads a page", needsChrome, async () => {
  const root = tempDir();
  writeFileSync(join(root, "cgroup.controllers"), "memory pids\n");
  const cgroup = new CgroupManager({ root });
  cgroup.init();
  // A leaf whose procs file swallows the pid (as if the kernel moved it elsewhere).
  cgroup.snapshotPids = () => [];
  const preview = await listen((req, res) => res.end("<body>ok</body>"));
  const { snap, logs } = make({ upstreamPort: preview.port, cgroup });
  try {
    await assert.rejects(snap.snapshot(ID), (e) => e.code === "snapshot_containment_failed");
    assert.ok(!logs.some((e) => e.event === "snapshot_navigate"));
  } finally {
    await snap.close();
  }
});

test("purge during a running job: the frame is discarded", needsChrome, async () => {
  let snapRef;
  const preview = await listen((req, res) => {
    snapRef.purge(ID); // the issue closes while the page loads
    res.setHeader("content-type", "text/html");
    res.end("<body>ok</body>");
  });
  const { snap, frames } = make({ upstreamPort: preview.port });
  snapRef = snap;
  try {
    await assert.rejects(snap.snapshot(ID), (e) => e.code === "purged");
    assert.equal(frames.list(ID).length, 0);
  } finally {
    await snap.close();
  }
});
