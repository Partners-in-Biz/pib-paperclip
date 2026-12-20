// Spawning a preview child. No shell ever sees profile input: argv goes through "$@".
//
// cgroup mode: /bin/sh writes its own pid ($$) into the leaf's cgroup.procs, then execs the
// profile command. exec keeps the pid, so the leader and every grandchild start inside the
// leaf. If the write fails the wrapper exits 97 and the command never runs.
//
// fallback mode: prlimit (open files, no core dumps) + nice -n 10, both exec in place. Never
// `ulimit -v` / RLIMIT_AS (V8 and esbuild reserve far more address space than they use), and
// never RLIMIT_NPROC (it counts every process of uid paperclip, not ours).
//
// Either way the child is detached (own process group, so a fallback kill can take the group)
// and its env is exactly the scrubbed env.

import { spawn } from "node:child_process";
import { sameCmdline, readIdentity } from "./procfs.mjs";

export const JOIN_FAILED_EXIT = 97;
export const WRAPPER_SCRIPT = `printf '%s\\n' "$$" > "$1" || exit ${JOIN_FAILED_EXIT}; shift; exec "$@"`;
export const WRAPPER_NAME = "pib-live-wrap";
export const SH = "/bin/sh";
export const FALLBACK_PREFIX = Object.freeze(["prlimit", "--nofile=4096:4096", "--core=0", "--"]);
export const NICE_PREFIX = Object.freeze(["nice", "-n", "10"]);

/** The argv to spawn plus every intermediate cmdline the leader shows before the profile command runs. */
export function launchPlan({ mode, argv, procsPath }) {
  if (mode === "cgroup") {
    const args = ["-c", WRAPPER_SCRIPT, WRAPPER_NAME, procsPath, ...argv];
    return { file: SH, args, stages: [[SH, ...args]] };
  }
  const args = [...FALLBACK_PREFIX.slice(1), ...NICE_PREFIX, ...argv];
  return { file: FALLBACK_PREFIX[0], args, stages: [[FALLBACK_PREFIX[0], ...args], [...NICE_PREFIX, ...argv]] };
}

export function spawnChild({ plan, cwd, env, stdio, spawnImpl = spawn }) {
  return spawnImpl(plan.file, plan.args, { cwd, env, stdio, detached: true });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * True when `cmdline` can be the profile command after exec: not a wrapper stage, not the
 * gateway's own cmdline (between fork and exec the child still shows ours), and it ends with
 * the profile's arguments (a shebang may prepend an interpreter, never drop arguments).
 */
export function isFinalCmdline(cmdline, { argv, stages, selfCmdline }) {
  if (!cmdline.length || stages.some((s) => sameCmdline(s, cmdline))) return false;
  if (selfCmdline && sameCmdline(selfCmdline, cmdline)) return false;
  const tail = argv.slice(1);
  if (cmdline.length < tail.length) return false;
  return sameCmdline(cmdline.slice(cmdline.length - tail.length), tail);
}

/**
 * Waits until the leader has exec'd past every wrapper stage and its cmdline stayed the same
 * for `stableMs` (shebang chains exec more than once), then returns {starttime, cmdline}.
 * Rejects if the child exits first or never gets there.
 */
export async function settleIdentity({ child, stages, argv, selfCmdline = null, procRoot, timeoutMs = 5000, intervalMs = 15, stableMs = 300 }) {
  let exited = null;
  const onExit = (code, signal) => {
    exited = { code, signal };
  };
  child.once("exit", onExit);
  try {
    const deadline = Date.now() + timeoutMs;
    let candidate = null;
    while (Date.now() < deadline) {
      if (exited || child.exitCode !== null || child.signalCode !== null) {
        const code = exited?.code ?? child.exitCode;
        const err = new Error(code === JOIN_FAILED_EXIT ? "the child could not join its cgroup leaf" : `the child exited during start (code ${code}, signal ${exited?.signal ?? child.signalCode})`);
        err.code = code === JOIN_FAILED_EXIT ? "cgroup_join_failed" : "exited_on_start";
        throw err;
      }
      let id = null;
      try {
        id = readIdentity(child.pid, procRoot);
      } catch {
        id = null;
      }
      if (id && isFinalCmdline(id.cmdline, { argv, stages, selfCmdline })) {
        if (candidate && candidate.starttime === id.starttime && sameCmdline(candidate.cmdline, id.cmdline)) {
          if (Date.now() - candidate.since >= stableMs) return { starttime: id.starttime, cmdline: id.cmdline };
        } else candidate = { starttime: id.starttime, cmdline: id.cmdline, since: Date.now() };
      } else candidate = null;
      await sleep(intervalMs);
    }
    throw Object.assign(new Error("the child did not exec its command in time"), { code: "start_timeout" });
  } finally {
    child.off("exit", onExit);
  }
}
