// Opt-in acceptance (PAR-21273): the real Storybook through the gateway, driven by Chromium
// over CDP. Skipped unless LIVE_TEST_STORYBOOK=<abs path to the worktree's ui/> and
// LIVE_TEST_CHROMIUM=<abs chromium path> are set. Uses <id>.localhost as the host suffix so
// Chromium treats the page as a secure context (the __Host- cookie needs it) and resolves it.
//
// Proves: iframe.html is 200 through the gateway (T1 Host rewrite); editing a story updates
// the page through the proxied HMR socket, with no full reload; the browser never opens a
// WebSocket to the child port.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import tls from "node:tls";
import net from "node:net";
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Registry } from "../src/registry.mjs";
import { startGateway } from "../src/gateway.mjs";
import { GB, KEY, adminCall, tempDir } from "./helpers.mjs";

const UI = process.env.LIVE_TEST_STORYBOOK;
const CHROME = process.env.LIVE_TEST_CHROMIUM;
const skip = !UI || !CHROME || !existsSync(UI) ? "set LIVE_TEST_STORYBOOK and LIVE_TEST_CHROMIUM to run" : false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(250);
  }
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.handlers = [];
    this.ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id && this.pending.has(d.id)) {
        const { resolve, reject } = this.pending.get(d.id);
        this.pending.delete(d.id);
        d.error ? reject(new Error(d.error.message)) : resolve(d.result);
      } else for (const h of this.handlers) h(d);
    };
  }
  ready() {
    return new Promise((r) => (this.ws.onopen = r));
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
}

test("real Storybook through the gateway: iframe 200, HMR through the proxied sockets", { skip, timeout: 240000 }, async (t) => {
  const storyDir = join(UI, "storybook/stories/overview");
  const storyFile = join(storyDir, "t8-live-probe.stories.tsx");
  const story = (text) =>
    `import type { Meta, StoryObj } from "@storybook/react-vite";\nconst Live = () => <p id="t8-text">${text}</p>;\nconst meta: Meta<typeof Live> = { id: "overview-t8-live-probe", title: "Overview/T8 Live Probe", component: Live, parameters: { paperclip: { capabilities: [], implementation: "guide", boundary: "static", notes: "T8 live test probe, deleted after the run.", exception: "Shared foundations or contributor guide; no single business capability owns this suite." } } };\nexport default meta;\nexport const Probe: StoryObj<typeof Live> = {};\n`;
  writeFileSync(storyFile, story("before-edit"));

  const logs = [];
  const stateDir = tempDir();
  Registry.init(stateDir);
  const gw = await startGateway({
    env: { LIVE_SIGNING_KEY: KEY, LIVE_STATE_DIR: stateDir, LIVE_HOST_SUFFIX: "localhost", LIVE_CGROUP_ROOT: "off" },
    publicPort: 0,
    adminPort: 0,
    readMem: () => 8 * GB,
    log: (e) => logs.push(JSON.stringify(e)),
  });
  let chrome;
  let front;
  let id;
  const profileDir = tempDir();
  try {
    const p = (await adminCall(gw, "POST", "/previews", { issueId: "t8sb", companyId: "co", profile: "storybook" })).json;
    id = p.id;
    const started = await adminCall(gw, "POST", `/previews/${id}/start`, {
      profile: {
        name: "storybook",
        command: ["storybook", "dev", "-p", "$PORT", "-c", "storybook/.storybook", "--ci", "--no-open"],
        cwd: UI,
        env: { PIB_LIVE_HMR_CLIENT_PORT: "443", STORYBOOK_DISABLE_TELEMETRY: "1" },
        nodeEnv: "development",
        limits: { memoryMax: 4 * GB },
      },
    });
    assert.equal(started.status, 200, started.body);
    const childPort = (await adminCall(gw, "GET", "/previews")).json.previews.find((x) => x.id === id).upstreamPort;
    const { token } = (await adminCall(gw, "POST", `/previews/${id}/token`, { userId: "u" })).json;

    // Production is https on 443 behind Caddy. Reproduce that for the browser: a TLS front
    // (self-signed) in front of the gateway's public port, and Chromium maps *.localhost:443
    // to it, so the page origin is https://<host> and the HMR clientPort 443 is the real one.
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-keyout", join(profileDir, "k.pem"), "-out", join(profileDir, "c.pem")], { stdio: "ignore" });
    front = tls.createServer({ key: readFileSync(join(profileDir, "k.pem")), cert: readFileSync(join(profileDir, "c.pem")) }, (c) => {
      const up = net.connect(gw.publicPort, "127.0.0.1");
      c.pipe(up).pipe(c);
      c.on("error", () => up.destroy());
      up.on("error", () => c.destroy());
    });
    await new Promise((r) => front.listen(0, "127.0.0.1", r));
    const frontPort = front.address().port;
    chrome = spawn(CHROME, ["--headless=new", "--no-sandbox", "--ignore-certificate-errors", `--host-resolver-rules=MAP *.localhost 127.0.0.1:${frontPort}`, "--remote-debugging-port=0", `--user-data-dir=${profileDir}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
    const wsUrl = await new Promise((resolve, reject) => {
      let buf = "";
      chrome.stderr.on("data", (d) => {
        buf += d;
        const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
        if (m) resolve(m[1]);
      });
      chrome.on("exit", () => reject(new Error("chromium exited")));
    });
    const cdp = new Cdp(wsUrl);
    await cdp.ready();
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const sockets = [];
    const navigations = [];
    const wsFrames = [];
    cdp.handlers.push((d) => {
      if (d.sessionId !== sessionId) return;
      if (d.method === "Network.webSocketFrameReceived") wsFrames.push(String(d.params.response.payloadData).slice(0, 160));
      if (/^Network\.webSocket(Closed|HandshakeResponseReceived|FrameError)/.test(d.method)) wsFrames.push(`${d.method} ${JSON.stringify(d.params.response?.status ?? d.params.errorMessage ?? "")}`);
      if (d.method === "Network.webSocketCreated") sockets.push(d.params.url);
      if (d.method === "Page.frameNavigated" && !d.params.frame.parentId) navigations.push(d.params.frame.url);
    });
    await cdp.send("Network.enable", {}, sessionId);
    await cdp.send("Page.enable", {}, sessionId);
    const evalIn = async (expression) => (await cdp.send("Runtime.evaluate", { expression, returnByValue: true }, sessionId)).result.value;

    // Storybook's first build takes a while; wait until the gateway serves iframe.html.
    const base = `https://${p.host}`;
    await cdp.send("Page.navigate", { url: `${base}/?__live_token=${encodeURIComponent(token)}` }, sessionId);
    await sleep(500);
    const probeUrl = `${base}/iframe.html?id=overview-t8-live-probe--probe&viewMode=story`;
    await until(
      async () => {
        await cdp.send("Page.navigate", { url: probeUrl }, sessionId);
        await sleep(1500);
        return (await evalIn(`document.getElementById("t8-text")?.textContent`)) === "before-edit";
      },
      150000,
      "story rendered through the gateway",
    ).catch(async (e) => {
      t.diagnostic(`child log: ${(() => { try { return readFileSync(join(stateDir, "logs", `${id}.log`), "utf8").slice(0, 1800); } catch { return "none"; } })()}`);
      t.diagnostic(`preview=${JSON.stringify((await adminCall(gw, "GET", "/previews")).json.previews)} logs=${logs.slice(-8).join(" ")}`);
      t.diagnostic(`url=${await evalIn("location.href")} body=${String(await evalIn("document.body?.innerText")).slice(0, 400)} sockets=${JSON.stringify(sockets)}`);
      throw e;
    });
    const status = await evalIn(`performance.getEntriesByType("navigation")[0].responseStatus`);
    assert.equal(status, 200, "iframe.html status");

    await evalIn(`window.__t8marker = "alive"`);
    const domBefore = await evalIn(`document.getElementById("t8-text").outerHTML`);
    const navsBefore = navigations.length;
    writeFileSync(storyFile, story("after-edit"));
    await until(async () => (await evalIn(`document.getElementById("t8-text")?.textContent`)) === "after-edit", 30000, "HMR update applied").catch(async (e) => {
      t.diagnostic(`FAIL sockets=${JSON.stringify(sockets)} navs=${navigations.length - navsBefore} marker=${await evalIn("window.__t8marker")} text=${await evalIn(`document.getElementById("t8-text")?.textContent`)} frames=${JSON.stringify(wsFrames.slice(-8))}`);
      throw e;
    });
    const domAfter = await evalIn(`document.getElementById("t8-text").outerHTML`);
    const marker = await evalIn(`window.__t8marker`);

    t.diagnostic(`WS list: ${JSON.stringify(sockets)}`);
    t.diagnostic(`DOM before: ${domBefore}`);
    t.diagnostic(`DOM after:  ${domAfter}`);
    assert.equal(marker, "alive", "no full reload (window marker survived)");
    assert.equal(navigations.length, navsBefore, "no navigation after the edit");
    assert.ok(sockets.some((s) => new URL(s).pathname === "/"), "Vite HMR socket opened");
    assert.ok(sockets.some((s) => s.includes("/storybook-server-channel")), "Storybook channel socket opened");
    for (const s of sockets) {
      const u = new URL(s);
      assert.equal(u.host, p.host, `socket ${s} goes through the gateway host (wss, port 443)`);
      assert.notEqual(u.port, String(childPort), `no direct socket to the child port: ${s}`);
    }
    cdp.ws.close();
  } finally {
    chrome?.kill("SIGKILL");
    front?.close();
    if (id) await adminCall(gw, "POST", `/previews/${id}/stop`);
    await gw.close();
    rmSync(storyFile, { force: true });
    rmSync(profileDir, { recursive: true, force: true });
  }
});
