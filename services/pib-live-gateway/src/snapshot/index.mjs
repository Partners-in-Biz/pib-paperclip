// Snapshotter (T5, plan rev 6 Approach 3): frames only, no ffmpeg.
//
//   - One shared headless Chromium, launched on the first job, closed after IDLE_MS.
//   - One job at a time (a short FIFO; more waiting than MAX_QUEUE is refused, no big queue).
//   - Each job gets JOB_TIMEOUT_MS (15 s) end to end. On timeout the whole Chromium is killed
//     (cgroup.kill on snapshot/, plus SIGKILL), and the next job starts a fresh one.
//   - Resolver lock: every host maps to the relay (see relay.mjs); the relay only forwards the
//     active job's preview. The CDP channel is a pipe, never a TCP port.
//   - Containment: cgroup mode runs Chromium through T2's wrapper, which writes its own pid into
//     snapshot/cgroup.procs before exec (memory.max 1G, pids.max 256). Before any page loads we
//     check that the pid is in the leaf; if not, Chromium is killed and the job fails closed.
//     Fallback mode: prlimit + nice (T2's launchPlan); never `ulimit -v`.
//   - Each job runs in its own browser context (no cookies or storage shared across previews).
//
// --no-sandbox: the Chromium sandbox needs unprivileged user namespaces, which this host's
// AppArmor policy blocks. The page is our own agents' preview, which already runs arbitrary code
// as uid paperclip in the same unit, so the renderer sandbox would not add a boundary here. The
// unit's IPAddressDeny, the cgroup limits and the resolver lock still apply.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CdpPipe } from "./cdp.mjs";
import { SNAPSHOT_HOST, SnapshotRelay } from "./relay.mjs";
import { launchPlan } from "../lifecycle/spawn.mjs";

export const JOB_TIMEOUT_MS = 15_000;
export const IDLE_MS = 5 * 60 * 1000;
export const MAX_QUEUE = 4;
export const SETTLE_MS = 400;
export const VIEWPORT = Object.freeze({ width: 1280, height: 800 });
// Chromium puts its SingletonSocket under TMPDIR; a unix socket path has a ~107 byte limit.
const MAX_TMP_LEN = 60;
const PATH_RE = /^\/[\x21-\x7e]{0,511}$/;

export class SnapshotError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = "SnapshotError";
    this.code = code;
    this.status = status;
  }
}

/** Chromium argv (without the binary). */
export function chromiumArgs({ relayPort, userDataDir, proxy = true }) {
  const relay = `127.0.0.1:${relayPort}`;
  // The proxy is a second layer behind the resolver lock (tests run each layer alone too).
  const proxyArgs = proxy ? [`--proxy-server=http://${relay}`, "--proxy-bypass-list=<-loopback>"] : [];
  return [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--remote-debugging-pipe",
    `--user-data-dir=${userDataDir}`,
    `--host-resolver-rules=MAP * ${relay}`,
    ...proxyArgs,
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-sync",
    "--disable-breakpad",
    "--disable-dev-shm-usage",
    "--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication,NetworkTimeServiceQuerying",
    "--metrics-recording-only",
    "--password-store=basic",
    "--use-mock-keychain",
    "--mute-audio",
    "--hide-scrollbars",
    "about:blank",
  ];
}

/** Validates a job's options. Throws SnapshotError 400. */
export function jobOptions({ path = "/", width = VIEWPORT.width, height = VIEWPORT.height } = {}) {
  if (typeof path !== "string" || !PATH_RE.test(path) || path.startsWith("//")) throw new SnapshotError("invalid_field", 400, "path must be a plain absolute path");
  for (const [k, v, min, max] of [["width", width, 320, 1920], ["height", height, 320, 2400]]) {
    if (!Number.isInteger(v) || v < min || v > max) throw new SnapshotError("invalid_field", 400, `${k} must be an integer from ${min} to ${max}`);
  }
  const url = new URL(path, `http://${SNAPSHOT_HOST}`);
  if (url.host !== SNAPSHOT_HOST) throw new SnapshotError("invalid_field", 400, "path must stay on the preview host");
  return { url: url.href, width, height };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Snapshotter {
  constructor({
    chromiumPath,
    registry,
    frames,
    cgroup = null,
    workDir,
    log = () => {},
    jobTimeoutMs = JOB_TIMEOUT_MS,
    idleMs = IDLE_MS,
    settleMs = SETTLE_MS,
    spawnImpl = spawn,
    proxy = true,
  }) {
    this.chromiumPath = chromiumPath;
    this.registry = registry;
    this.frames = frames;
    this.cgroup = cgroup;
    this.workDir = workDir;
    this.log = log;
    this.jobTimeoutMs = jobTimeoutMs;
    this.idleMs = idleMs;
    this.settleMs = settleMs;
    this.spawnImpl = spawnImpl;
    this.proxy = proxy;
    this.relay = new SnapshotRelay({ log });
    this.browser = null;
    this.chain = Promise.resolve();
    this.waiting = 0;
    this.purgeEpoch = new Map();
    this.idleTimer = null;
    this.closed = false;
  }

  get enabled() {
    return Boolean(this.chromiumPath);
  }

  get mode() {
    return this.cgroup?.enabled ? "cgroup" : "fallback";
  }

  /** Queues one snapshot of a running preview. Resolves {name, at, bytes}. */
  snapshot(previewId, opts = {}) {
    if (!this.enabled) return Promise.reject(new SnapshotError("snapshot_disabled", 501, "LIVE_CHROMIUM_PATH is not set"));
    if (this.closed) return Promise.reject(new SnapshotError("snapshot_closed", 503, "snapshotter is closed"));
    let job;
    try {
      job = jobOptions(opts);
    } catch (err) {
      return Promise.reject(err);
    }
    if (this.waiting >= MAX_QUEUE) return Promise.reject(new SnapshotError("snapshot_busy", 429, "too many snapshots waiting; try again shortly"));
    this.waiting++;
    const run = this.chain.then(() => {
      this.waiting--;
      return this.runJob(previewId, job);
    });
    this.chain = run.catch(() => {});
    return run;
  }

  /** Deletes a preview's frames; a job for it that is still running will not save its frame. */
  purge(previewId) {
    this.purgeEpoch.set(previewId, (this.purgeEpoch.get(previewId) ?? 0) + 1);
    return this.frames.purge(previewId);
  }

  async runJob(previewId, job) {
    const preview = this.registry.get(previewId);
    if (!preview) throw new SnapshotError("not_found", 404, "no such preview");
    if (preview.status !== "running" || !preview.upstreamPort) throw new SnapshotError("not_running", 409, "the preview is not running");
    const epoch = this.purgeEpoch.get(previewId) ?? 0;
    clearTimeout(this.idleTimer);
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new SnapshotError("snapshot_timeout", 504, `snapshot did not finish in ${this.jobTimeoutMs} ms`)), this.jobTimeoutMs);
    });
    const started = Date.now();
    try {
      this.relay.open(preview.upstreamPort);
      const png = await Promise.race([this.capture(job), timeout]);
      if ((this.purgeEpoch.get(previewId) ?? 0) !== epoch) {
        this.log({ event: "snapshot_discarded", preview: previewId, reason: "purged_during_job" });
        throw new SnapshotError("purged", 409, "the preview's frames were purged during the job");
      }
      const frame = this.frames.save(previewId, png);
      this.log({ event: "snapshot_saved", preview: previewId, frame: frame.name, bytes: frame.bytes, ms: Date.now() - started });
      return frame;
    } catch (err) {
      if (err instanceof SnapshotError && err.code === "snapshot_timeout") {
        this.log({ event: "snapshot_timeout", preview: previewId, ms: Date.now() - started });
        await this.killBrowser("timeout");
      } else if (!(err instanceof SnapshotError)) {
        this.log({ event: "snapshot_failed", preview: previewId, error: err.message });
        await this.killBrowser("error");
        throw new SnapshotError("snapshot_failed", 502, err.message);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      this.relay.closeJob();
      this.armIdle();
    }
  }

  armIdle() {
    clearTimeout(this.idleTimer);
    if (!this.browser || this.closed) return;
    this.idleTimer = setTimeout(() => {
      this.chain = this.chain.then(() => this.killBrowser("idle"));
    }, this.idleMs);
    this.idleTimer.unref();
  }

  async capture({ url, width, height }) {
    const b = await this.ensureBrowser();
    const cdp = b.cdp;
    const { browserContextId } = await cdp.send("Target.createBrowserContext", { disposeOnDetach: true });
    try {
      const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank", browserContextId });
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
      await cdp.send("Page.enable", {}, sessionId);
      await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 }, sessionId);
      const loaded = cdp.waitFor("Page.loadEventFired", sessionId);
      this.log({ event: "snapshot_navigate", pid: b.child.pid });
      const nav = await cdp.send("Page.navigate", { url }, sessionId);
      if (nav.errorText) throw new SnapshotError("navigation_failed", 502, nav.errorText);
      await loaded;
      await sleep(this.settleMs);
      const { data } = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId);
      return Buffer.from(data, "base64");
    } finally {
      if (!cdp.closed) await cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
    }
  }

  async ensureBrowser() {
    if (this.browser && !this.browser.cdp.closed) return this.browser;
    if (this.relay.port === undefined) await this.relay.listen();
    const userDataDir = join(this.workDir, "chromium-profile");
    rmSync(userDataDir, { recursive: true, force: true });
    mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    let tmp = join(this.workDir, "tmp");
    if (tmp.length > MAX_TMP_LEN) tmp = mkdtempSync("/tmp/pib-live-snap-");
    else mkdirSync(tmp, { recursive: true, mode: 0o700 });

    const mode = this.mode;
    let procsPath = null;
    if (mode === "cgroup") {
      procsPath = this.cgroup.createSnapshotLeaf().procs;
      const left = this.cgroup.snapshotPids() ?? [];
      if (left.length) {
        // Only the snapshot Chromium ever joins snapshot/, so leftovers are an old one of ours.
        this.log({ event: "snapshot_leaf_leftovers", pids: left.length });
        this.cgroup.killSnapshot();
      }
    }
    const argv = [this.chromiumPath, ...chromiumArgs({ relayPort: this.relay.port, userDataDir, proxy: this.proxy })];
    const plan = launchPlan({ mode, argv, procsPath });
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: this.workDir, TMPDIR: tmp };
    const child = this.spawnImpl(plan.file, plan.args, { env, cwd: this.workDir, detached: true, stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
    // Drain stderr (Chromium is chatty); keep the tail for a launch failure message.
    let stderrTail = "";
    child.stdio[2].on("data", (d) => {
      stderrTail = (stderrTail + d).slice(-2000);
    });
    const cdp = new CdpPipe(child.stdio[3], child.stdio[4]);
    const browser = { child, cdp, mode, tmp, exited: new Promise((r) => child.once("exit", r)) };
    child.once("exit", () => cdp.close(new Error("Chromium exited")));
    this.browser = browser;
    try {
      await cdp.send("Browser.getVersion");
      if (mode === "cgroup") {
        const pids = this.cgroup.snapshotPids() ?? [];
        if (!pids.includes(child.pid)) {
          throw new SnapshotError("snapshot_containment_failed", 500, "Chromium is not in the snapshot/ leaf");
        }
        this.log({ event: "snapshot_browser_joined", pid: child.pid, leaf: "snapshot" });
      }
      this.log({ event: "snapshot_browser_ready", pid: child.pid, mode });
      return browser;
    } catch (err) {
      await this.killBrowser("launch_failed");
      if (err instanceof SnapshotError) throw err;
      const fatal = stderrTail.split("\n").filter((l) => /FATAL|ERROR:(?!.*dbus)/.test(l)).slice(-2).join(" | ").slice(0, 400);
      this.log({ event: "snapshot_launch_failed", error: err.message, stderr: fatal });
      throw new SnapshotError("snapshot_launch_failed", 502, fatal ? `${err.message}: ${fatal}` : err.message);
    }
  }

  /** Kills the shared Chromium and waits for it to exit (bounded). */
  async killBrowser(reason) {
    const b = this.browser;
    if (!b) return;
    this.browser = null;
    clearTimeout(this.idleTimer);
    const live = b.child.exitCode === null && b.child.signalCode === null;
    if (b.mode === "cgroup") {
      try {
        this.cgroup.killSnapshot();
      } catch (err) {
        this.log({ event: "snapshot_cgroup_kill_failed", reason: err.code ?? err.message });
      }
    }
    if (live) {
      // The child is not reaped yet, so its pid (and process group) is still ours.
      try {
        process.kill(-b.child.pid, "SIGKILL");
      } catch {
        try {
          b.child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }
    }
    b.cdp.close(new Error(`Chromium stopped (${reason})`));
    await Promise.race([b.exited, sleep(3000)]);
    if (b.tmp.startsWith("/tmp/pib-live-snap-")) rmSync(b.tmp, { recursive: true, force: true });
    this.log({ event: "snapshot_browser_stopped", pid: b.child.pid, reason });
  }

  async close() {
    this.closed = true;
    clearTimeout(this.idleTimer);
    await this.killBrowser("shutdown");
    await this.relay.close();
  }
}
