/**
 * One voice turn in a warm `hermes acp` process (PAR-15073 plan, 5.4 "Identity", "Cancel",
 * "Records"; M4e, PAR-15339).
 *
 * - The run and its token are bound to the process's bridge for this turn only, and unbound when
 *   the prompt ends, fails or is cancelled. The process never sees the run token.
 * - Prompt: the cold path's prompt for this wake (the new comment; the D5 line rides in the wake
 *   payload) plus the credential-file line. Runtime tools (the per-run MCP token) are not offered.
 * - Cancel: `ctx.signal` runs the host's cancel (unbind, ACP cancel, kill after 2 s); its outcome is
 *   reported in `resultJson.voiceCancel`. Stop's typed proof (M4f, PAR-15340) rides in
 *   `resultJson.warmTurnTermination` (contract: server `heartbeat/run-control.ts`): "prompt_ended"
 *   when the ACP prompt returned or was never sent, "process_killed" when the host saw the process
 *   exit. An unverified kill gives no proof, so Stop answers 409.
 * - Usage: the session row delta in Hermes's store, as the cold path books it; when the store is
 *   unreadable, the ACP `PromptResponse.usage` (session counters) minus this process's previous turn.
 * - `sessionParams` stays `{ sessionId }`, so the cold path resumes what a warm turn saved.
 */
import type { AdapterExecutionContext, AdapterExecutionResult, UsageSummary } from "@paperclipai/adapter-utils";
import { joinPromptSections } from "@paperclipai/adapter-utils/server-utils";
import { readSessionLineage, usageFromLineage, type SessionRow } from "../session-metering.js";
import { AcpRequestError, type AcpSessionUpdate } from "./acp-client.js";
import { voiceCredentialPromptLine } from "./credential-file.js";
import type { VoiceCancelResult, VoiceWarmProcess } from "./session-host.js";

export interface WarmVoiceTurnInput {
  ctx: AdapterExecutionContext;
  process: VoiceWarmProcess;
  sessionId: string;
  prompt: string;
  storeEnv: Record<string, string | undefined>;
  /** The session row before this turn (null: a session with nothing booked yet). */
  baseline: SessionRow | null;
  timeoutSec: number;
  provider: string;
  model: string;
  billingType: AdapterExecutionResult["billingType"];
}

/** Stop's typed proof of termination (M4f). Mirrors `WarmTurnTerminationProof` in the server's run-control. */
export type WarmTurnTermination = { kind: "prompt_ended"; stopReason: string } | { kind: "process_killed" };

/** The proof a cancel outcome gives; null when the host could not confirm the turn ended. */
export function warmTurnTermination(outcome: VoiceCancelResult, promptSent: boolean): WarmTurnTermination | null {
  if (!promptSent) return { kind: "prompt_ended", stopReason: "not_sent" };
  if (outcome.outcome === "prompt_ended") return { kind: "prompt_ended", stopReason: outcome.stopReason };
  if (outcome.outcome === "process_killed") return { kind: "process_killed" };
  return null;
}

/** ACP usage counters seen at the end of the last warm turn, per process and session. */
const lastAcpUsage = new Map<string, UsageSummary>();

function acpUsage(raw: unknown): UsageSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const u = raw as Record<string, unknown>;
  const usage = { inputTokens: n(u.inputTokens) + n(u.cachedWriteTokens), outputTokens: n(u.outputTokens), cachedInputTokens: n(u.cachedReadTokens) };
  return usage.inputTokens + usage.outputTokens + usage.cachedInputTokens > 0 ? usage : null;
}

function minus(now: UsageSummary, before: UsageSummary | undefined): UsageSummary {
  if (!before) return now;
  return {
    inputTokens: Math.max(0, now.inputTokens - before.inputTokens),
    outputTokens: Math.max(0, now.outputTokens - before.outputTokens),
    cachedInputTokens: Math.max(0, (now.cachedInputTokens ?? 0) - (before.cachedInputTokens ?? 0)),
  };
}

/**
 * Runs the turn warm. Null when nothing was sent to the process (it refused the prompt before
 * sending it): the caller then runs this same turn cold.
 */
export async function runWarmVoiceTurn(input: WarmVoiceTurnInput): Promise<AdapterExecutionResult | null> {
  const { ctx, process: warm, sessionId } = input;
  const result = (fields: Partial<AdapterExecutionResult>): AdapterExecutionResult => ({
    exitCode: null,
    signal: null,
    timedOut: false,
    provider: input.provider,
    model: input.model,
    sessionParams: { sessionId },
    sessionDisplayId: sessionId.slice(0, 16),
    ...fields,
  });
  await ctx.onCancellationReady?.();
  if (ctx.signal?.aborted) {
    return result({
      errorMessage: "Voice turn cancelled before it started",
      errorCode: "hermes_voice_cancelled",
      resultJson: { voiceWarm: true, voiceCancel: "no_prompt", warmTurnTermination: warmTurnTermination({ outcome: "no_prompt" }, false) },
    });
  }
  const runToken = (ctx as { authToken?: string }).authToken;
  if (!runToken) return null;
  const text = joinPromptSections([input.prompt, voiceCredentialPromptLine(warm.credentialFile)]);
  let binding: ReturnType<VoiceWarmProcess["bridge"]["bind"]>;
  try {
    binding = warm.bridge.bind({ runId: ctx.runId, runToken });
  } catch (error) {
    // Another turn is still bound (or the bridge is closed): nothing was sent, so this turn runs cold.
    await ctx.onLog("stdout", `[hermes] Warm bridge not free (${error instanceof Error ? error.message : String(error)}); running this turn cold\n`);
    return null;
  }
  let reply = "";
  let cancelled: Promise<VoiceCancelResult> | null = null;
  let timedOut = false;
  const cancel = () => {
    cancelled ??= warm.cancel();
  };
  ctx.signal?.addEventListener("abort", cancel, { once: true });
  const timer = input.timeoutSec > 0 ? setTimeout(() => {
    timedOut = true;
    cancel();
  }, input.timeoutSec * 1000) : null;
  timer?.unref?.();
  let stopReason: string | null = null;
  let rawUsage: unknown;
  let failure: unknown = null;
  let promptSent = false;
  try {
    ctx.onDispatch?.();
    await ctx.onLog("stdout", `[hermes] Voice turn runs warm in session ${sessionId} (pid ${warm.pid ?? "-"})\n`);
    // A Stop during the log line above found no prompt to cancel: never send it after that.
    if (!cancelled) {
      promptSent = true;
      const done = await warm.prompt({
        sessionId,
        text,
        onUpdate: (update: AcpSessionUpdate) => {
          const u = update.update;
          if (u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text" && typeof u.content.text === "string") reply += u.content.text;
        },
      });
      stopReason = done.stopReason;
      rawUsage = done.usage;
    }
  } catch (error) {
    failure = error;
  } finally {
    warm.bridge.unbind(binding.generation);
    ctx.signal?.removeEventListener("abort", cancel);
    if (timer) clearTimeout(timer);
  }
  // Refused before anything was sent (not instructed, busy, not running): the caller runs it cold.
  if (failure && !(failure instanceof AcpRequestError) && !cancelled) {
    await ctx.onLog("stdout", `[hermes] Warm process refused the prompt (${failure instanceof Error ? failure.message : String(failure)}); running this turn cold\n`);
    return null;
  }
  const cancelOutcome = cancelled ? await (cancelled as Promise<VoiceCancelResult>) : null;
  const termination = cancelOutcome ? warmTurnTermination(cancelOutcome, promptSent) : null;
  if (cancelOutcome && !termination) {
    await ctx.onLog("stdout", `[hermes] Voice turn cancel could not confirm the turn ended (${cancelOutcome.outcome})\n`);
  }

  const rows = await readSessionLineage(input.storeEnv, sessionId, input.baseline?.id);
  const booked = usageFromLineage(rows, input.baseline);
  const usageKey = `${warm.pid ?? "-"}:${sessionId}`;
  const acp = acpUsage(rawUsage);
  const acpBefore = lastAcpUsage.get(usageKey);
  if (acp) lastAcpUsage.set(usageKey, acp);
  while (lastAcpUsage.size > 64) lastAcpUsage.delete(lastAcpUsage.keys().next().value!);
  const usage = booked?.usage ?? (acp ? minus(acp, acpBefore) : undefined);
  const costUsd = booked?.costUsd;
  if (usage) {
    await ctx.onLog("stdout", `[hermes] Usage: input ${usage.inputTokens}, cached ${usage.cachedInputTokens ?? 0}, output ${usage.outputTokens}${booked ? "" : " (ACP counters)"}\n`);
  }
  if (reply) await ctx.onLog("stdout", `${reply}\n`);

  const fields: Partial<AdapterExecutionResult> = {
    ...(usage ? { usage, usageBasis: "per_run" as const, billingType: input.billingType } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(reply ? { summary: reply.slice(0, 2000) } : {}),
    resultJson: {
      result: reply,
      session_id: sessionId,
      usage: usage ?? null,
      cost_usd: costUsd ?? null,
      voiceWarm: true,
      ...(stopReason ? { stopReason } : {}),
      ...(cancelOutcome ? { voiceCancel: cancelOutcome.outcome } : {}),
      ...(termination ? { warmTurnTermination: termination } : {}),
    },
  };
  if (timedOut) return result({ ...fields, timedOut: true, errorMessage: `Timed out after ${input.timeoutSec}s` });
  if (cancelOutcome) return result({ ...fields, errorMessage: "Voice turn cancelled", errorCode: "hermes_voice_cancelled" });
  if (failure) return result({ ...fields, exitCode: 1, errorMessage: `Warm voice turn failed: ${failure instanceof Error ? failure.message : String(failure)}` });
  // PAR-15552: a prompt that ended `cancelled` although this run asked for no cancel and did not time out
  // was stopped by something else (the host's prompt ceiling, a Hermes-side stop): a failed run, not a reply.
  if (stopReason === "cancelled") {
    return result({ ...fields, exitCode: 1, errorMessage: "Warm voice turn ended cancelled without a cancel from this run", errorCode: "hermes_voice_prompt_cancelled" });
  }
  return result({ ...fields, exitCode: 0 });
}
