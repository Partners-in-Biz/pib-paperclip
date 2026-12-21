// T2 lifecycle. Fail-closed states are built on a fake /proc and a fake cgroup root (plain
// temp dirs); spawn, env scrub and kills use real child processes of this test only.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { Registry, REGISTRY_FILE } from "../src/registry.mjs";
import { checkStart } from "../src/guards.mjs";
import { Lifecycle, LifecycleError, RUN_END_GRACE_MS, UNWATCHED_MS } from "../src/lifecycle/index.mjs";
import { CgroupManager, realFs, detectCgroupRoot } from "../src/lifecycle/cgroup.mjs";
import { parseProfile, ProfileError, DEFAULT_LIMITS } from "../src/lifecycle/profile.mjs";
import { buildChildEnv, FIXED_KEYS } from "../src/lifecycle/env.mjs";
import { allocatePort, CHILD_PORT_MIN, CHILD_PORT_MAX } from "../src/lifecycle/ports.mjs";
import { parseStat, readIdentity, verifyIdentity } from "../src/lifecycle/procfs.mjs";
import { launchPlan, isFinalCmdline, JOIN_FAILED_EXIT } from "../src/lifecycle/spawn.mjs";
import { startGateway } from "../src/gateway.mjs";
import { GB, KEY, adminCall, tempDir } from "./helpers.mjs";

const NODE = process.execPath;
const spawned = new Set();
after(() => {
  for (const pid of spawned) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
});

function freshRegistry() {
  const dir = tempDir();
  Registry.init(dir);
  return Registry.load(dir);
}

function fakeProc(root, pid, { starttime = "1000", cmdline = ["node", "srv.js"], state = "S", comm = "node" } = {}) {
  const dir = join(root, String(pid));
  mkdirSync(dir, { recursive: true });
  const fields = [state, ...Array.from({ length: 18 }, (_, i) => String(i + 1)), starttime, "0", "0"];
  writeFileSync(join(dir, "stat"), `${pid} (${comm}) ${fields.join(" ")}\n`);
  writeFileSync(join(dir, "cmdline"), cmdline.join("\0") + "\0");
}

/** Fake cgroup v2 root: a temp dir with the files the kernel would show. */
function fakeCgroupRoot() {
  const root = tempDir();
  writeFileSync(join(root, "cgroup.controllers"), "cpuset cpu io memory pids\n");
  writeFileSync(join(root, "cgroup.subtree_control"), "");
  writeFileSync(join(root, "cgroup.procs"), `${process.pid}\n`);
  return root;
}

/** realFs plus an op log. onKill(leafDir) simulates the kernel acting on cgroup.kill. */
function recordingFs({ onKill, fail } = {}) {
  const ops = [];
  const fs = {
    ops,
    mkdir: (p) => {
      ops.push(["mkdir", p]);
      if (fail?.("mkdir", p)) throw Object.assign(new Error("read-only file system"), { code: "EROFS" });
      return realFs.mkdir(p);
    },
    write: (p, d) => {
      ops.push(["write", p, String(d)]);
      if (fail?.("write", p)) throw Object.assign(new Error("read-only file system"), { code: "EROFS" });
      realFs.write(p, d);
      if (p.endsWith("/cgroup.kill") && onKill) onKill(p.slice(0, -"/cgroup.kill".length));
    },
    read: (p) => realFs.read(p),
    readdir: (p) => realFs.readdir(p),
    rmdir: (p) => {
      ops.push(["rmdir", p]);
      rmSync(p, { recursive: true, force: true }); // a fake leaf holds regular files
    },
  };
  return fs;
}

/** Kernel stand-in for cgroup.kill: SIGKILL every pid listed in the leaf, then empty it. */
function killLeaf(leafDir) {
  const procs = join(leafDir, "cgroup.procs");
  for (const pid of readFileSync(procs, "utf8").split(/\s+/).filter(Boolean).map(Number)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  writeFileSync(procs, "");
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitGone(pid, ms = 3000) {
  const end = Date.now() + ms;
  while (alive(pid) && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  return !alive(pid);
}

/** A child script that dumps its env (and optionally a marker) then idles. */
function childScript(dir) {
  const script = join(dir, "child.mjs");
  writeFileSync(
    script,
    `import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2], JSON.stringify(process.env));
setInterval(() => {}, 1000);
`,
  );
  return script;
}

function profileFor(dir, extra = {}) {
  const script = childScript(dir);
  return { name: "storybook", command: [NODE, script, join(dir, "env.json"), "--port", "$PORT"], cwd: dir, env: { STORYBOOK_DISABLE_TELEMETRY: "1" }, ...extra };
}

function lifecycleWith(registry, opts = {}) {
  const alerts = [];
  const logs = [];
  const lc = new Lifecycle({
    registry,
    cgroup: opts.cgroup ?? new CgroupManager({ root: null }),
    log: (e) => logs.push(e),
    alert: (a) => alerts.push(a),
    settleStableMs: 100,
    stopGraceMs: 1500,
    ...opts,
  });
  return { lc, alerts, logs };
}

// ---------- profile + env ----------

test("no profile -> refuse; nothing else gets that far", () => {
  assert.throws(() => parseProfile(undefined), (e) => e instanceof ProfileError && e.code === "no_profile");
  assert.throws(() => parseProfile(null), (e) => e.code === "no_profile");
});

test("profile validation is strict and refuses declared egress", () => {
  const dir = tempDir();
  const ok = { name: "storybook", command: ["storybook", "dev"], cwd: dir };
  assert.deepEqual(parseProfile(ok).limits, DEFAULT_LIMITS);
  assert.equal(DEFAULT_LIMITS.memoryMax, 1.5 * GB);
  assert.equal(DEFAULT_LIMITS.pidsMax, 256);
  const bad = [
    [{ ...ok, egress: ["api.stripe.com"] }, "egress_not_supported"],
    [{ ...ok, egress: true }, "egress_not_supported"],
    [{ ...ok, command: "storybook dev" }, "profile_invalid"],
    [{ ...ok, command: [] }, "profile_invalid"],
    [{ ...ok, cwd: "relative/dir" }, "profile_invalid"],
    [{ ...ok, cwd: `${dir}/../etc` }, "profile_invalid"],
    [{ ...ok, cwd: join(dir, "nope") }, "cwd_missing"],
    [{ ...ok, shell: true }, "profile_invalid"],
    [{ ...ok, limits: { memoryMax: 1 } }, "profile_invalid"],
    [{ ...ok, env: { PAPERCLIP_API_KEY: "x" } }, "env_refused"],
    [{ ...ok, env: { GITHUB_TOKEN: "x" } }, "env_refused"],
    [{ ...ok, env: { NODE_OPTIONS: "--require x" } }, "env_refused"],
    [{ ...ok, env: { LD_PRELOAD: "x" } }, "env_refused"],
    [{ ...ok, env: { LIVE_SIGNING_KEY: "x" } }, "env_refused"],
    [{ ...ok, env: { PATH: "/tmp" } }, "env_refused"],
  ];
  for (const [spec, code] of bad) assert.throws(() => parseProfile(spec), (e) => e.code === code, JSON.stringify(spec));
  assert.throws(() => parseProfile(ok, { expectedName: "other" }), (e) => e.code === "profile_mismatch");
  assert.deepEqual(parseProfile({ ...ok, egress: [] }).name, "storybook");
});

test("child env is built from scratch: no PAPERCLIP_*, no LIVE_*, no inherited creds", () => {
  const parentEnv = {
    PATH: "/usr/bin",
    HOME: "/home/x",
    PAPERCLIP_API_KEY: "secret",
    PAPERCLIP_RUN_ID: "r",
    LIVE_SIGNING_KEY: "k".repeat(40),
    AWS_SECRET_ACCESS_KEY: "s",
    NODE_ENV: "production",
  };
  const profile = parseProfile({ name: "p", command: ["x"], cwd: tempDir(), env: { STORYBOOK_DISABLE_TELEMETRY: "1" } });
  const env = buildChildEnv({ profile, port: 41001, parentEnv });
  assert.deepEqual(Object.keys(env).sort(), [...FIXED_KEYS, "STORYBOOK_DISABLE_TELEMETRY"].sort());
  assert.equal(env.PORT, "41001");
  assert.equal(env.NODE_ENV, "development");
  assert.equal(env.PATH, "/usr/bin");
});

// ---------- ports ----------

test("ports come from 41000-41899, skip taken and busy ones, null when exhausted", async () => {
  assert.equal(CHILD_PORT_MIN, 41000);
  assert.equal(CHILD_PORT_MAX, 41899);
  assert.equal(await allocatePort({ taken: new Set([41000, 41001]), probe: async () => true }), 41002);
  assert.equal(await allocatePort({ taken: new Set(), probe: async (p) => p === 41005 }), 41005);
  assert.equal(await allocatePort({ taken: new Set(), probe: async () => false }), null);
});

// ---------- /proc identity ----------

test("procfs: starttime parsing survives odd comm names; verify answers match/gone/mismatch/unreadable", () => {
  assert.equal(parseStat(`12 (a) (b) c) S ${Array.from({ length: 18 }, () => "0").join(" ")} 777 0`).starttime, "777");
  const proc = tempDir();
  fakeProc(proc, 4242, { starttime: "5000", cmdline: ["node", "a.js"] });
  const rec = { pid: 4242, starttime: "5000", cmdline: ["node", "a.js"] };
  assert.equal(verifyIdentity(rec, proc).result, "match");
  assert.equal(verifyIdentity({ ...rec, starttime: "5001" }, proc).result, "mismatch");
  assert.equal(verifyIdentity({ ...rec, cmdline: ["node", "b.js"] }, proc).result, "mismatch");
  assert.equal(verifyIdentity({ ...rec, pid: 4343 }, proc).result, "gone");
  assert.equal(verifyIdentity({ pid: 4242 }, proc).result, "unreadable");
  mkdirSync(join(proc, "4444", "stat"), { recursive: true }); // EISDIR: unreadable, not gone
  assert.equal(verifyIdentity({ ...rec, pid: 4444 }, proc).result, "unreadable");
  fakeProc(proc, 4545, { starttime: "5000", cmdline: ["node", "a.js"], state: "Z" });
  assert.equal(verifyIdentity({ ...rec, pid: 4545 }, proc).result, "gone");
  fakeProc(proc, 4646, { starttime: "5000", cmdline: [], state: "R" });
  writeFileSync(join(proc, "4646", "cmdline"), "");
  assert.equal(verifyIdentity({ ...rec, pid: 4646 }, proc).result, "exiting");
  assert.equal(verifyIdentity({ ...rec, pid: 4646, starttime: "1" }, proc).result, "mismatch");
  // The real /proc works for ourselves.
  const me = readIdentity(process.pid);
  assert.equal(verifyIdentity({ pid: process.pid, ...me }).result, "match");
});

test("spawn: the identity is never the gateway's own cmdline or a wrapper stage", () => {
  const argv = ["node", "srv.js", "--port", "41000"];
  const plan = launchPlan({ mode: "cgroup", argv, procsPath: "/x/cgroup.procs" });
  assert.equal(isFinalCmdline(plan.stages[0], { argv, stages: plan.stages }), false);
  assert.equal(isFinalCmdline(["node", "gateway"], { argv, stages: plan.stages, selfCmdline: ["node", "gateway"] }), false);
  assert.equal(isFinalCmdline(argv, { argv, stages: plan.stages }), true);
  // A shebang prepends an interpreter but keeps the arguments.
  assert.equal(isFinalCmdline(["/usr/bin/env", "node", "srv.js", "--port", "41000"], { argv, stages: plan.stages }), true);
  assert.equal(isFinalCmdline(["node", "srv.js"], { argv, stages: plan.stages }), false);
  const fb = launchPlan({ mode: "fallback", argv });
  assert.deepEqual(fb.stages[1], ["nice", "-n", "10", ...argv]);
  assert.ok(!fb.args.some((a) => /--as\b|-v\b|ulimit|--nproc/.test(a)), "never ulimit -v / RLIMIT_AS / RLIMIT_NPROC");
});

// ---------- stop: fail-closed states on a fake /proc ----------

function registeredWithPid(registry, procRoot, rec, mode = "fallback") {
  const { preview } = registry.upsert({ issueId: `i-${rec.pid}`, companyId: "c", profile: "storybook" });
  registry.update(preview.id, { status: "running", upstreamPort: 41010, mode, ...rec });
  return preview.id;
}

test("stop: unreadable /proc or a mismatch never kills and marks leaked (alert fires)", async () => {
  const registry = freshRegistry();
  const proc = tempDir();
  const kills = [];
  const { lc, alerts } = lifecycleWith(registry, { procRoot: proc, killImpl: (pid, sig) => kills.push([pid, sig]) });
  fakeProc(proc, 5001, { starttime: "9", cmdline: ["node", "x"] });
  const mismatch = registeredWithPid(registry, proc, { pid: 5001, starttime: "8", cmdline: ["node", "x"] });
  mkdirSync(join(proc, "5002", "stat"), { recursive: true });
  const unreadable = registeredWithPid(registry, proc, { pid: 5002, starttime: "9", cmdline: ["node", "x"] });
  fakeProc(proc, 5003, { starttime: "9", cmdline: ["node", "other"] });
  const cmdMismatch = registeredWithPid(registry, proc, { pid: 5003, starttime: "9", cmdline: ["node", "x"] });

  for (const id of [mismatch, unreadable, cmdMismatch]) {
    const after = await lc.stop(id);
    assert.equal(after.status, "leaked", id);
    assert.equal(after.upstreamPort, null);
  }
  assert.deepEqual(kills, []);
  assert.equal(alerts.length, 3);
  assert.ok(alerts.every((a) => a.kind === "preview_leaked"));
  // A leaked preview cannot be re-registered or count as free capacity.
  const leakedIssue = registry.get(mismatch).issueId;
  assert.equal(checkStart({ registry, issueId: leakedIssue, readMem: () => 8 * GB }).code, "preview_leaked");
  assert.throws(() => registry.upsert({ issueId: leakedIssue, companyId: "c", profile: "p" }), /could not be verified/);
  assert.equal(checkStart({ registry, issueId: "new", readMem: () => 8 * GB }).code, "cap_reached");
  // Stopping a leaked one again still kills nothing.
  await lc.stop(mismatch);
  assert.deepEqual(kills, []);
});

test("stop: a verified match is killed; a gone process is marked stopped without a kill", async () => {
  const registry = freshRegistry();
  const proc = tempDir();
  const kills = [];
  const { lc } = lifecycleWith(registry, {
    procRoot: proc,
    killImpl: (pid, sig) => {
      kills.push([pid, sig]);
      rmSync(join(proc, String(pid)), { recursive: true, force: true }); // the process dies
    },
  });
  fakeProc(proc, 6001, { starttime: "9", cmdline: ["node", "x"] });
  const live = registeredWithPid(registry, proc, { pid: 6001, starttime: "9", cmdline: ["node", "x"] });
  const gone = registeredWithPid(registry, proc, { pid: 6002, starttime: "9", cmdline: ["node", "x"] });
  assert.equal((await lc.stop(live)).status, "stopped");
  assert.deepEqual(kills, [[6001, "SIGTERM"]]);
  assert.equal((await lc.stop(gone)).status, "stopped");
  assert.equal(kills.length, 1);
});

test("cgroup stop: a verified leader that is not in its leaf, or an unreadable leaf, is leaked, not killed", async () => {
  const registry = freshRegistry();
  const proc = tempDir();
  const root = fakeCgroupRoot();
  const fs = recordingFs();
  const cgroup = new CgroupManager({ root, fs });
  cgroup.init();
  const kills = [];
  const { lc } = lifecycleWith(registry, { procRoot: proc, cgroup, killImpl: (...a) => kills.push(a) });
  fakeProc(proc, 9001, { starttime: "3", cmdline: ["n"] });
  const moved = registeredWithPid(registry, proc, { pid: 9001, starttime: "3", cmdline: ["n"] }, "cgroup");
  mkdirSync(join(root, `preview-${moved}`));
  writeFileSync(join(root, `preview-${moved}`, "cgroup.procs"), "9999\n");
  assert.equal((await lc.stop(moved)).leakReason, "leader_not_in_leaf");
  fakeProc(proc, 9002, { starttime: "3", cmdline: ["n"] });
  const unreadable = registeredWithPid(registry, proc, { pid: 9002, starttime: "3", cmdline: ["n"] }, "cgroup");
  mkdirSync(join(root, `preview-${unreadable}`, "cgroup.procs"), { recursive: true }); // EISDIR
  assert.equal((await lc.stop(unreadable)).leakReason, "leaf_unreadable");
  // A cgroup-mode entry after a boot that fell back to prlimit: cannot use cgroup.kill, never guesses.
  const { lc: fb } = lifecycleWith(registry, { procRoot: proc, cgroup: new CgroupManager({ root: null }), killImpl: (...a) => kills.push(a) });
  fakeProc(proc, 9003, { starttime: "3", cmdline: ["n"] });
  const noCg = registeredWithPid(registry, proc, { pid: 9003, starttime: "3", cmdline: ["n"] }, "cgroup");
  assert.equal((await fb.stop(noCg)).leakReason, "cgroup_unavailable");
  assert.deepEqual(kills, []);
  assert.ok(!fs.ops.some(([, p]) => p.endsWith("cgroup.kill")));
});

// ---------- registry corrupt / missing ----------

test("corrupt or missing registry: no new starts, reconcile kills nothing, populated leaves are only reported", async () => {
  for (const make of ["missing", "corrupt"]) {
    const dir = tempDir();
    if (make === "corrupt") writeFileSync(join(dir, REGISTRY_FILE), "{oops");
    const registry = Registry.load(dir);
    assert.equal(registry.status, make);
    const root = fakeCgroupRoot();
    const fs = recordingFs();
    const cgroup = new CgroupManager({ root, fs });
    assert.equal(cgroup.init(), "cgroup");
    const leaf = join(root, `preview-${"a".repeat(32)}`);
    mkdirSync(leaf);
    writeFileSync(join(leaf, "cgroup.procs"), "777\n");
    const kills = [];
    const { lc, alerts } = lifecycleWith(registry, { cgroup, killImpl: (...a) => kills.push(a) });
    await assert.rejects(lc.start("a".repeat(32), { name: "x" }), (e) => e instanceof LifecycleError && e.code === "registry_unavailable");
    const report = lc.reconcile();
    assert.equal(report.skipped, true);
    assert.deepEqual(report.orphanLeaves, ["a".repeat(32)]);
    assert.equal(alerts[0].kind, "orphan_leaf");
    assert.deepEqual(kills, []);
    assert.ok(!fs.ops.some(([, p]) => p.endsWith("cgroup.kill")), "no cgroup.kill on an unusable registry");
    assert.ok(existsSync(leaf), "leaf left alone");
    await assert.rejects(lc.stop("a".repeat(32)), (e) => e.code === "not_found");
    assert.deepEqual(lc.dueForStop(Date.now() + 10 * UNWATCHED_MS), []);
  }
});

// ---------- boot reconcile ----------

test("reconcile: match adopted, gone -> exited, mismatch/unreadable -> leaked; empty orphan leaf removed", () => {
  const registry = freshRegistry();
  const proc = tempDir();
  const root = fakeCgroupRoot();
  const fs = recordingFs();
  const cgroup = new CgroupManager({ root, fs });
  cgroup.init();
  const kills = [];
  const { lc, alerts } = lifecycleWith(registry, { procRoot: proc, cgroup, killImpl: (...a) => kills.push(a) });
  fakeProc(proc, 7001, { starttime: "1", cmdline: ["a"] });
  const adopt = registeredWithPid(registry, proc, { pid: 7001, starttime: "1", cmdline: ["a"] }, "cgroup");
  mkdirSync(join(root, `preview-${adopt}`));
  writeFileSync(join(root, `preview-${adopt}`, "cgroup.procs"), "7001\n");
  const gone = registeredWithPid(registry, proc, { pid: 7002, starttime: "1", cmdline: ["a"] }, "cgroup");
  mkdirSync(join(root, `preview-${gone}`));
  writeFileSync(join(root, `preview-${gone}`, "cgroup.procs"), "");
  fakeProc(proc, 7003, { starttime: "2", cmdline: ["a"] });
  const mism = registeredWithPid(registry, proc, { pid: 7003, starttime: "1", cmdline: ["a"] });
  mkdirSync(join(proc, "7004", "stat"), { recursive: true });
  const unread = registeredWithPid(registry, proc, { pid: 7004, starttime: "1", cmdline: ["a"] });
  const orphanEmpty = "b".repeat(32);
  mkdirSync(join(root, `preview-${orphanEmpty}`));
  writeFileSync(join(root, `preview-${orphanEmpty}`, "cgroup.procs"), "");
  const orphanFull = "c".repeat(32);
  mkdirSync(join(root, `preview-${orphanFull}`));
  writeFileSync(join(root, `preview-${orphanFull}`, "cgroup.procs"), "8888\n");

  const r = lc.reconcile();
  assert.deepEqual(r.adopted, [adopt]);
  assert.deepEqual(r.exited, [gone]);
  assert.deepEqual(r.leaked.sort(), [mism, unread].sort());
  assert.deepEqual(r.orphanLeaves, [orphanFull]);
  assert.equal(registry.get(adopt).status, "running");
  assert.equal(registry.get(gone).status, "exited");
  assert.ok(!existsSync(join(root, `preview-${gone}`)));
  assert.ok(!existsSync(join(root, `preview-${orphanEmpty}`)));
  assert.ok(existsSync(join(root, `preview-${orphanFull}`)));
  assert.deepEqual(kills, []);
  assert.ok(!fs.ops.some(([, p]) => p.endsWith("cgroup.kill")));
  assert.equal(alerts.filter((a) => a.kind === "preview_leaked").length, 2);
  assert.equal(alerts.filter((a) => a.kind === "orphan_leaf").length, 1);
});

// ---------- idle stop ----------

test("idle: stop 10 min after the run ended, or 20 min with no viewer", () => {
  const registry = freshRegistry();
  let t = 1_000_000;
  const { lc } = lifecycleWith(registry, { now: () => t });
  const { preview } = registry.upsert({ issueId: "idle", companyId: "c", profile: "p", now: t });
  registry.update(preview.id, { status: "running", startedAt: t, pid: 1234 });
  assert.deepEqual(lc.dueForStop(t + UNWATCHED_MS - 1), []);
  assert.deepEqual(lc.dueForStop(t + UNWATCHED_MS), [{ id: preview.id, reason: "unwatched" }]);
  registry.update(preview.id, { lastViewerAt: t + 15 * 60_000 });
  assert.deepEqual(lc.dueForStop(t + UNWATCHED_MS + 60_000), []);
  t += 16 * 60_000;
  lc.markRunEnded(preview.id);
  assert.deepEqual(lc.dueForStop(t + RUN_END_GRACE_MS - 1), []);
  assert.deepEqual(lc.dueForStop(t + RUN_END_GRACE_MS), [{ id: preview.id, reason: "run_ended" }]);
});

// ---------- cgroup boot ----------

test("cgroup boot: self-move into gateway/ happens before +memory +pids is enabled", () => {
  const root = fakeCgroupRoot();
  const fs = recordingFs();
  const cg = new CgroupManager({ root, fs });
  assert.equal(cg.init(4321), "cgroup");
  assert.deepEqual(fs.ops, [
    ["mkdir", join(root, "gateway")],
    ["write", join(root, "gateway", "cgroup.procs"), "4321\n"],
    ["write", join(root, "cgroup.subtree_control"), "+memory +pids"],
  ]);
  // A restart finds gateway/ already there and reuses it.
  const again = new CgroupManager({ root, fs: recordingFs() });
  assert.equal(again.init(4321), "cgroup");
  const leaf = cg.createLeaf("d".repeat(32), { memoryMax: 1536 * 1024 ** 2, pidsMax: 256 });
  assert.equal(readFileSync(join(leaf.dir, "memory.max"), "utf8"), String(1536 * 1024 ** 2));
  assert.equal(readFileSync(join(leaf.dir, "pids.max"), "utf8"), "256");
  writeFileSync(join(leaf.dir, "cgroup.procs"), "99\n");
  assert.throws(() => cg.createLeaf("d".repeat(32), { memoryMax: 1, pidsMax: 1 }), /still has processes/);
  assert.equal(detectCgroupRoot({ read: () => "0::/system.slice/pib-live-gateway.service/gateway\n", mount: "/m" }), "/m/system.slice/pib-live-gateway.service");
  assert.throws(() => detectCgroupRoot({ read: () => "0::/\n" }), /refusing/);
});

test("cgroup boot: a read-only root or missing controllers falls back to prlimit+nice, logged", () => {
  const logs = [];
  const ro = new CgroupManager({ root: fakeCgroupRoot(), fs: recordingFs({ fail: () => true }), log: (e) => logs.push(e) });
  assert.equal(ro.init(), "fallback");
  assert.equal(ro.reason, "EROFS");
  assert.equal(logs.at(-1).event, "cgroup_fallback");

  const root = fakeCgroupRoot();
  writeFileSync(join(root, "cgroup.controllers"), "cpu io\n");
  assert.equal(new CgroupManager({ root, fs: recordingFs() }).init(), "fallback");

  if (process.getuid?.() !== 0) {
    const real = fakeCgroupRoot();
    chmodSync(real, 0o500);
    try {
      const cg = new CgroupManager({ root: real });
      assert.equal(cg.init(), "fallback");
      assert.equal(cg.reason, "EACCES");
    } finally {
      chmodSync(real, 0o700);
    }
  }
  assert.equal(new CgroupManager({ root: null }).init(), "fallback");
});

// ---------- real children ----------

test("fallback start: scrubbed env (no PAPERCLIP_*), nice 10, port in range, verified kill of the group", async () => {
  const dir = tempDir();
  process.env.PAPERCLIP_T2_FAKE_SECRET = "must-not-leak";
  process.env.LIVE_SIGNING_KEY_T2 = "must-not-leak";
  try {
    const registry = freshRegistry();
    const { lc } = lifecycleWith(registry, { logDir: join(dir, "logs") });
    const { preview } = registry.upsert({ issueId: "fb", companyId: "c", profile: "storybook" });
    const started = await lc.start(preview.id, profileFor(dir));
    spawned.add(started.pid);
    assert.equal(started.status, "running");
    assert.equal(started.mode, "fallback");
    assert.ok(started.upstreamPort >= 41000 && started.upstreamPort <= 41899);
    assert.deepEqual(started.cmdline, [NODE, join(dir, "child.mjs"), join(dir, "env.json"), "--port", String(started.upstreamPort)]);
    const stat = readFileSync(`/proc/${started.pid}/stat`, "utf8");
    assert.equal(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[16], "10", "nice 10");
    for (let i = 0; i < 50 && !existsSync(join(dir, "env.json")); i++) await new Promise((r) => setTimeout(r, 20));
    const env = JSON.parse(readFileSync(join(dir, "env.json"), "utf8"));
    assert.deepEqual(Object.keys(env).filter((k) => k.startsWith("PAPERCLIP_") || k.startsWith("LIVE_")), []);
    assert.equal(env.PORT, String(started.upstreamPort));
    assert.equal(env.STORYBOOK_DISABLE_TELEMETRY, "1");
    // Re-registering a running preview keeps its process record. Snapshot by value first:
    // `started` is the live registry object, so comparing against it would always pass.
    const before = JSON.parse(JSON.stringify({ pid: started.pid, starttime: started.starttime, cmdline: started.cmdline, upstreamPort: started.upstreamPort }));
    assert.ok(Number.isInteger(before.pid) && before.starttime && before.cmdline.length);
    const again = registry.upsert({ issueId: "fb", companyId: "c", profile: "storybook" });
    assert.equal(again.newHost, false);
    for (const reg of [registry, Registry.load(registry.stateDir)]) {
      const p = reg.get(preview.id);
      assert.equal(p.status, "running");
      assert.equal(p.pid, before.pid);
      assert.equal(p.starttime, before.starttime);
      assert.deepEqual(p.cmdline, before.cmdline);
      assert.equal(p.upstreamPort, before.upstreamPort);
    }
    const stopped = await lc.stop(preview.id);
    assert.equal(stopped.status, "stopped");
    assert.ok(await waitGone(started.pid));
  } finally {
    delete process.env.PAPERCLIP_T2_FAKE_SECRET;
    delete process.env.LIVE_SIGNING_KEY_T2;
  }
});

test("cgroup start: the wrapper joins the leaf before exec; cgroup.kill only after the pid check", async () => {
  const dir = tempDir();
  const root = fakeCgroupRoot();
  const fs = recordingFs({ onKill: killLeaf });
  const cgroup = new CgroupManager({ root, fs });
  cgroup.init();
  const registry = freshRegistry();
  const { lc, alerts } = lifecycleWith(registry, { cgroup });
  const { preview } = registry.upsert({ issueId: "cg", companyId: "c", profile: "storybook" });
  const started = await lc.start(preview.id, profileFor(dir, { limits: { pidsMax: 128 } }));
  spawned.add(started.pid);
  const leaf = join(root, `preview-${preview.id}`);
  assert.equal(started.mode, "cgroup");
  // The shell wrote $$ and exec kept the pid: the leader joined before the command ran.
  assert.equal(readFileSync(join(leaf, "cgroup.procs"), "utf8").trim(), String(started.pid));
  assert.equal(readFileSync(join(leaf, "memory.max"), "utf8"), String(DEFAULT_LIMITS.memoryMax));
  assert.equal(readFileSync(join(leaf, "pids.max"), "utf8"), "128");
  assert.equal(started.cmdline[0], NODE);

  // Mismatch: no cgroup.kill, leaked, the process survives.
  const real = { starttime: started.starttime };
  registry.update(preview.id, { starttime: "1" });
  assert.equal((await lc.stop(preview.id)).status, "leaked");
  assert.ok(!fs.ops.some(([, p]) => p.endsWith("cgroup.kill")));
  assert.ok(alive(started.pid));
  assert.equal(alerts.at(-1).kind, "preview_leaked");

  // Restore the true record (a person cleared it): now the verified stop writes cgroup.kill.
  registry.update(preview.id, { status: "running", starttime: real.starttime });
  const before = fs.ops.length;
  const res = await lc.stop(preview.id);
  assert.equal(res.status, "stopped", `leak: ${res.leakReason}`);
  const killOps = fs.ops.slice(before).filter(([, p]) => p.endsWith("cgroup.kill"));
  assert.deepEqual(killOps, [["write", join(leaf, "cgroup.kill"), "1"]]);
  assert.ok(await waitGone(started.pid));
  assert.ok(!existsSync(leaf), "empty leaf removed");
});

test("cgroup stop: a missing leaf means leaked and nothing is killed", async () => {
  const dir = tempDir();
  const root = fakeCgroupRoot();
  const fs = recordingFs({ onKill: killLeaf });
  const cgroup = new CgroupManager({ root, fs });
  cgroup.init();
  const registry = freshRegistry();
  const kills = [];
  const { lc } = lifecycleWith(registry, { cgroup, killImpl: (...a) => kills.push(a) });
  const { preview } = registry.upsert({ issueId: "cg2", companyId: "c", profile: "storybook" });
  const started = await lc.start(preview.id, profileFor(dir));
  spawned.add(started.pid);
  rmSync(join(root, `preview-${preview.id}`), { recursive: true });
  const after = await lc.stop(preview.id);
  assert.equal(after.status, "leaked");
  assert.equal(after.leakReason, "leaf_missing");
  assert.ok(alive(started.pid));
  assert.deepEqual(kills, []);
  assert.ok(!fs.ops.some(([, p]) => p.endsWith("cgroup.kill")));
  process.kill(started.pid, "SIGKILL");
});

test("cgroup stop: a preview that exited by itself (leaf removed, pid gone) is exited, not leaked (PAR-21439)", async () => {
  const registry = freshRegistry();
  const proc = tempDir();
  const root = fakeCgroupRoot();
  const cgroup = new CgroupManager({ root, fs: recordingFs() });
  cgroup.init();
  const { lc, alerts } = lifecycleWith(registry, { cgroup, procRoot: proc });
  // Stop arrives after a self-exit: running record, pid gone from /proc, no leaf on disk.
  const gone = registeredWithPid(registry, proc, { pid: 7001, starttime: "9", cmdline: ["node", "x"] }, "cgroup");
  const after = await lc.stop(gone);
  assert.equal(after.status, "exited");
  assert.equal(after.upstreamPort, null);
  assert.equal(alerts.length, 0);
  assert.equal(checkStart({ registry, issueId: registry.get(gone).issueId, readMem: () => 8 * GB }).ok, true);
  // A second stop is a no-op, not a leak.
  assert.equal((await lc.stop(gone)).status, "exited");
  assert.equal(alerts.length, 0);
});

test("cgroup self-exit: a real child that exits with no leaf left is exited, and a later stop keeps it exited (985bc241 path)", async () => {
  const dir = tempDir();
  const root = fakeCgroupRoot();
  const cgroup = new CgroupManager({ root, fs: recordingFs() });
  cgroup.init();
  const registry = freshRegistry();
  const { lc, alerts } = lifecycleWith(registry, { cgroup });
  const { preview } = registry.upsert({ issueId: "cg-self", companyId: "c", profile: "storybook" });
  const started = await lc.start(preview.id, profileFor(dir));
  spawned.add(started.pid);
  // The leaf vanishes (removed by the gateway/kernel) before the child exits on its own.
  rmSync(join(root, `preview-${preview.id}`), { recursive: true });
  process.kill(started.pid, "SIGKILL");
  assert.ok(await waitGone(started.pid));
  for (let i = 0; i < 100 && registry.get(preview.id).status === "running"; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(registry.get(preview.id).status, "exited");
  assert.equal((await lc.stop(preview.id)).status, "exited");
  assert.equal(alerts.length, 0);
});

async function oomExitSetup(id, opts) {
  const dir = tempDir();
  const root = fakeCgroupRoot();
  const cgroup = new CgroupManager({ root, fs: recordingFs() });
  cgroup.init();
  const registry = freshRegistry();
  const { lc, alerts } = lifecycleWith(registry, { cgroup, ...opts });
  const { preview } = registry.upsert({ issueId: id, companyId: "c", profile: "storybook" });
  const started = await lc.start(preview.id, profileFor(dir));
  spawned.add(started.pid);
  const leaf = join(root, `preview-${preview.id}`);
  writeFileSync(join(leaf, "cgroup.procs"), "99999\n"); // a dying child still in the leaf
  writeFileSync(join(leaf, "memory.events"), "low 0\nhigh 0\nmax 3\noom 1\noom_kill 1\n");
  process.kill(started.pid, "SIGKILL");
  assert.ok(await waitGone(started.pid));
  return { registry, alerts, preview, leaf };
}

test("cgroup exit: leaf that drains within the window is exited and records oom_kill", async () => {
  const { registry, alerts, preview, leaf } = await oomExitSetup("oom-drain", { exitDrainMs: 2000 });
  await new Promise((r) => setTimeout(r, 150));
  writeFileSync(join(leaf, "cgroup.procs"), "");
  for (let i = 0; i < 100 && registry.get(preview.id).status === "running"; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(registry.get(preview.id).status, "exited");
  assert.equal(registry.get(preview.id).oomKilled, true);
  assert.equal(alerts.length, 0);
});

test("cgroup exit: leaf that never drains is still leaked as orphans_after_exit", async () => {
  const { registry, alerts, preview } = await oomExitSetup("oom-stuck", { exitDrainMs: 200 });
  for (let i = 0; i < 100 && registry.get(preview.id).status === "running"; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(registry.get(preview.id).status, "leaked");
  assert.equal(registry.get(preview.id).leakReason, "orphans_after_exit");
  assert.equal(registry.get(preview.id).oomKilled, true);
  assert.equal(alerts[0].reason, "orphans_after_exit");
});

test("clearLeaked: a gone pid clears to exited and stops counting; a live one stays leaked", async () => {
  const registry = freshRegistry();
  const proc = tempDir();
  const { lc } = lifecycleWith(registry, { procRoot: proc });
  fakeProc(proc, 7101, { starttime: "9", cmdline: ["node", "x"] });
  const live = registeredWithPid(registry, proc, { pid: 7101, starttime: "9", cmdline: ["node", "x"] });
  const dead = registeredWithPid(registry, proc, { pid: 7102, starttime: "9", cmdline: ["node", "x"] });
  for (const id of [live, dead]) registry.update(id, { status: "leaked", leakReason: "leaf_missing" });
  await assert.rejects(lc.clearLeaked(live), (e) => e.code === "still_unverified");
  assert.equal(registry.get(live).status, "leaked");
  assert.equal((await lc.clearLeaked(dead)).status, "exited");
  assert.equal(registry.get(dead).leakReason, null);
});

test("cgroup start: if the wrapper cannot join the leaf, the command never runs", async () => {
  const dir = tempDir();
  const root = fakeCgroupRoot();
  const cgroup = new CgroupManager({ root, fs: recordingFs() });
  cgroup.init();
  const registry = freshRegistry();
  const { preview } = registry.upsert({ issueId: "join", companyId: "c", profile: "storybook" });
  // cgroup.procs as a directory: the shell's redirect fails, like a write the kernel refuses.
  mkdirSync(join(root, `preview-${preview.id}`, "cgroup.procs"), { recursive: true });
  const fakeLeafPids = cgroup.leafPids.bind(cgroup);
  cgroup.leafPids = (id) => (id === preview.id ? [] : fakeLeafPids(id));
  const { lc } = lifecycleWith(registry, { cgroup });
  await assert.rejects(lc.start(preview.id, profileFor(dir)), (e) => e.code === "cgroup_join_failed");
  assert.ok(!existsSync(join(dir, "env.json")), "profile command never ran");
  assert.equal(registry.get(preview.id).status, "failed");
  assert.equal(JOIN_FAILED_EXIT, 97);
});

// ---------- admin ----------

test("admin: start without a profile is refused; health reports isolation", async () => {
  const stateDir = tempDir();
  Registry.init(stateDir);
  const g = await startGateway({
    env: { LIVE_SIGNING_KEY: KEY, LIVE_STATE_DIR: stateDir, LIVE_CGROUP_ROOT: "off" },
    publicPort: 0,
    adminPort: 0,
    readMem: () => 8 * GB,
    log: () => {},
  });
  try {
    const p = (await adminCall(g, "POST", "/previews", { issueId: "adm", companyId: "c", profile: "storybook" })).json;
    const r = await adminCall(g, "POST", `/previews/${p.id}/start`, {});
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "no_profile");
    const egress = await adminCall(g, "POST", `/previews/${p.id}/start`, { profile: { name: "storybook", command: ["x"], cwd: stateDir, egress: ["x.com"] } });
    assert.equal(egress.status, 400);
    assert.equal(egress.json.error, "egress_not_supported");
    const h = await adminCall(g, "GET", "/health");
    assert.equal(h.json.isolation, "fallback");
    assert.equal(h.json.leaked, 0);
    assert.equal((await adminCall(g, "POST", `/previews/${p.id}/stop`)).json.status, "stopped");
  } finally {
    await g.close();
  }
});
