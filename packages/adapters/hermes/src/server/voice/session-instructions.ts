/**
 * Agent instructions for a warm session through the local Hermes patch
 * (PAR-15073 plan, 5.4 "How the instructions reach the agent", decision D6;
 * contract from PAR-15335, Hermes fork commit 645f917d74).
 *
 * - Support: `initialize` answers `agentCapabilities._meta["pib.perSessionSystemPrompt"] === true`.
 *   Anything else is an unpatched Hermes: the host starts no warm process.
 * - Input: `_meta: {"pib.systemPrompt": text}` on `session/new` and
 *   `session/load`. A string of at most 1 MiB. It fills the session's
 *   ephemeral system prompt (the cold path's `HERMES_EPHEMERAL_SYSTEM_PROMPT`
 *   slot) and is never saved; a new process must send it again on load.
 * - Fail closed: a background service still on pre-patch code answers with a
 *   JSON-RPC error whose `data.details` starts with
 *   `pib_system_prompt_unavailable`. That means "warm off", not "retry".
 */
import { AcpRequestError } from "./acp-client.js";

export const PER_SESSION_PROMPT_CAPABILITY = "pib.perSessionSystemPrompt";
export const PER_SESSION_PROMPT_META_KEY = "pib.systemPrompt";
export const PER_SESSION_PROMPT_MAX_BYTES = 1024 * 1024;
const UNAVAILABLE_PREFIX = "pib_system_prompt_unavailable";

/** True only when the patched Hermes advertises the per-session prompt. */
export function supportsPerSessionPrompt(initializeResult: unknown): boolean {
  const capabilities = (initializeResult as { agentCapabilities?: { _meta?: unknown } } | null)?.agentCapabilities;
  const meta = capabilities?._meta;
  return !!meta && typeof meta === "object" && (meta as Record<string, unknown>)[PER_SESSION_PROMPT_CAPABILITY] === true;
}

/** Thrown when a session cannot get its instructions; the caller runs the turn cold. */
export class VoiceInstructionsError extends Error {
  constructor(
    readonly reason: "empty" | "too_large" | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "VoiceInstructionsError";
  }
}

/** The `_meta` of `session/new` / `session/load`. A warm session never starts without instructions. */
export function perSessionPromptMeta(systemPrompt: string): Record<string, string> {
  if (typeof systemPrompt !== "string" || !systemPrompt.trim()) {
    throw new VoiceInstructionsError("empty", "voice host: a warm session needs the agent instructions");
  }
  if (Buffer.byteLength(systemPrompt, "utf8") > PER_SESSION_PROMPT_MAX_BYTES) {
    throw new VoiceInstructionsError("too_large", "voice host: the agent instructions are over 1 MiB");
  }
  return { [PER_SESSION_PROMPT_META_KEY]: systemPrompt };
}

/** The patched viewer refused because the background service predates the patch. */
export function isPromptUnavailableError(error: unknown): boolean {
  if (!(error instanceof AcpRequestError)) return false;
  const details = (error.data as { details?: unknown } | null | undefined)?.details;
  return typeof details === "string" && details.startsWith(UNAVAILABLE_PREFIX);
}
