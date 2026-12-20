/**
 * What one Gemini Live slice is counted at, and the caps (plan PAR-16196 rev 4, Approach "Budget counter"; Q1).
 * All money is integer micro-USD (1 USD = 1,000,000), so sums are exact.
 *
 * Source: T0 real-API smoke on `models/gemini-4-live` (PAR-16210, 2026-12-03 08:22) and Google's pricing.md
 * (aistudio.google.com/docs/pricing.md, read on 2026-12-03): audio input USD 3 / 1M tokens, audio output USD 12 / 1M.
 * T0 measured output speech at 26 tok/s (USD 0.0187/min) and input speech at 25 tok/s (USD 0.0045/min), and saw the
 * whole conversation re-billed as input on every turn. The context term below is the worst case of the locked
 * context cap (`contextWindowCompression`, gemini-live.ts), priced at the audio input rate, the highest input rate.
 *
 * This is a counter of reserved slices at nominal rates, not a hard cap: Google's spend cap and the Cloud Billing
 * budget alert are the backstops. Raising a cap is a PiB money decision.
 */

/** One slice: the token's `expireTime` is mint time plus this. A longer call takes a new reservation per slice. */
export const LIVE_SLICE_MINUTES = 5;

/** Fresh audio both ways per minute: 0.0187 out + 0.0045 in, rounded up to USD 0.023. */
export const LIVE_AUDIO_MICRO_USD_PER_MIN = 23_000;

export const LIVE_THINKING_LEVELS = ["MINIMAL", "LOW", "MEDIUM", "HIGH"] as const;
export type LiveThinkingLevel = (typeof LIVE_THINKING_LEVELS)[number];

/** Thinking tokens per minute on top of the audio (T0: LOW is 30-60 tokens a short turn). */
export const LIVE_THINKING_MICRO_USD_PER_MIN: Record<LiveThinkingLevel, number> = {
  MINIMAL: 0,
  LOW: 3_000,
  MEDIUM: 6_000,
  HIGH: 12_000,
};

/**
 * Context re-billed per turn is capped by the lock at this many tokens (`contextWindowCompression.triggerTokens`).
 * PAR-16828: 5,000 -> 8,000, so the call-start briefing (up to about 2,000 tokens in the system instruction) leaves
 * room for the conversation itself; at 5,000 the window cut every few turns.
 */
export const LIVE_CONTEXT_TRIGGER_TOKENS = 8_000;
/** The sliding window cuts the context back to this many tokens (`slidingWindow.targetTokens`). */
export const LIVE_CONTEXT_TARGET_TOKENS = 5_000;
/** Turns a minute the count plans for. More is possible; the count is nominal. */
export const LIVE_PLANNING_TURNS_PER_MIN = 4;
/** USD 3 per 1M audio input tokens = 3 micro-USD per token. */
export const LIVE_INPUT_MICRO_USD_PER_TOKEN = 3;

/** 4 turns x 8,000 tokens x 3 micro-USD = USD 0.096 a minute. */
export const LIVE_CONTEXT_MICRO_USD_PER_MIN =
  LIVE_PLANNING_TURNS_PER_MIN * LIVE_CONTEXT_TRIGGER_TOKENS * LIVE_INPUT_MICRO_USD_PER_TOKEN;

/**
 * Screen share add-on per minute when the company allows sharing (plan rev 4, T5): USD 0.004. Frames also sit in the
 * context, which the context term above already counts at its worst case.
 */
export const LIVE_SCREEN_MICRO_USD_PER_MIN = 4_000;

/**
 * Instance-wide caps. Q1 set USD 1 a day and USD 5 a month: one slice is now USD 0.61 (LOW), so that was one 5-minute
 * slice a day. PAR-16828 raised them to USD 5 a day and USD 25 a month; PAR-17829 T1 lowers them to USD 2 a UTC day (3 slices,
 * 15 min nominal) and USD 10 a UTC month (16 slices, about 80 min nominal). The counts are nominal worst cases.
 */
export const LIVE_DAY_CAP_MICRO_USD = 2_000_000;
export const LIVE_MONTH_CAP_MICRO_USD = 10_000_000;

/**
 * What one slice reserves: LOW is 5 x (23,000 + 3,000 + 96,000) = 610,000 micro-USD (USD 0.61); with screen share
 * allowed, 5 x 4,000 more (USD 0.63). The add-on counts whenever sharing is allowed, shared or not.
 */
export function liveSliceMicroUsd(level: LiveThinkingLevel, screenShare = false): number {
  const screen = screenShare ? LIVE_SCREEN_MICRO_USD_PER_MIN : 0;
  return LIVE_SLICE_MINUTES * (LIVE_AUDIO_MICRO_USD_PER_MIN + LIVE_THINKING_MICRO_USD_PER_MIN[level] + LIVE_CONTEXT_MICRO_USD_PER_MIN + screen);
}

/** A known thinking level (case-insensitive), upper-cased; otherwise null. */
export function validThinkingLevel(raw: unknown): LiveThinkingLevel | null {
  const level = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  return (LIVE_THINKING_LEVELS as readonly string[]).includes(level) ? (level as LiveThinkingLevel) : null;
}
