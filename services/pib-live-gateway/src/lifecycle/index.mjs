// Preview lifecycle (T2, plan rev 6): start from a profile, verified stop, boot reconcile,
// idle stop. Fail closed everywhere:
//   - no profile, a bad profile, or a profile that declares egress: refuse, nothing spawned
//   - registry missing/corrupt: no new starts; stop/reconcile only act on verified entries
//   - kill only after pid + /proc starttime + cmdline match (and, in cgroup mode, the leader
//     is in its leaf). Unreadable /proc, a mismatch or a missing leaf: status "leaked", the
//     alert hook fires, nothing is killed.
// Stop: 10 min after the agent run ended, or 20 min with no viewer.

import { mkdirSync, openSync, closeSync } from "node:fs";
import { join } from "node:path";
import { parseProfile, commandFor, ProfileError } from "./profile.mjs";
import { buildChildEnv } from "./env.mjs";
import { allocatePort } from "./ports.mjs";
import { launchPlan, spawnChild, settleIdentity } from "./spawn.mjs";
import { verifyIdentity, readIdentity, PROC_ROOT } from "./procfs.mjs";

export const RUN_END_GRACE_MS = 10 * 60 * 1000;
export const UNWATCHED_MS = 20 * 60 * 1000;
export const SWEEP_INTERVAL_MS = 30 * 1000;
export const STOP_GRACE_MS = 3000;
export const LEAKED = "leaked";

export class LifecycleError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = "LifecycleError";
    this.code = code;
    this.status = status;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function defaultKill(pid, signal) {
  // Fallback children are detached, so pid is also their process group id.
  try {
    process.kill(-pid, signal);
  } catch (err) {
    if (err.code !== "ESRCH") throw err;
    process.kill(pid, signal);
  }
}

export class Lifecycle {
  constructor({
    registry,
    cgroup,
    log = () => {},
    alert,
    procRoot = PROC_ROOT,
    now = Date.now,
    parentEnv = process.env,
    spawnImpl,
    probePort,
    killImpl = defaultKill,
    logDir = null,
    settleTimeoutMs = 5000,
    settleStableMs = 300,
    stopGraceMs = STOP_GRACE_MS,
    exitDrainMs = 2500,
  }) {
    this.registry = registry;
    this.cgroup = cgroup;
    this.log = log;
    this.alert = alert ?? ((a) => log({ event: "alert", ...a }));
    this.procRoot = procRoot;
    this.now = now;
    this.parentEnv = parentEnv;
    this.spawnImpl = spawnImpl;
    this.probePort = probePort;
    this.killImpl = killImpl;
    this.logDir = logDir;
    this.settleTimeoutMs = settleTimeoutMs;
    this.settleStableMs = settleStableMs;
    this.stopGraceMs = stopGraceMs;
    this.exitDrainMs = exitDrainMs;
    this.reservedPorts = new Set();
    this.inFlight = new Map(); // preview id -> Promise (one start/stop at a time per preview)
    this.children = new Map(); // preview id -> ChildProcess we spawned this boot
    this.timer = null;
  }

  /** Our own cmdline, which a forked child shows until it execs. */
  selfCmdline() {
    try {
      return readIdentity(process.pid, this.procRoot)?.cmdline ?? null;
    } catch {
      return null;
    }
  }

  get mode() {
    return this.cgroup?.enabled ? "cgroup" : "fallback";
  }

  /** Serialises start/stop per preview so two calls cannot race on one leaf or pid. */
  exclusive(id, fn) {
    const prev = this.inFlight.get(id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    // The caller handles `next`; the queue tail must never surface as an unhandled rejection.
    const tail = next
      .catch(() => {})
      .finally(() => {
        if (this.inFlight.get(id) === tail) this.inFlight.delete(id);
      });
    this.inFlight.set(id, tail);
    return next;
  }

  markLeaked(preview, reason, extra = {}) {
    try {
      this.registry.update(preview.id, { status: LEAKED, leakedAt: this.now(), leakReason: reason, upstreamPort: null, ...(extra.oomKilled ? { oomKilled: true } : {}) });
    } catch (err) {
      this.log({ event: "registry_write_failed", preview: preview.id, error: err.message });
    }
    this.alert({ kind: "preview_leaked", preview: preview.id, pid: preview.pid ?? null, reason, ...extra });
    this.log({ event: "preview_leaked", preview: preview.id, reason });
  }

  takenPorts() {
    const taken = new Set(this.reservedPorts);
    for (const p of this.registry.list()) if (Number.isInteger(p.upstreamPort) && p.status !== "stopped" && p.status !== "exited") taken.add(p.upstreamPort);
    return taken;
  }

  /** Starts the preview's child from `profileSpec`. Resolves with the updated registry entry. */
  start(id, profileSpec) {
    if (!this.registry.usable) {
      return Promise.reject(new LifecycleError("registry_unavailable", 503, `The preview registry is ${this.registry.status}; no new previews until it is fixed.`));
    }
    const preview = this.registry.get(id);
    if (!preview) return Promise.reject(new LifecycleError("not_found", 404, "No such preview."));
    return this.exclusive(id, () => this.#start(id, profileSpec));
  }

  async #start(id, profileSpec) {
    const preview = this.registry.get(id);
    if (preview.status === LEAKED) throw new LifecycleError("preview_leaked", 409, "This preview's last process could not be verified; it needs a person before it can start again.");
    if (preview.status !== "registered") throw new LifecycleError("not_registered", 409, `The preview is ${preview.status}; register it again first.`);
    if (preview.pid) {
      const v = verifyIdentity(preview, this.procRoot);
      if (v.result === "match") return preview; // already running: idempotent
      if (v.result !== "gone") {
        this.markLeaked(preview, v.reason ?? v.result);
        throw new LifecycleError("preview_leaked", 409, "An earlier process for this preview could not be verified.");
      }
    }
    let profile;
    try {
      profile = parseProfile(profileSpec, { expectedName: preview.profile });
    } catch (err) {
      if (err instanceof ProfileError || err.name === "EnvError") throw new LifecycleError(err.code, 400, err.message);
      throw err;
    }

    const port = await allocatePort({ taken: this.takenPorts(), ...(this.probePort ? { probe: this.probePort } : {}) });
    if (port === null) throw new LifecycleError("no_port", 503, "No free preview port in 41000-41899.");
    this.reservedPorts.add(port);
    let fd = null;
    let child = null;
    let argv = null;
    const mode = this.mode;
    try {
      let procsPath = null;
      if (mode === "cgroup") procsPath = this.cgroup.createLeaf(id, profile.limits).procs;
      argv = commandFor(profile, port);
      const plan = launchPlan({ mode, argv, procsPath });
      const env = buildChildEnv({ profile, port, parentEnv: this.parentEnv });
      if (this.logDir) {
        mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
        fd = openSync(join(this.logDir, `${id}.log`), "w", 0o600);
      }
      const stdio = fd === null ? "ignore" : ["ignore", fd, fd];
      child = spawnChild({ plan, cwd: profile.cwd, env, stdio, ...(this.spawnImpl ? { spawnImpl: this.spawnImpl } : {}) });
      const spawnError = new Promise((_, reject) => child.once("error", (e) => reject(Object.assign(new Error(`spawn failed: ${e.code ?? e.message}`), { code: "spawn_failed" }))));
      spawnError.catch(() => {});
      const identity = await Promise.race([
        settleIdentity({
          child,
          stages: plan.stages,
          argv,
          selfCmdline: this.selfCmdline(),
          procRoot: this.procRoot,
          timeoutMs: this.settleTimeoutMs,
          stableMs: this.settleStableMs,
        }),
        spawnError,
      ]);
      const t = this.now();
      const updated = this.registry.update(id, {
        status: "running",
        upstreamPort: port,
        pid: child.pid,
        starttime: identity.starttime,
        cmdline: identity.cmdline,
        mode,
        startedAt: t,
        runEndedAt: null,
      });
      this.children.set(id, child);
      child.once("exit", (code, signal) => this.#onExit(id, child.pid, identity.starttime, code, signal));
      child.unref();
      this.log({ event: "preview_started", preview: id, port, mode, pid: child.pid });
      return updated;
    } catch (err) {
      await this.#abortStart(id, child, mode);
      const code = err.code && typeof err.code === "string" ? err.code : "start_failed";
      this.log({ event: "start_failed", preview: id, code, message: err.message });
      if (err instanceof LifecycleError) throw err;
      throw new LifecycleError(code, 500, `The preview did not start: ${err.message}`);
    } finally {
      this.reservedPorts.delete(port);
      if (fd !== null) closeSync(fd);
    }
  }

  // A failed start kills only through the ChildProcess handle (libuv has not reaped it, so the
  // pid cannot have been reused). Leftover processes in a fresh leaf cannot be verified: leaked.
  async #abortStart(id, child, mode) {
    if (child && child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise((r) => {
        if (child.exitCode !== null || child.signalCode !== null) return r();
        const t = setTimeout(r, 1000);
        child.once("exit", () => {
          clearTimeout(t);
          r();
        });
      });
    }
    let leftovers = null;
    if (mode === "cgroup") {
      try {
        leftovers = this.cgroup.leafPids(id);
      } catch {
        leftovers = [-1];
      }
      if (leftovers && leftovers.length) {
        const p = this.registry.get(id);
        if (p) return this.markLeaked(p, "start_leftovers", { leftovers: leftovers.length });
      }
      this.cgroup.removeLeaf(id);
    }
    try {
      this.registry.update(id, { status: "failed", upstreamPort: null, pid: null, starttime: null, cmdline: null });
    } catch (err) {
      this.log({ event: "registry_write_failed", preview: id, error: err.message });
    }
  }

  #onExit(id, pid, starttime, code, signal) {
    this.children.delete(id);
    const p = this.registry.get(id);
    if (!p || p.pid !== pid || p.starttime !== starttime || p.status !== "running") return;
    // The leader is gone; grandchildren may still sit in the leaf and cannot be verified.
    if (p.mode === "cgroup" && this.cgroup?.enabled) {
      return this.#settleLeafAfterExit(id, pid, starttime, code, signal);
    }
    this.#recordExit(id, code, signal);
  }

  #recordExit(id, code, signal, extra = {}) {
    try {
      this.registry.update(id, { status: "exited", upstreamPort: null, exitedAt: this.now(), exitCode: code, exitSignal: signal, ...extra });
    } catch (err) {
      this.log({ event: "registry_write_failed", preview: id, error: err.message });
    }
    this.log({ event: "preview_exited", preview: id, code, signal, ...extra });
  }

  /** After the leader exits, give dying children (e.g. an OOM kill) a short window to leave the leaf. */
  async #settleLeafAfterExit(id, pid, starttime, code, signal) {
    const readLeaf = () => {
      try {
        return this.cgroup.leafPids(id);
      } catch {
        return [-1];
      }
    };
    let pids = readLeaf();
    const deadline = Date.now() + this.exitDrainMs;
    while (pids !== null && pids.length && Date.now() < deadline) {
      await sleep(25);
      pids = readLeaf();
    }
    const cur = this.registry.get(id);
    if (!cur || cur.pid !== pid || cur.starttime !== starttime || cur.status !== "running") return;
    const oom = this.cgroup.oomKills(id) > 0;
    const extra = oom ? { oomKilled: true } : {};
    // A missing leaf (null) holds nothing: the leader is gone, so the preview simply exited.
    if (pids !== null && pids.length) return this.markLeaked(cur, "orphans_after_exit", extra);
    this.cgroup.removeLeaf(id);
    this.#recordExit(id, code, signal, extra);
  }

  /** Stops a preview. Kills only after verification; otherwise marks it leaked. Resolves with the entry. */
  stop(id, reason = "requested") {
    const preview = this.registry.get(id);
    if (!preview) return Promise.reject(new LifecycleError("not_found", 404, "No such preview."));
    return this.exclusive(id, () => this.#stop(id, reason));
  }

  async #stop(id, reason) {
    const preview = this.registry.get(id);
    if (preview.status === LEAKED) {
      this.alert({ kind: "preview_leaked", preview: id, pid: preview.pid ?? null, reason: "stop_requested_on_leaked" });
      return preview;
    }
    // Already ended on its own (or stopped before): nothing to kill, nothing to verify.
    if (preview.status === "exited" || preview.status === "stopped") return preview;
    if (!preview.pid) return this.#markStopped(id, reason);

    let v = verifyIdentity(preview, this.procRoot);
    if (v.result === "exiting") v = await this.#waitPast(preview, "exiting");
    if (v.result === "unreadable" || v.result === "mismatch" || v.result === "exiting") {
      this.markLeaked(preview, v.reason ? `${v.result}:${v.reason}` : v.result);
      return this.registry.get(id);
    }
    const cgroupMode = preview.mode === "cgroup";
    if (cgroupMode && !this.cgroup?.enabled) {
      this.markLeaked(preview, "cgroup_unavailable");
      return this.registry.get(id);
    }
    let leaf = null;
    if (cgroupMode) {
      try {
        leaf = this.cgroup.leafPids(id);
      } catch {
        this.markLeaked(preview, "leaf_unreadable");
        return this.registry.get(id);
      }
      if (leaf === null) {
        // Leaf gone and pid gone: the child exited by itself. Only a live process is a leak.
        if (v.result === "gone") return this.#markExited(id);
        this.markLeaked(preview, "leaf_missing");
        return this.registry.get(id);
      }
    }
    if (v.result === "gone") {
      if (cgroupMode && leaf.length) {
        this.markLeaked(preview, "orphans_without_leader", { leftovers: leaf.length });
        return this.registry.get(id);
      }
      if (cgroupMode) this.cgroup.removeLeaf(id);
      return this.#markStopped(id, reason);
    }
    // v.result === "match"
    if (cgroupMode) {
      if (!leaf.includes(preview.pid)) {
        this.markLeaked(preview, "leader_not_in_leaf");
        return this.registry.get(id);
      }
      this.cgroup.kill(id);
    } else {
      this.killImpl(preview.pid, "SIGTERM");
    }
    this.log({ event: "preview_killing", preview: id, mode: preview.mode, reason });
    let after = await this.#waitPast(preview, "match", "exiting");
    if (after.result === "match" && !cgroupMode) {
      this.killImpl(preview.pid, "SIGKILL");
      after = await this.#waitPast(preview, "match", "exiting");
    }
    if (after.result !== "gone") {
      this.markLeaked(preview, `survived_kill:${after.result}`);
      return this.registry.get(id);
    }
    if (cgroupMode) {
      // cgroup.kill is async in the kernel; give the leaf a moment to empty, then rmdir.
      for (let i = 0; i < 40; i++) {
        let pids;
        try {
          pids = this.cgroup.leafPids(id);
        } catch {
          pids = null;
        }
        if (!pids || pids.length === 0) break;
        await sleep(25);
      }
      this.cgroup.removeLeaf(id);
    }
    return this.#markStopped(id, reason);
  }

  /** Polls verifyIdentity until the result leaves `states` or the grace period ends. */
  async #waitPast(record, ...states) {
    const deadline = Date.now() + this.stopGraceMs;
    let v = verifyIdentity(record, this.procRoot);
    while (states.includes(v.result) && Date.now() < deadline) {
      await sleep(25);
      v = verifyIdentity(record, this.procRoot);
    }
    return v;
  }

  #markExited(id) {
    const p = this.registry.update(id, { status: "exited", upstreamPort: null, exitedAt: this.now() });
    this.log({ event: "preview_exited", preview: id, reason: "gone_at_stop" });
    return p;
  }

  /**
   * Admin clear for a `leaked` entry: only when the recorded pid is verifiably gone and its leaf
   * is empty or missing. A live or unverifiable process stays leaked (and keeps counting).
   */
  clearLeaked(id) {
    const preview = this.registry.get(id);
    if (!preview) return Promise.reject(new LifecycleError("not_found", 404, "No such preview."));
    return this.exclusive(id, async () => {
      const p = this.registry.get(id);
      if (p.status !== LEAKED) return p;
      if (p.pid) {
        const v = verifyIdentity(p, this.procRoot);
        if (v.result !== "gone") throw new LifecycleError("still_unverified", 409, `The process is ${v.result}; it cannot be cleared.`);
      }
      if (p.mode === "cgroup" && this.cgroup?.enabled) {
        let pids;
        try {
          pids = this.cgroup.leafPids(id);
        } catch {
          pids = [-1];
        }
        if (pids && pids.length) throw new LifecycleError("still_unverified", 409, "Processes remain in the preview's cgroup leaf.");
        if (pids) this.cgroup.removeLeaf(id);
      }
      const cleared = this.registry.update(id, { status: "exited", upstreamPort: null, exitedAt: this.now(), leakReason: null });
      this.log({ event: "leak_cleared", preview: id });
      return cleared;
    });
  }

  #markStopped(id, reason) {
    const p = this.registry.update(id, { status: "stopped", upstreamPort: null, stoppedAt: this.now(), stopReason: reason });
    this.log({ event: "preview_stopped", preview: id, reason });
    return p;
  }

  /** The agent run for this preview ended; the idle sweep stops it RUN_END_GRACE_MS later. */
  markRunEnded(id) {
    const p = this.registry.get(id);
    if (!p) return null;
    return this.registry.update(id, { runEndedAt: this.now() });
  }

  /** Ids that should stop now: run ended 10+ min ago, or no viewer for 20+ min. */
  dueForStop(t = this.now()) {
    if (!this.registry.usable) return [];
    return this.registry
      .list()
      .filter((p) => p.status === "running" || (p.status === "registered" && p.upstreamPort))
      .filter((p) => {
        if (Number.isFinite(p.runEndedAt) && t - p.runEndedAt >= RUN_END_GRACE_MS) return true;
        const seen = Math.max(p.lastViewerAt ?? 0, p.startedAt ?? 0);
        return t - seen >= UNWATCHED_MS;
      })
      .map((p) => ({ id: p.id, reason: Number.isFinite(p.runEndedAt) && t - p.runEndedAt >= RUN_END_GRACE_MS ? "run_ended" : "unwatched" }));
  }

  async sweep(t = this.now()) {
    const due = this.dueForStop(t);
    for (const { id, reason } of due) {
      try {
        await this.stop(id, reason);
      } catch (err) {
        this.log({ event: "sweep_stop_failed", preview: id, error: err.message });
      }
    }
    return due;
  }

  /**
   * Boot reconcile. Registry unusable: touch nothing (log only). Otherwise every entry with a
   * pid is verified: match is adopted, gone becomes "exited", anything else "leaked". Leaves
   * without a live entry are removed when empty and reported (never killed) when not.
   */
  reconcile() {
    const report = { adopted: [], exited: [], leaked: [], orphanLeaves: [], skipped: false };
    if (!this.registry.usable) {
      report.skipped = true;
      this.log({ event: "reconcile_skipped", registry: this.registry.status });
      if (this.cgroup?.enabled) {
        for (const leafId of this.cgroup.listLeaves()) {
          report.orphanLeaves.push(leafId);
          this.alert({ kind: "orphan_leaf", preview: leafId, reason: `registry_${this.registry.status}` });
        }
      }
      return report;
    }
    for (const p of this.registry.list()) {
      if (p.status === LEAKED) {
        report.leaked.push(p.id);
        this.alert({ kind: "preview_leaked", preview: p.id, pid: p.pid ?? null, reason: "still_leaked_at_boot" });
        continue;
      }
      if (!p.pid || (p.status !== "running" && p.status !== "registered")) continue;
      const v = verifyIdentity(p, this.procRoot);
      if (v.result === "match") {
        report.adopted.push(p.id);
        this.log({ event: "preview_adopted", preview: p.id, pid: p.pid });
      } else if (v.result === "gone") {
        let pids = [];
        if (p.mode === "cgroup" && this.cgroup?.enabled) {
          try {
            pids = this.cgroup.leafPids(p.id) ?? [];
          } catch {
            pids = [-1];
          }
        }
        if (pids.length) {
          this.markLeaked(p, "orphans_without_leader", { leftovers: pids.length });
          report.leaked.push(p.id);
          continue;
        }
        if (p.mode === "cgroup" && this.cgroup?.enabled) this.cgroup.removeLeaf(p.id);
        this.registry.update(p.id, { status: "exited", upstreamPort: null, exitedAt: this.now() });
        report.exited.push(p.id);
      } else {
        this.markLeaked(p, v.reason ? `${v.result}:${v.reason}` : v.result);
        report.leaked.push(p.id);
      }
    }
    if (this.cgroup?.enabled) {
      for (const leafId of this.cgroup.listLeaves()) {
        const p = this.registry.get(leafId);
        if (p && (p.status === "running" || p.status === LEAKED)) continue;
        let pids;
        try {
          pids = this.cgroup.leafPids(leafId);
        } catch {
          pids = [-1];
        }
        if (pids && pids.length) {
          report.orphanLeaves.push(leafId);
          this.alert({ kind: "orphan_leaf", preview: leafId, reason: "populated_leaf_without_running_entry" });
        } else this.cgroup.removeLeaf(leafId);
      }
    }
    this.log({ event: "reconciled", adopted: report.adopted.length, exited: report.exited.length, leaked: report.leaked.length, orphanLeaves: report.orphanLeaves.length });
    return report;
  }

  startTimer(intervalMs = SWEEP_INTERVAL_MS) {
    this.stopTimer();
    this.timer = setInterval(() => {
      this.sweep().catch((err) => this.log({ event: "sweep_failed", error: err.message }));
    }, intervalMs);
    this.timer.unref();
  }

  stopTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
