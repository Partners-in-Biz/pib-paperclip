// Process identity from /proc. A pid alone is never enough to kill: pids get reused.
// We record the leader's starttime (field 22 of /proc/<pid>/stat, constant for the life of
// the process, survives exec) and its cmdline after exec, and compare all three before any kill.
//
// verifyIdentity() answers exactly one of:
//   "match"      pid exists, starttime and cmdline equal the record: safe to kill
//   "gone"       /proc/<pid> does not exist, or the same process is now a zombie
//   "exiting"    same process (starttime matches) mid-exit: its cmdline already reads empty
//   "mismatch"   pid exists but is a different process (reuse) or exec'd into something else
//   "unreadable" anything else (EACCES, EISDIR, parse failure): never kill

import { readFileSync } from "node:fs";
import { join } from "node:path";

export const PROC_ROOT = "/proc";

export class ProcUnreadableError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "ProcUnreadableError";
    this.code = code;
  }
}

/** Parses /proc/<pid>/stat text. comm may contain spaces and parens, so split after the last ')'. */
export function parseStat(text) {
  const s = String(text);
  const close = s.lastIndexOf(")");
  if (close < 0) return null;
  const rest = s.slice(close + 2).trim().split(/\s+/);
  // rest[0] is field 3 (state); starttime is field 22, so rest[19].
  const state = rest[0];
  const starttime = rest[19];
  if (!state || !/^\d+$/.test(starttime ?? "")) return null;
  return { state, starttime };
}

export function parseCmdline(buf) {
  const parts = Buffer.from(buf).toString("utf8").split("\0");
  if (parts.length && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

/** Reads {state, starttime, cmdline} or returns null when the pid does not exist. Throws ProcUnreadableError otherwise. */
export function readIdentity(pid, procRoot = PROC_ROOT) {
  if (!Number.isInteger(pid) || pid < 2) throw new ProcUnreadableError(`bad pid ${pid}`, "EINVAL");
  const dir = join(procRoot, String(pid));
  let statText;
  try {
    statText = readFileSync(join(dir, "stat"), "utf8");
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ESRCH") return null;
    throw new ProcUnreadableError(`cannot read ${dir}/stat: ${err.code ?? err.message}`, err.code);
  }
  const stat = parseStat(statText);
  if (!stat) throw new ProcUnreadableError(`cannot parse ${dir}/stat`, "EPARSE");
  let cmdline;
  try {
    cmdline = parseCmdline(readFileSync(join(dir, "cmdline")));
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ESRCH") return null;
    throw new ProcUnreadableError(`cannot read ${dir}/cmdline: ${err.code ?? err.message}`, err.code);
  }
  return { state: stat.state, starttime: stat.starttime, cmdline };
}

export function sameCmdline(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Compares the live process against a registry record {pid, starttime, cmdline}. Never throws. */
export function verifyIdentity(record, procRoot = PROC_ROOT) {
  if (!record || !Number.isInteger(record.pid) || typeof record.starttime !== "string" || !Array.isArray(record.cmdline)) {
    return { result: "unreadable", reason: "incomplete_record" };
  }
  let live;
  try {
    live = readIdentity(record.pid, procRoot);
  } catch (err) {
    return { result: "unreadable", reason: err.code ?? "error" };
  }
  if (!live) return { result: "gone" };
  if (live.starttime !== record.starttime) return { result: "mismatch", reason: "starttime" };
  if (live.state === "Z" || live.state === "X") return { result: "gone", reason: "zombie" };
  if (live.cmdline.length === 0) return { result: "exiting" };
  if (!sameCmdline(live.cmdline, record.cmdline)) return { result: "mismatch", reason: "cmdline" };
  return { result: "match" };
}
