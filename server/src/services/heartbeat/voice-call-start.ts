import type { Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { readVoiceRunProfileSetting } from "./voice-run-setting.js";

/**
 * Voice call start (plan PAR-15073 rev 4, 5.4 "Call start"; M3f, PAR-15332).
 *
 * The route `POST /companies/:companyId/chats/:agentRef/voice-call` runs the chat's own checks and then this:
 * rules 3 and 4 of `resolveVoiceTurn` (plugin enabled for the company, instance flag on, company setting not
 * off), at most one start per chat in {@link VOICE_CALL_START_WINDOW_MS}, then the reuse fill of M3c.
 *
 * It stores nothing and writes no activity. The window is process-local and holds company and chat ids and a
 * time only. At "profile and warm" it then pre-warms the chat (M4e, PAR-15339): the host process and the
 * chat's session; the result is not awaited by the route, so the person never waits on it.
 */

export const VOICE_CALL_START_WINDOW_MS = 30_000;
/** A bound on the window map; entries expire after the window anyway. */
const MAX_TRACKED_CHATS = 10_000;

export type VoiceCallPrefill = (input: { companyId: string; agentId: string; userId: string }) => Promise<{
  skills: "reused" | "filled" | "skipped";
  instructions: "reused" | "filled" | "skipped";
}>;

export type VoiceCallStartInput = { companyId: string; agentId: string; chatId: string; userId: string };

/** The warm start of one chat (M4e). Only called at "profile and warm", after the fill. */
export type VoiceCallPrewarm = (input: VoiceCallStartInput & { callStartedAt: number }) => Promise<unknown>;

/** What a start did. Null: nothing (a switch is off, a start of this chat is in the window, or the fill failed). */
export type VoiceCallStartResult = Awaited<ReturnType<VoiceCallPrefill>> | null;

export function createVoiceCallStarts(options: { now?: () => number; windowMs?: number } = {}) {
  const now = options.now ?? Date.now;
  const windowMs = options.windowMs ?? VOICE_CALL_START_WINDOW_MS;
  const startedAt = new Map<string, number>();

  /** True when this chat may start now; marks it started. Expired entries are dropped first. */
  function claim(key: string): boolean {
    const at = now();
    for (const [entry, time] of startedAt) if (at - time >= windowMs) startedAt.delete(entry);
    if (startedAt.has(key)) return false;
    startedAt.set(key, at);
    while (startedAt.size > MAX_TRACKED_CHATS) startedAt.delete(startedAt.keys().next().value!);
    return true;
  }

  return {
    async start(db: Db, deps: { readVoiceFlag: () => Promise<boolean>; prefill: VoiceCallPrefill; prewarm?: VoiceCallPrewarm },
      input: VoiceCallStartInput): Promise<VoiceCallStartResult> {
      const callStartedAt = now();
      // Rule 4, then rule 3 with the company half of rule 4 (the reader answers "off" for a missing,
      // not ready or disabled plugin). Checked before the window, so a start while off does not use it.
      if (!(await deps.readVoiceFlag())) return null;
      const setting = await readVoiceRunProfileSetting(db, input.companyId);
      if (setting === "off") return null;
      if (!claim(`${input.companyId}:${input.chatId}`)) return null;
      let prepared: VoiceCallStartResult;
      try {
        prepared = await deps.prefill({ companyId: input.companyId, agentId: input.agentId, userId: input.userId });
      } catch (err) {
        // The first voice turn then prepares in full, as a turn without a call start does.
        logger.warn({ err, companyId: input.companyId, agentId: input.agentId, chatId: input.chatId },
          "voice call start: preparation fill failed");
        return null;
      }
      // At "profile" nothing warm starts. The warm start runs on after the answer; its outcome is only logged.
      if (setting === "profile_and_warm" && deps.prewarm) {
        void deps.prewarm({ ...input, callStartedAt }).then(
          (result) => logger.info({ companyId: input.companyId, agentId: input.agentId, chatId: input.chatId, result },
            "voice call start: warm start"),
          (err) => logger.warn({ err, companyId: input.companyId, agentId: input.agentId, chatId: input.chatId },
            "voice call start: warm start failed"),
        );
      }
      return prepared;
    },
  };
}

/** The process-wide window the route uses (keys carry the company and the chat). */
export const sharedVoiceCallStarts = createVoiceCallStarts();
