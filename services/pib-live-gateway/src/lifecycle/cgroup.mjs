// Delegated cgroup v2 subtree (plan rev 6). The unit has Delegate=yes, so the gateway owns
// the unit's cgroup. cgroup v2 allows no processes in an inner node that has controllers
// enabled, so at boot, in this order:
//   1. mkdir <root>/gateway and write our own pid into gateway/cgroup.procs (self-move)
//   2. write "+memory +pids" to <root>/cgroup.subtree_control
// Each preview then gets <root>/preview-<id>/ with memory.max and pids.max. The spawn wrapper
// joins that leaf before it execs the profile command. Stop writes 1 to the leaf's cgroup.kill,
// but only after the lifecycle verified the leader (see index.mjs).
//
// Any failure at boot -> mode "fallback" (prlimit + nice, verified pid kill). Egress stays
// denied either way: the BPF filter is on the unit, not on the leaves.

import { mkdirSync, readFileSync, readdirSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ID_RE } from "../registry.mjs";

export const CGROUP_MOUNT = "/sys/fs/cgroup";
export const LEAF_PREFIX = "preview-";
const LEAF_RE = new RegExp(`^${LEAF_PREFIX}([0-9a-f]{32})$`);
export const SNAPSHOT_LEAF = "snapshot";
export const SNAPSHOT_LIMITS = Object.freeze({ memoryMax: 1024 ** 3, pidsMax: 256 });

/** The real fs calls, in one object so tests can record their order on a fake root. */
export const realFs = {
  mkdir: (p) => mkdirSync(p),
  write: (p, data) => writeFileSync(p, data),
  read: (p) => readFileSync(p, "utf8"),
  readdir: (p) => readdirSync(p),
  rmdir: (p) => rmdirSync(p),
};

/**
 * Root of our delegated subtree from /proc/self/cgroup ("0::/system.slice/x.service").
 * If we already sit in our own gateway/ leaf (restart inside the same cgroup), use its parent.
 */
export function detectCgroupRoot({ procSelfCgroup = "/proc/self/cgroup", mount = CGROUP_MOUNT, read = realFs.read } = {}) {
  const line = read(procSelfCgroup).split("\n").find((l) => l.startsWith("0::"));
  if (!line) throw new Error("no cgroup v2 entry in /proc/self/cgroup");
  let path = line.slice(3).trim();
  if (path.endsWith("/gateway")) path = path.slice(0, -"/gateway".length);
  if (!path.startsWith("/") || path === "/") throw new Error(`refusing cgroup root "${path}"`);
  return join(mount, path);
}

export class CgroupManager {
  constructor({ root, fs = realFs, log = () => {} }) {
    this.root = root;
    this.fs = fs;
    this.log = log;
    this.mode = "fallback";
    this.reason = root ? "not_initialised" : "not_configured";
  }

  get enabled() {
    return this.mode === "cgroup";
  }

  /** Self-move into gateway/, then enable +memory +pids. Never throws; returns the mode. */
  init(pid = process.pid) {
    if (!this.root) {
      this.log({ event: "cgroup_fallback", reason: this.reason });
      return this.mode;
    }
    try {
      const controllers = this.fs.read(join(this.root, "cgroup.controllers")).split(/\s+/);
      for (const c of ["memory", "pids"]) {
        if (!controllers.includes(c)) throw Object.assign(new Error(`controller ${c} not delegated`), { code: "ENOCONTROLLER" });
      }
      const gw = join(this.root, "gateway");
      try {
        this.fs.mkdir(gw);
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
      }
      this.fs.write(join(gw, "cgroup.procs"), `${pid}\n`);
      this.fs.write(join(this.root, "cgroup.subtree_control"), "+memory +pids");
      this.mode = "cgroup";
      this.reason = null;
      this.log({ event: "cgroup_ready", root: this.root });
    } catch (err) {
      this.mode = "fallback";
      this.reason = err.code ?? err.message;
      this.log({ event: "cgroup_fallback", root: this.root, reason: this.reason, message: err.message });
    }
    return this.mode;
  }

  leafName(id) {
    if (!ID_RE.test(id)) throw new Error("bad preview id");
    return `${LEAF_PREFIX}${id}`;
  }

  leafDir(id) {
    return join(this.root, this.leafName(id));
  }

  procsPath(id) {
    return join(this.leafDir(id), "cgroup.procs");
  }

  /** Pids in the leaf, or null when the leaf does not exist. Throws on other read errors. */
  leafPids(id) {
    let text;
    try {
      text = this.fs.read(this.procsPath(id));
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
    return text.split(/\s+/).filter((s) => /^\d+$/.test(s)).map(Number);
  }

  /** oom_kill count from the leaf's memory.events, or 0 when unreadable/absent. */
  oomKills(id) {
    try {
      const m = /^oom_kill\s+(\d+)/m.exec(this.fs.read(join(this.leafDir(id), "memory.events")));
      return m ? Number(m[1]) : 0;
    } catch {
      return 0;
    }
  }

  /** Creates (or reuses an empty) leaf and writes its limits. Refuses a populated leaf. */
  createLeaf(id, { memoryMax, pidsMax }) {
    const dir = this.leafDir(id);
    try {
      this.fs.mkdir(dir);
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const pids = this.leafPids(id);
      if (pids && pids.length) throw Object.assign(new Error(`leaf ${this.leafName(id)} still has processes`), { code: "ELEAFBUSY" });
    }
    this.fs.write(join(dir, "memory.max"), String(memoryMax));
    this.fs.write(join(dir, "pids.max"), String(pidsMax));
    return { dir, procs: this.procsPath(id) };
  }

  /** Writes 1 to cgroup.kill. Callers must have verified the leader first. */
  kill(id) {
    this.fs.write(join(this.leafDir(id), "cgroup.kill"), "1");
  }

  /** Best-effort rmdir of an empty leaf. */
  removeLeaf(id) {
    try {
      this.fs.rmdir(this.leafDir(id));
      return true;
    } catch (err) {
      if (err.code !== "ENOENT") this.log({ event: "cgroup_rmdir_failed", leaf: this.leafName(id), reason: err.code });
      return false;
    }
  }

  // The snapshot leaf (T5): one fixed `snapshot/` leaf that only ever holds the snapshot
  // Chromium. listLeaves() never returns it, so preview reconcile leaves it alone.

  snapshotProcsPath() {
    return join(this.root, SNAPSHOT_LEAF, "cgroup.procs");
  }

  /** Pids in snapshot/, or null when it does not exist. */
  snapshotPids() {
    let text;
    try {
      text = this.fs.read(this.snapshotProcsPath());
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
    return text.split(/\s+/).filter((s) => /^\d+$/.test(s)).map(Number);
  }

  /** Creates snapshot/ (or reuses it) and writes its limits. */
  createSnapshotLeaf({ memoryMax = SNAPSHOT_LIMITS.memoryMax, pidsMax = SNAPSHOT_LIMITS.pidsMax } = {}) {
    const dir = join(this.root, SNAPSHOT_LEAF);
    try {
      this.fs.mkdir(dir);
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
    this.fs.write(join(dir, "memory.max"), String(memoryMax));
    this.fs.write(join(dir, "pids.max"), String(pidsMax));
    return { dir, procs: this.snapshotProcsPath() };
  }

  /** Kills everything in snapshot/. Only the snapshot Chromium ever joins that leaf. */
  killSnapshot() {
    this.fs.write(join(this.root, SNAPSHOT_LEAF, "cgroup.kill"), "1");
  }

  /** Preview ids with a leaf under the root. */
  listLeaves() {
    try {
      return this.fs.readdir(this.root).map((n) => LEAF_RE.exec(n)?.[1]).filter(Boolean);
    } catch {
      return [];
    }
  }
}
