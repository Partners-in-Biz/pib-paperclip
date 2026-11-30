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
 *
 * The session's route (PAR-15552, the same patch extended): model, provider, reasoning and turn limit.
 * - Support: `initialize` also answers `agentCapabilities._meta["pib.perSessionRoute"] === true`.
 *   Without it `hermes acp` runs the Hermes home's default model, so the host starts no warm process.
 * - Input: `_meta: {"pib.sessionRoute": {model, provider?, reasoning?, maxTurns?}}` on `session/new`
 *   and `session/load`. The viewer holds it in memory and sends it with each prompt as that turn's
 *   one-turn route (as `/model --once`); the session's saved launch never takes it, so a typed cold run
 *   that resumes the session runs its own flags. A new process must send it again on load.
 * - Fail closed: a pre-patch background service answers `pib_session_route_unavailable`, as above.
 */
import { AcpRequestError } from "./acp-client.js";

export const PER_SESSION_PROMPT_CAPABILITY = "pib.perSessionSystemPrompt";
export const PER_SESSION_PROMPT_META_KEY = "pib.systemPrompt";
export const PER_SESSION_PROMPT_MAX_BYTES = 1024 * 1024;
const UNAVAILABLE_PREFIXES = ["pib_system_prompt_unavailable", "pib_session_route_unavailable"];

export const PER_SESSION_ROUTE_CAPABILITY = "pib.perSessionRoute";
export const PER_SESSION_ROUTE_META_KEY = "pib.sessionRoute";
/** Hermes's own limit on a one-turn route's turn limit (`gateway/session_cli_turn.py`). */
const MAX_ROUTE_TURNS = 10_000;

/** The route a warm session runs every turn with: what the cold path's flags would give the same run. */
export interface VoiceSessionRoute {
  model: string;
  /** Absent: the session's own provider (the cold path's `auto`). */
  provider?: string;
  /** Hermes's reasoning level word (`none`, `low`, ...). Absent: the session's own. */
  reasoning?: string;
  /** Absent: the session's own limit. */
  maxTurns?: number;
}

/** True only when the patched Hermes advertises the per-session prompt. */
export function supportsPerSessionPrompt(initializeResult: unknown): boolean {
  const capabilities = (initializeResult as { agentCapabilities?: { _meta?: unknown } } | null)?.agentCapabilities;
  const meta = capabilities?._meta;
  return !!meta && typeof meta === "object" && (meta as Record<string, unknown>)[PER_SESSION_PROMPT_CAPABILITY] === true;
}

/** True only when the patched Hermes also advertises the per-session route (PAR-15552). */
export function supportsPerSessionRoute(initializeResult: unknown): boolean {
  const capabilities = (initializeResult as { agentCapabilities?: { _meta?: unknown } } | null)?.agentCapabilities;
  const meta = capabilities?._meta;
  return !!meta && typeof meta === "object" && (meta as Record<string, unknown>)[PER_SESSION_ROUTE_CAPABILITY] === true;
}

/** Last value of any of `names` in argv order (`-m x`, `--model=x`), as argparse reads repeated flags. */
function lastFlag(args: readonly string[], names: readonly string[]): string | undefined {
  let value: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (names.includes(arg)) {
      if (index + 1 < args.length) value = args[index + 1];
      index += 1;
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 0 && names.includes(arg.slice(0, eq))) value = arg.slice(eq + 1);
  }
  return value;
}

/**
 * The route of a run, from the inputs the cold path turns into `hermes chat` flags: the model, the
 * resolved provider (`auto` = none), the turn limit, then `extraArgs`, which come last and so win.
 * The call start and the voice turn both call this, so they open and check the same route.
 */
export function voiceSessionRoute(input: {
  model: string;
  provider: string;
  maxTurns?: number | null;
  extraArgs?: readonly string[] | null;
}): VoiceSessionRoute | null {
  const args = [
    "-m", input.model,
    ...(input.provider && input.provider !== "auto" ? ["--provider", input.provider] : []),
    ...(input.maxTurns && input.maxTurns > 0 ? ["--max-turns", String(input.maxTurns)] : []),
    ...(input.extraArgs ?? []),
  ];
  const model = lastFlag(args, ["-m", "--model"])?.trim();
  if (!model) return null;
  const provider = lastFlag(args, ["--provider"])?.trim();
  const reasoning = lastFlag(args, ["--reasoning"])?.trim().toLowerCase();
  const turns = lastFlag(args, ["--max-turns"]);
  const maxTurns = turns !== undefined && /^\d+$/.test(turns.trim()) ? Number(turns.trim()) : undefined;
  return {
    model,
    ...(provider && provider !== "auto" ? { provider } : {}),
    ...(reasoning ? { reasoning } : {}),
    // 0 is Hermes's "unlimited", which a one-turn route cannot carry: the session's own limit stands.
    ...(maxTurns && maxTurns > 0 && maxTurns <= MAX_ROUTE_TURNS ? { maxTurns } : {}),
  };
}

/** Stable text of a route, for comparing the route a session was opened with against a turn's. */
export function voiceSessionRouteKey(route: VoiceSessionRoute): string {
  return JSON.stringify([route.model, route.provider ?? null, route.reasoning ?? null, route.maxTurns ?? null]);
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

/** The `_meta` of `session/new` / `session/load`: the instructions and the route. Neither is optional. */
export function perSessionMeta(systemPrompt: string, route: VoiceSessionRoute): Record<string, unknown> {
  if (!route || typeof route.model !== "string" || !route.model.trim()) {
    throw new VoiceInstructionsError("empty", "voice host: a warm session needs the run's model");
  }
  const wire = {
    model: route.model,
    ...(route.provider ? { provider: route.provider } : {}),
    ...(route.reasoning ? { reasoning: route.reasoning } : {}),
    ...(route.maxTurns ? { maxTurns: route.maxTurns } : {}),
  };
  return { ...perSessionPromptMeta(systemPrompt), [PER_SESSION_ROUTE_META_KEY]: wire };
}

/** The patched viewer refused because the background service predates the patch (prompt or route). */
export function isPromptUnavailableError(error: unknown): boolean {
  if (!(error instanceof AcpRequestError)) return false;
  const details = (error.data as { details?: unknown } | null | undefined)?.details;
  return typeof details === "string" && UNAVAILABLE_PREFIXES.some((prefix) => details.startsWith(prefix));
}
