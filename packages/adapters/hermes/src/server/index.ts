/**
 * Server-side adapter module exports.
 */

export { execute, prewarmHermesVoiceCall } from "./execute.js";
export {
  releaseWarmVoiceSession,
  setVoiceSessionHost,
  stopVoiceWarmChats,
  voiceSessionHost,
  VOICE_WARM_CONTEXT_KEY,
  voiceWarmFingerprint,
} from "./voice/warm-session.js";
export type { VoicePrewarmResult } from "./voice/warm-session.js";
export { testEnvironment } from "./test.js";
export { detectModel, parseModelFromConfig, resolveProvider, inferProviderFromModel } from "./detect-model.js";
export { getConfigSchema } from "./config-schema.js";
export {
  listHermesSkills as listSkills,
  syncHermesSkills as syncSkills,
  resolveHermesDesiredSkillNames as resolveDesiredSkillNames,
} from "./skills.js";
export { startVoiceTurnBridge, isForwardableVoiceBridgePath } from "./voice/turn-bridge.js";
export type { VoiceTurnBridge, VoiceTurnBinding, VoiceTurnBridgeEvent } from "./voice/turn-bridge.js";
export {
  createVoiceSessionHost,
  sweepLeftovers as sweepVoiceSessionHostLeftovers,
  buildVoiceServiceEnv,
  voiceHostFingerprint,
  VOICE_HOST_LIMITS,
} from "./voice/session-host.js";
export { voiceCredentialPromptLine, VOICE_STRIPPED_ENV_KEYS } from "./voice/credential-file.js";
export { supportsPerSessionPrompt, VoiceInstructionsError } from "./voice/session-instructions.js";
export type {
  VoiceSessionHost,
  VoiceSessionHostOptions,
  VoiceHostKey,
  VoiceWarmProcess,
  VoiceAcquireResult,
  VoiceCancelResult,
  VoiceHostStopReason,
} from "./voice/session-host.js";

import type { AdapterSessionCodec } from "@paperclipai/adapter-utils";

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Keep the ssh/sandbox identity a remote session was created on; local sessions carry none. */
function remoteIdentity(record: Record<string, unknown>): { remoteExecution?: Record<string, unknown> } {
  const remote = record.remoteExecution;
  return remote && typeof remote === "object" && !Array.isArray(remote) && Object.keys(remote).length > 0
    ? { remoteExecution: remote as Record<string, unknown> }
    : {};
}

/**
 * Session codec for structured validation and migration of session parameters.
 *
 * Hermes Agent uses a single `sessionId` for cross-heartbeat session continuity
 * via the `--resume` CLI flag. The codec validates and normalizes this field.
 */
export const sessionCodec: AdapterSessionCodec = {
  deserialize(raw: unknown) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const sessionId =
      readNonEmptyString(record.sessionId) ??
      readNonEmptyString(record.session_id);
    if (!sessionId) return null;
    return { sessionId, ...remoteIdentity(record) };
  },
  serialize(params: Record<string, unknown> | null) {
    if (!params) return null;
    const sessionId =
      readNonEmptyString(params.sessionId) ??
      readNonEmptyString(params.session_id);
    if (!sessionId) return null;
    return { sessionId, ...remoteIdentity(params) };
  },
  getDisplayId(params: Record<string, unknown> | null) {
    if (!params) return null;
    return readNonEmptyString(params.sessionId) ?? readNonEmptyString(params.session_id);
  },
};
