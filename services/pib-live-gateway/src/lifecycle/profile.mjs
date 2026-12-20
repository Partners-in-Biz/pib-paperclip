// Preview profiles. A profile always arrives through the admin API (the plugin reads it from
// the owner-set company config); the gateway never reads a profile from the repo or worktree.
// Strict: unknown keys, relative paths, a shell string instead of argv, or any declared egress
// are refused. Egress is denied unit-wide (IPAddressDeny=any), so wave 1 cannot honour it.
//
// {
//   name:    "storybook",                         must equal the preview's registered profile
//   command: ["storybook","dev","-p","$PORT"],   argv, no shell; "$PORT" is replaced
//   cwd:     "/abs/worktree/ui",                 absolute, existing directory
//   env:     { STORYBOOK_DISABLE_TELEMETRY: "1" }, the allowlist with its values (see env.mjs)
//   nodeEnv: "development",                      optional
//   limits:  { memoryMax: 1610612736, pidsMax: 256 }, optional, cgroup leaf limits
// }

import { statSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";
import { validateProfileEnv } from "./env.mjs";

export const DEFAULT_LIMITS = Object.freeze({ memoryMax: 1536 * 1024 ** 2, pidsMax: 256 });
const MEM_MIN = 64 * 1024 ** 2;
const MEM_MAX = 6 * 1024 ** 3;
const PIDS_MIN = 16;
const PIDS_MAX = 1024;
const NAME_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const KEYS = new Set(["name", "command", "cwd", "env", "nodeEnv", "limits", "egress"]);
const NODE_ENVS = new Set(["development", "production", "test"]);
export const PORT_TOKEN = "$PORT";

export class ProfileError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ProfileError";
    this.code = code;
  }
}

function declaresEgress(value) {
  if (value === undefined || value === null || value === false) return false;
  if (Array.isArray(value) && value.length === 0) return false;
  return true;
}

function plainString(v, max) {
  return typeof v === "string" && v.length > 0 && v.length <= max && !v.includes("\0");
}

/** Validates a profile object. Returns a frozen normalised copy or throws ProfileError. */
export function parseProfile(spec, { expectedName, checkCwd = true } = {}) {
  if (spec === undefined || spec === null) throw new ProfileError("no_profile", "No profile given; a preview never starts without one.");
  if (typeof spec !== "object" || Array.isArray(spec)) throw new ProfileError("profile_invalid", "The profile must be an object.");
  for (const k of Object.keys(spec)) {
    if (!KEYS.has(k)) throw new ProfileError("profile_invalid", `Unknown profile field "${k}".`);
  }
  if (declaresEgress(spec.egress)) {
    throw new ProfileError(
      "egress_not_supported",
      "This profile declares network egress. Previews have no outbound network in wave 1, so it cannot start.",
    );
  }
  if (typeof spec.name !== "string" || !NAME_RE.test(spec.name)) throw new ProfileError("profile_invalid", "Profile name is invalid.");
  if (expectedName !== undefined && spec.name !== expectedName) {
    throw new ProfileError("profile_mismatch", `This preview was registered with profile "${expectedName}", not "${spec.name}".`);
  }
  if (!Array.isArray(spec.command) || spec.command.length < 1 || spec.command.length > 64 || !spec.command.every((a) => plainString(a, 1024))) {
    throw new ProfileError("profile_invalid", "command must be an argv array of 1-64 non-empty strings (no shell).");
  }
  if (!plainString(spec.cwd, 1024) || !isAbsolute(spec.cwd) || normalize(spec.cwd) !== spec.cwd.replace(/\/+$/, "") || spec.cwd.split("/").includes("..")) {
    throw new ProfileError("profile_invalid", "cwd must be a normalised absolute path.");
  }
  if (checkCwd) {
    let st = null;
    try {
      st = statSync(spec.cwd);
    } catch {
      st = null;
    }
    if (!st?.isDirectory()) throw new ProfileError("cwd_missing", `cwd ${spec.cwd} is not a directory.`);
  }
  const env = validateProfileEnv(spec.env ?? {});
  if (spec.nodeEnv !== undefined && !NODE_ENVS.has(spec.nodeEnv)) throw new ProfileError("profile_invalid", "nodeEnv is invalid.");
  const limits = { ...DEFAULT_LIMITS };
  if (spec.limits !== undefined) {
    if (!spec.limits || typeof spec.limits !== "object" || Array.isArray(spec.limits)) throw new ProfileError("profile_invalid", "limits must be an object.");
    for (const k of Object.keys(spec.limits)) {
      if (k !== "memoryMax" && k !== "pidsMax") throw new ProfileError("profile_invalid", `Unknown limits field "${k}".`);
    }
    if (spec.limits.memoryMax !== undefined) {
      if (!Number.isInteger(spec.limits.memoryMax) || spec.limits.memoryMax < MEM_MIN || spec.limits.memoryMax > MEM_MAX) {
        throw new ProfileError("profile_invalid", "limits.memoryMax must be 64 MiB to 6 GiB in bytes.");
      }
      limits.memoryMax = spec.limits.memoryMax;
    }
    if (spec.limits.pidsMax !== undefined) {
      if (!Number.isInteger(spec.limits.pidsMax) || spec.limits.pidsMax < PIDS_MIN || spec.limits.pidsMax > PIDS_MAX) {
        throw new ProfileError("profile_invalid", `limits.pidsMax must be ${PIDS_MIN}-${PIDS_MAX}.`);
      }
      limits.pidsMax = spec.limits.pidsMax;
    }
  }
  return Object.freeze({
    name: spec.name,
    command: Object.freeze([...spec.command]),
    cwd: spec.cwd,
    env,
    nodeEnv: spec.nodeEnv ?? "development",
    limits: Object.freeze(limits),
  });
}

/** argv with every "$PORT" substring replaced by the port. */
export function commandFor(profile, port) {
  return profile.command.map((a) => a.split(PORT_TOKEN).join(String(port)));
}
