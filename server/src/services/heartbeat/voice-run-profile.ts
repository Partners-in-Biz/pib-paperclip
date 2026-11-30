import { readVoiceTurnClaim } from "./voice-turn.js";
import { VOICE_WARM_CONTEXT_KEY } from "@paperclipai/hermes-paperclip-adapter/server";
import type { VoiceRunProfileSetting } from "./voice-run-setting.js";

/**
 * The voice run profile (plan PAR-15073 rev 4, 5.2, 5.3, 5.5; decisions D1 and D5; PAR-15302).
 *
 * A voice turn runs lighter than a typed turn: Sonnet 5.5 with reasoning off on the agent's own
 * provider, at most 6 tool turns, light preparation and no secret env value. The profile is derived
 * from the claim result stored on the run row (`runner_profile_json.voiceTurn`, PAR-15301), so a run
 * started again on the same row gets the same profile, and a run without the key (every run saved by
 * code before the claim existed, and every typed turn) gets none and launches exactly as today.
 *
 * `warm` is true at the setting "profile and warm" (M4e): the run's context then names the chat and person
 * the Hermes adapter's warm host keys on ({@link applyVoiceWarmContext}).
 * `preparation` and `secrets` are read by light preparation (M3c, PAR-15303); this module only maps the
 * model, effort and turn limit onto the adapter config, and adds the D5 line to the wake prompt.
 */

export const VOICE_RUN_MODEL = "claude-sonnet-5-5";
export const VOICE_RUN_MAX_TURNS = 6;

export type VoiceRunProfile = {
  model: typeof VOICE_RUN_MODEL;
  /** Always the agent's own provider (D1): the profile never names one. */
  provider: "agent";
  effort: "none";
  maxTurns: typeof VOICE_RUN_MAX_TURNS;
  preparation: "light";
  secrets: "none";
  warm: boolean;
};

/** The profile for a company's setting, or null when the setting is off. Pure. */
export function resolveVoiceRunProfile(company: { voiceRunProfile: VoiceRunProfileSetting }): VoiceRunProfile | null {
  if (company.voiceRunProfile !== "profile" && company.voiceRunProfile !== "profile_and_warm") return null;
  return {
    model: VOICE_RUN_MODEL,
    provider: "agent",
    effort: "none",
    maxTurns: VOICE_RUN_MAX_TURNS,
    preparation: "light",
    secrets: "none",
    warm: company.voiceRunProfile === "profile_and_warm",
  };
}

/** The profile of a claimed run: null unless the claim judged it a voice turn. */
export function voiceRunProfileForRun(run: { runnerProfileJson?: unknown }): VoiceRunProfile | null {
  const claim = readVoiceTurnClaim(run.runnerProfileJson);
  return claim ? resolveVoiceRunProfile({ voiceRunProfile: claim.setting }) : null;
}

/** Hermes flags the profile sets; the same flags in the agent's `extraArgs` would win, so they are dropped. */
const HERMES_PROFILE_FLAGS = new Set(["--reasoning", "--max-turns", "-m", "--model"]);

function withoutHermesProfileFlags(args: readonly string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (HERMES_PROFILE_FLAGS.has(arg)) {
      index += 1; // and its value
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 0 && HERMES_PROFILE_FLAGS.has(arg.slice(0, eq))) continue;
    kept.push(arg);
  }
  return kept;
}

/**
 * Adapter config keys that carry the profile, for the effective config of this run (agent config with
 * the issue overrides already merged). Empty for an adapter the profile does not map yet.
 *
 * The model changes only when the run already uses a Claude model, which is what the agent's own
 * provider then serves (D1). An agent on another provider keeps its model; turn limit and effort apply.
 */
export function voiceRunAdapterConfig(
  profile: VoiceRunProfile,
  input: { adapterType: string; config: Record<string, unknown> },
): Record<string, unknown> {
  if (input.adapterType !== "hermes_local") return {};
  const currentModel = typeof input.config.model === "string" ? input.config.model.trim() : "";
  const extraArgs = Array.isArray(input.config.extraArgs) && input.config.extraArgs.every((arg) => typeof arg === "string")
    ? withoutHermesProfileFlags(input.config.extraArgs as string[])
    : [];
  return {
    ...(currentModel === "" || currentModel.startsWith("claude-") ? { model: profile.model } : {}),
    maxTurnsPerRun: profile.maxTurns,
    // Hermes has no effort key: the reasoning level is a CLI flag, appended last so it wins.
    extraArgs: [...extraArgs, "--reasoning", profile.effort],
  };
}

export type AppliedVoiceRunProfile = {
  /** The run's adapter config overrides with the profile merged in last. */
  overrides: Record<string, unknown>;
  /**
   * The config the chat's session is judged and saved by: the run config with the profile's keys put
   * back to the agent's own values. A voice turn and a typed turn share one session (plan 5.3), so the
   * profile must not count as a configuration change that starts a fresh session.
   */
  sessionConfig: (runtimeConfig: Record<string, unknown>) => Record<string, unknown>;
};

/**
 * Merge the profile into a run's adapter config overrides. Called on the overrides after the router-mode
 * key filter, so that filter cannot drop the profile's keys. Without a profile the overrides and the
 * session config are returned as they are (same objects): every other run launches as today.
 */
export function applyVoiceRunProfile(
  overrides: Record<string, unknown>,
  input: { profile: VoiceRunProfile | null; adapterType: string; agentConfig: Record<string, unknown> },
): AppliedVoiceRunProfile {
  if (!input.profile) return { overrides, sessionConfig: (runtimeConfig) => runtimeConfig };
  const own = { ...input.agentConfig, ...overrides };
  const profileKeys = voiceRunAdapterConfig(input.profile, { adapterType: input.adapterType, config: own });
  return {
    overrides: { ...overrides, ...profileKeys },
    sessionConfig: (runtimeConfig) => {
      const restored = { ...runtimeConfig };
      for (const key of Object.keys(profileKeys)) {
        if (own[key] === undefined) delete restored[key];
        else restored[key] = own[key];
      }
      return restored;
    },
  };
}

/** The wake payload field adapters render as one prompt line (`renderPaperclipWakePrompt`). */
export const VOICE_TURN_NOTE_KEY = "voiceTurnNote";

/** Decision D5: what a voice turn has and does not have, and what to do instead. One line. */
export const VOICE_TURN_SECRETS_NOTE =
  "This is a voice turn: it has the Paperclip API but no secret env values (GitHub, Vercel, client logins and so on); if the request needs one, create a task for that work instead of trying it now.";

/**
 * Set or clear the D5 line on the run's wake payload. Server-owned: the field is always replaced, so a
 * typed turn never carries it, also when the wake data it was built from had it.
 */
export function applyVoiceTurnNote(context: Record<string, unknown>, profile: VoiceRunProfile | null, wakeKey = "paperclipWake"): void {
  const wake = context[wakeKey];
  if (typeof wake !== "object" || wake === null || Array.isArray(wake)) return;
  const voice = profile?.secrets === "none";
  if (!voice && !(VOICE_TURN_NOTE_KEY in wake)) return;
  const { [VOICE_TURN_NOTE_KEY]: _dropped, ...rest } = wake as Record<string, unknown>;
  context[wakeKey] = voice ? { ...rest, [VOICE_TURN_NOTE_KEY]: VOICE_TURN_SECRETS_NOTE } : rest;
}

/** M4g: the run is a claimed warm voice turn (the marker is server-owned: {@link applyVoiceWarmContext}). */
export function isVoiceWarmRun(context: Record<string, unknown>): boolean {
  const marker = context[VOICE_WARM_CONTEXT_KEY];
  return typeof marker === "object" && marker !== null && !Array.isArray(marker);
}

/**
 * Set or clear the warm marker on the run context (M4e). Server-owned and always replaced: only a claimed
 * voice turn at "profile and warm" on a local Hermes agent carries it, with the chat and person from the
 * claim stored on the run (never from a request). Every other run has it removed.
 */
export function applyVoiceWarmContext(
  context: Record<string, unknown>,
  input: { profile: VoiceRunProfile | null; runnerProfileJson: unknown; adapterType: string },
): void {
  delete context[VOICE_WARM_CONTEXT_KEY];
  if (!input.profile?.warm || input.adapterType !== "hermes_local") return;
  const claim = readVoiceTurnClaim(input.runnerProfileJson);
  if (!claim) return;
  context[VOICE_WARM_CONTEXT_KEY] = { chatId: claim.chatIssueId, personUserId: claim.userId };
}
