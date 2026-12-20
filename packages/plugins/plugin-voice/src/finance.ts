import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";

/**
 * Finance ledger estimates for voice spend (PAR-16294, PAR-16278 Stage 5). Voice has no table and no outbox: each
 * event is written once, straight after the provider call, and a failed write is logged and dropped. It never fails
 * the voice action. Every row is an estimate at nominal rates (`estimated: true`), keyed by a fresh id per
 * reservation or call, and carries the board user as `responsibleUserId`.
 */

/** Grok realtime: nominal USD 0.05 a minute. The mint is billed for its whole pass (`LIVE_TOKEN_SECONDS`), an upper bound. */
export const GROK_LIVE_MICRO_USD_PER_MIN = 50_000;
/** xAI TTS: nominal USD 4.20 per 1M characters. */
export const XAI_TTS_MICRO_USD_PER_CHAR = 4.2;
/** Gemini TTS: audio output at USD 12 per 1M tokens, about 1.7 tokens a spoken character, rounded up to 20 micro-USD. */
export const GEMINI_TTS_MICRO_USD_PER_CHAR = 20;

/**
 * Gemini TTS spend caps (PAR-17829 T3), kit namespace `tts-spend`, instance-wide: USD 1 a UTC month, USD 0.10 a UTC day.
 * One call reserves `chars x GEMINI_TTS_MICRO_USD_PER_CHAR` (at most 1,500 chars = 30,000 micro). Over a cap the
 * chunk goes to xAI, the path a Gemini error already takes.
 */
export const TTS_SPEND_NAMESPACE = "tts-spend";
export const TTS_MONTH_CAP_MICRO_USD = 1_000_000;
export const TTS_DAY_CAP_MICRO_USD = 100_000;

export type VoiceFinanceCategory = "voice_live" | "voice_tts";

/** Micro-USD (1e-6 USD) as a cents decimal string, exact: 430000 micro-USD is "43". */
export function microUsdToCents(micro: number): string {
  const total = Math.max(0, Math.round(micro));
  const whole = Math.floor(total / 10_000);
  const frac = String(total % 10_000).padStart(4, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : String(whole);
}

export interface VoiceFinanceEvent {
  /** The uuid of one reservation or call; `suffix` tells a debit from its credit. */
  id: string;
  suffix?: string;
  companyId: string;
  userId: string;
  agentId?: string | null;
  /** The task the call was about (the briefing's `issueId`); null with no task. Never a `projectId`: the report finds the project through `issues`. */
  issueId?: string | null;
  category: VoiceFinanceCategory;
  direction: "debit" | "credit";
  biller: "google" | "xai";
  provider: "gemini" | "grok";
  model: string;
  microUsd: number;
  description: string;
  quantity?: number;
  unit?: "request";
  metadata?: Record<string, unknown>;
}

export const newFinanceId = (): string => randomUUID();

/** Writes one estimate row. Never throws: a host failure is logged and the voice action goes on. */
export async function recordVoiceFinance(ctx: PluginContext, e: VoiceFinanceEvent): Promise<void> {
  try {
    await ctx.finance.recordEvent({
      companyId: e.companyId,
      idempotencyKey: `${e.category}:${e.id}${e.suffix ? `:${e.suffix}` : ""}`,
      eventKind: "inference_charge",
      direction: e.direction,
      biller: e.biller,
      amountCents: microUsdToCents(e.microUsd),
      currency: "USD",
      estimated: true,
      occurredAt: new Date().toISOString(),
      responsibleUserId: e.userId,
      agentId: e.agentId ?? null,
      issueId: e.issueId ?? null,
      billingCode: e.category,
      description: e.description,
      provider: e.provider,
      model: e.model,
      quantity: e.quantity ?? null,
      unit: e.unit ?? null,
      metadataJson: { category: e.category, ...e.metadata },
    });
  } catch (err) {
    ctx.logger.warn("voice finance event not recorded", { companyId: e.companyId, category: e.category, error: err instanceof Error ? err.message : String(err) });
  }
}
