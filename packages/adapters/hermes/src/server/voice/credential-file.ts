/**
 * Per-process credential file of a warm voice process (PAR-15073 plan, 5.4
 * "How the credential reaches the agent"; PAR-15338).
 *
 * In Hermes 0.22.5 the env of `hermes acp` does not reach the agent's shell:
 * the agent runs inside the background service. So the host writes one file
 * per process, and each turn's prompt tells the agent to source it before an
 * API call. The file holds only the bridge address, the bridge token and the
 * ids that are not secret (agent, company, chat). It never holds a run token,
 * the agent identity key, a secret env value or a per-run scratch path, so a
 * leaked file is useless between turns and dead once the process stops.
 *
 * The file also unsets the identity key, per-run scratch keys and other run
 * keys, in case the background service was started by an earlier cold run and
 * kept that run's env.
 *
 * Mode 0600 in the host's private (0700) state dir. Deleted when the process
 * stops; `sweepLeftovers` deletes files whose process record is gone.
 */
import fs from "node:fs/promises";
import path from "node:path";

export const CREDENTIAL_PREFIX = "cred-";
export const CREDENTIAL_SUFFIX = ".env";

/** The only keys the file sets. */
export const VOICE_CREDENTIAL_KEYS = [
  "PAPERCLIP_API_URL",
  "PAPERCLIP_API_KEY",
  "PAPERCLIP_AGENT_ID",
  "PAPERCLIP_COMPANY_ID",
  "PAPERCLIP_TASK_ID",
] as const;

/**
 * Keys a warm process, its service and the agent's shell must never carry:
 * the agent identity key, per-run scratch keys (stale after their run) and
 * the other per-run keys. Dropped from every env the host spawns with and
 * unset by the credential file.
 */
export const VOICE_STRIPPED_ENV_KEYS: readonly string[] = [
  // Agent identity key (`AGENT_IDENTITY_ENV_KEYS` in adapter-utils).
  "PAPERCLIP_AGENT_KEY_ID",
  "PAPERCLIP_AGENT_PUBLIC_KEY",
  "PAPERCLIP_AGENT_PRIVATE_KEY",
  // Per-run scratch (`buildHeartbeatRunScratchEnv`); TMPDIR/TEMP/TMP may point at it too.
  "PAPERCLIP_RUN_SCRATCH_DIR",
  "PAPERCLIP_TASK_SCRATCH_DIR",
  "PAPERCLIP_SCRATCH_DIR",
  "PAPERCLIP_TMPDIR",
  "TMPDIR",
  "TEMP",
  "TMP",
  // Other per-run keys: the bridge binds the turn, nothing else names it.
  "PAPERCLIP_RUN_ID",
  "PAPERCLIP_WAKE_REASON",
  "PAPERCLIP_WAKE_COMMENT_ID",
  "PAPERCLIP_WAKE_PAYLOAD_JSON",
  "PAPERCLIP_RUNTIME_API_URL",
  "PAPERCLIP_RUNTIME_API_CANDIDATES_JSON",
  "PAPERCLIP_RUNTIME_TOOLS_AVAILABLE",
  "PAPERCLIP_RUNTIME_TOOLS_TOKEN",
  "PAPERCLIP_RUNTIME_TOOLS_MCP_URL",
  "PAPERCLIP_RUNTIME_TOOLS_EXPIRES_AT",
  "PAPERCLIP_RUNTIME_TOOLS_GUIDANCE",
  "PAPERCLIP_RUNTIME_TOOLS_CONNECTIONS_SEARCH_URL",
  "PAPERCLIP_RUNTIME_TOOLS_CONNECTION_REQUEST_URL",
];

const STRIPPED = new Set(VOICE_STRIPPED_ENV_KEYS);

/** `env` without the stripped keys (a copy). */
export function withoutVoiceStrippedKeys(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !STRIPPED.has(key.toUpperCase())));
}

export interface VoiceCredentialInput {
  /** Bridge origin, e.g. `http://127.0.0.1:41234`. */
  bridgeUrl: string;
  bridgeToken: string;
  agentId: string;
  companyId: string;
  chatId: string;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The file's text. Only the five keys of `VOICE_CREDENTIAL_KEYS` are set. */
export function renderVoiceCredentialFile(input: VoiceCredentialInput): string {
  const url = new URL(input.bridgeUrl);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) {
    throw new Error("voice credential file: the bridge must be a loopback http origin");
  }
  const values: Record<(typeof VOICE_CREDENTIAL_KEYS)[number], string> = {
    PAPERCLIP_API_URL: `${url.origin}/api`,
    PAPERCLIP_API_KEY: input.bridgeToken,
    PAPERCLIP_AGENT_ID: input.agentId,
    PAPERCLIP_COMPANY_ID: input.companyId,
    PAPERCLIP_TASK_ID: input.chatId,
  };
  for (const [name, value] of Object.entries(values)) {
    if (typeof value !== "string" || !value || /[\0-\x1f\x7f]/.test(value)) {
      throw new Error(`voice credential file: ${name} is empty or holds a control character`);
    }
  }
  return [
    "# Paperclip voice bridge: one warm process, deleted when it stops. Never print or copy.",
    `unset ${VOICE_STRIPPED_ENV_KEYS.join(" ")}`,
    ...VOICE_CREDENTIAL_KEYS.map((name) => `export ${name}=${shellQuote(values[name])}`),
    "",
  ].join("\n");
}

/** `cred-<id>.env` beside the process record `proc-<id>.json`. */
export function credentialFileName(recordId: string): string {
  return `${CREDENTIAL_PREFIX}${recordId}${CREDENTIAL_SUFFIX}`;
}

/** Write the file once (never over an existing one), readable by the service user only. */
export async function writeVoiceCredentialFile(stateDir: string, recordId: string, input: VoiceCredentialInput): Promise<string> {
  const text = renderVoiceCredentialFile(input);
  const file = path.join(stateDir, credentialFileName(recordId));
  await fs.writeFile(file, text, { mode: 0o600, flag: "wx" });
  // The mode of `writeFile` is narrowed by the umask only; set it exactly.
  await fs.chmod(file, 0o600);
  return file;
}

/**
 * The line each warm turn's prompt carries (M4e adds it). It names the file
 * and nothing secret.
 */
export function voiceCredentialPromptLine(file: string): string {
  if (!path.isAbsolute(file) || /[\0-\x1f'`$\\"]/.test(file)) throw new Error("voice credential file: unsafe path");
  return (
    `[voice] Before any Paperclip API call, load this call's credentials in the same shell command: start it with \`. '${file}' &&\`. ` +
    `It sets ${VOICE_CREDENTIAL_KEYS.join(", ")}. Never print, copy or save that file or PAPERCLIP_API_KEY.`
  );
}
