/**
 * The company config the worker reads (plan PAR-21208 rev 5, Approach 4): the projects with `live` enabled and,
 * per project, the preview profile. Owner-set in the plugin's company settings, never in the repo.
 *
 * The gateway validates the profile again (`services/pib-live-gateway/src/lifecycle/profile.mjs`); this parser
 * refuses early with a plain message so the task card can say why nothing started.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";

export interface LiveProfile {
  name: string;
  /** argv, no shell; "$PORT" is replaced by the gateway. */
  command: string[];
  /** Relative to the task's execution workspace, e.g. "ui". Empty: the workspace root. */
  workdir: string;
  env: Record<string, string>;
  nodeEnv?: "development" | "production" | "test";
  /** cgroup leaf limits for the preview; the gateway enforces the same ranges. */
  limits?: LiveLimits;
}

export interface LiveLimits {
  /** Bytes. */
  memoryMax?: number;
  pidsMax?: number;
}

/** The gateway's accepted ranges (`MEM_MIN`/`MEM_MAX`/`PIDS_MIN`/`PIDS_MAX` in lifecycle/profile.mjs). */
export const MEMORY_MAX_MIN = 64 * 1024 ** 2;
export const MEMORY_MAX_MAX = 6 * 1024 ** 3;
export const PIDS_MAX_MIN = 16;
export const PIDS_MAX_MAX = 1024;

/**
 * Sent when the profile sets no `memoryMax`. The gateway's own default (1.5 GiB) OOM-kills a cold `storybook dev`
 * while Vite bundles its dependencies (PAR-21979). Measured cold peak in a fresh pib-paperclip worktree, page loaded
 * in a browser: 3.0 GiB RSS / 2.9 GiB PSS for the process tree. 4 GiB leaves about a third of headroom.
 */
export const DEFAULT_MEMORY_MAX = 4 * 1024 ** 3;

export interface LiveProjectConfig {
  projectId: string;
  profile: LiveProfile;
}

export interface LiveConfig {
  projects: LiveProjectConfig[];
  /** The raw `signingKey` value (a secret ref object); resolved only when a token is minted. */
  signingKey: unknown;
}

const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const NODE_ENVS = new Set(["development", "production", "test"]);

export class LiveConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LiveConfigError";
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** A relative path inside the workspace: no leading slash, no `..`, no backslash. */
export function safeWorkdir(value: unknown): string {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string" || value.length > 256) throw new LiveConfigError("workdir must be a short relative path.");
  const parts = value.split("/").filter((p) => p !== "" && p !== ".");
  if (value.startsWith("/") || value.includes("\\") || value.includes("\0") || parts.includes("..")) {
    throw new LiveConfigError("workdir must stay inside the task's workspace (relative, no '..').");
  }
  return parts.join("/");
}

export function parseProfile(raw: unknown): LiveProfile {
  if (!isRecord(raw)) throw new LiveConfigError("The project has no preview profile.");
  if (raw.egress !== undefined && raw.egress !== null && !(Array.isArray(raw.egress) && raw.egress.length === 0) && raw.egress !== false) {
    throw new LiveConfigError("This profile declares network egress. Previews have no outbound network in wave 1, so it cannot start.");
  }
  if (typeof raw.name !== "string" || !NAME_RE.test(raw.name)) throw new LiveConfigError("Profile name is missing or invalid.");
  const command = raw.command;
  if (!Array.isArray(command) || command.length < 1 || command.length > 64 || !command.every((a) => typeof a === "string" && a.length > 0 && a.length <= 1024)) {
    throw new LiveConfigError("Profile command must be a list of 1-64 arguments (no shell).");
  }
  const env: Record<string, string> = {};
  if (raw.env !== undefined) {
    if (!isRecord(raw.env)) throw new LiveConfigError("Profile env must be NAME: value pairs.");
    for (const [name, value] of Object.entries(raw.env)) {
      if (!ENV_NAME_RE.test(name) || typeof value !== "string") throw new LiveConfigError(`Profile env "${name}" is invalid.`);
      env[name] = value;
    }
  }
  const profile: LiveProfile = { name: raw.name, command: [...command] as string[], workdir: safeWorkdir(raw.workdir), env };
  if (raw.nodeEnv !== undefined) {
    if (typeof raw.nodeEnv !== "string" || !NODE_ENVS.has(raw.nodeEnv)) throw new LiveConfigError("Profile nodeEnv is invalid.");
    profile.nodeEnv = raw.nodeEnv as LiveProfile["nodeEnv"];
  }
  if (raw.limits !== undefined && raw.limits !== null) profile.limits = parseLimits(raw.limits);
  return profile;
}

export function parseLimits(raw: unknown): LiveLimits {
  if (!isRecord(raw)) throw new LiveConfigError("Profile limits must be an object.");
  for (const key of Object.keys(raw)) {
    if (key !== "memoryMax" && key !== "pidsMax") throw new LiveConfigError(`Profile limits field "${key}" is unknown.`);
  }
  const limits: LiveLimits = {};
  if (raw.memoryMax !== undefined) {
    const v = raw.memoryMax;
    if (typeof v !== "number" || !Number.isInteger(v) || v < MEMORY_MAX_MIN || v > MEMORY_MAX_MAX) {
      throw new LiveConfigError("Profile limits.memoryMax must be 64 MiB to 6 GiB, in bytes.");
    }
    limits.memoryMax = v;
  }
  if (raw.pidsMax !== undefined) {
    const v = raw.pidsMax;
    if (typeof v !== "number" || !Number.isInteger(v) || v < PIDS_MAX_MIN || v > PIDS_MAX_MAX) {
      throw new LiveConfigError(`Profile limits.pidsMax must be ${PIDS_MAX_MIN}-${PIDS_MAX_MAX}.`);
    }
    limits.pidsMax = v;
  }
  return limits;
}

/** The limits sent to the gateway's `/start`: the profile's own, with `DEFAULT_MEMORY_MAX` when it sets no memory cap. */
export function startLimits(profile: LiveProfile): { memoryMax: number; pidsMax?: number } {
  const pidsMax = profile.limits?.pidsMax;
  return { memoryMax: profile.limits?.memoryMax ?? DEFAULT_MEMORY_MAX, ...(pidsMax !== undefined ? { pidsMax } : {}) };
}

/** Parses the saved config. A malformed project entry is skipped here and refused by `projectConfig`. */
export function parseConfig(raw: Record<string, unknown>): LiveConfig {
  const projects: LiveProjectConfig[] = [];
  for (const entry of Array.isArray(raw.projects) ? raw.projects : []) {
    if (!isRecord(entry) || typeof entry.projectId !== "string" || !entry.projectId.trim()) continue;
    projects.push({ projectId: entry.projectId.trim(), profile: entry.profile as LiveProfile });
  }
  return { projects, signingKey: raw.signingKey };
}

export async function readLiveConfig(ctx: PluginContext, companyId: string): Promise<LiveConfig> {
  const raw = await ctx.config.get(companyId);
  return parseConfig(isRecord(raw) ? raw : {});
}

/** The project's entry with a validated profile, or null when `live` is not enabled for it. Throws on a bad profile. */
export function projectConfig(config: LiveConfig, projectId: string | null | undefined): LiveProjectConfig | null {
  if (!projectId) return null;
  const entry = config.projects.find((p) => p.projectId === projectId);
  if (!entry) return null;
  return { projectId: entry.projectId, profile: parseProfile(entry.profile) };
}

/** JSON schema of the `projects` setting. */
export const projectsConfigField = {
  type: "array",
  title: "Projects with Live Build View",
  description: "Each project gets one preview profile. The preview starts when an agent run starts on a task in the project that has the `live` label.",
  items: {
    type: "object",
    required: ["projectId", "profile"],
    properties: {
      projectId: { type: "string", title: "Project id" },
      profile: {
        type: "object",
        title: "Preview profile",
        required: ["name", "command"],
        properties: {
          name: { type: "string", title: "Profile name", description: "For example storybook or static-fixture." },
          command: { type: "array", title: "Start command", description: "Arguments, no shell. $PORT is replaced by the gateway.", items: { type: "string" } },
          workdir: { type: "string", title: "Folder", description: "Relative to the task's workspace, for example ui. Empty: the workspace root." },
          env: { type: "object", title: "Environment", description: "Only these variables (plus PATH, HOME, NODE_ENV, PORT) reach the preview. No credentials.", additionalProperties: { type: "string" } },
          nodeEnv: { type: "string", enum: ["development", "production", "test"], title: "NODE_ENV" },
          limits: {
            type: "object",
            title: "Limits",
            description: "Optional. memoryMax in bytes (64 MiB to 6 GiB, default 4 GiB); pidsMax 16-1024 (default: the gateway's 256).",
            properties: {
              memoryMax: { type: "integer", title: "Memory cap (bytes)", minimum: MEMORY_MAX_MIN, maximum: MEMORY_MAX_MAX },
              pidsMax: { type: "integer", title: "Process cap", minimum: PIDS_MAX_MIN, maximum: PIDS_MAX_MAX },
            },
          },
        },
      },
    },
  },
};
