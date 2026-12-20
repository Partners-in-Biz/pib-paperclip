/**
 * Gemini API prices, the usage settle rule and the USD 8/month hard cap (PAR-16129, plan PAR-16114 T1 AC3-AC4).
 * Owner: Ada; change by PR.
 *
 * Source: Google's pricing table, https://ai.google.dev/gemini-api/docs/pricing (served as
 * https://aistudio.google.com/docs/pricing), Standard paid tier, read 2026-12-02 (`GEMINI_PRICES_READ_ON`).
 * - Lyria 3 Clip Preview (30 s) USD 0.04 per song; Lyria 3.5 (full song) USD 0.08 per song. Flat per request.
 * - Nano Banana 3 (`gemini-nano-banana-3`) and Nano Banana 2.1 (`gemini-nano-banana-2.1`): input USD 1.50/1M
 *   (text/image/video); output USD 30/1M for images, USD 7.50/1M text and thinking.
 *   1K = 1,120 tokens = USD 0.0336; 2K = 1,680 tokens = USD 0.0504; 4K = 3,780 tokens = USD 0.113;
 *   8K = 11,340 tokens = USD 0.3402. Layered SVG shares the same text/image rates. (NB 2.1 offers 1K/2K only.)
 * - Gemini 3.8 Flash TTS: input USD 0.50/1M text, output USD 9.00/1M audio (= USD 0.00225 per 10 s) through
 *   2026-12-31; from 2027-01-01 input USD 1.00/1M, output USD 18.00/1M (= USD 0.0045 per 10 s).
 * - Gemini Omni 1.2 Flash: input USD 1.50/1M; output USD 12/1M video (USD 9/1M text); 360p 1,931, 720p 5,792 and
 *   1080p 8,688 video tokens per second.
 * - Gemini 4 Hydrogen: input USD 1.50/1M, output USD 7.50/1M (thinking included).
 *
 * Rules (plan "Typed outcome" and "The cap"):
 * - Every estimate adds input: (prompt chars / 4 + references x 1,120) tokens at the model's input rate.
 * - `usageCost` prices Google's `usage` with output AND thought tokens at the model's highest output rate (media), so
 *   it never prices below the bill. `settleCredits` = max(estimate, usage cost): a Gemini row is never adjusted down.
 * - The cap reads `credit_ledger.credits` for `generations.provider = 'gemini'` rows, all companies, refunds netted
 *   (rule PAR-6670). Writers: `reserve`/`refund`/`adjust` in ledger.ts, reached from every Gemini spend path (T2-T6).
 *   A throwing read propagates: the caller starts nothing (fail closed).
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { credits, num, table } from "../db.js";
import { StudioError } from "../errors.js";
import { USD_PER_CREDIT } from "../seedance-price.js";

export const GEMINI_PRICING_URL = "https://ai.google.dev/gemini-api/docs/pricing";
export const GEMINI_PRICES_READ_ON = "2026-12-08";

/**
 * USD 8 a month across every company: 128 credits. Lowered from USD 30 by PAR-17829 T1 (PiB, plan rev 3 allocation
 * table). Peet approved USD 40 of Gemini credit a month (PAR-10142); Studio was first set to USD 30 (PAR-16128). The same USD 40 also pays the Voice plugin's Gemini TTS (its own key
 * spend, which Studio cannot see), manual AI Studio use, a Google price change before a PR lands and two workers
 * passing the check at once during a rolling release (worst case about USD 3.25). A cap equal to the whole credit
 * would put the first overshoot on Peet's card; the old USD 30 kept USD 10 headroom, USD 8 leaves more. Changing it needs a PR, like
 * STABLE_AUDIO_MONTHLY_USD_CAP.
 */
export const GEMINI_MONTHLY_USD_CAP = 8;

export const GEMINI_MODELS = {
  musicClip: "lyria-3-clip-preview",
  musicFull: "lyria-3.5",
  image: "gemini-nano-banana-2.1",
  imageV3: "gemini-nano-banana-3",
  tts: "gemini-3.8-flash-tts",
  video: "gemini-omni-1.2-flash",
  write: "gemini-4-hydrogen",
} as const;

/**
 * A `generations` row that holds text Gemini wrote (gemini/write.ts), not a file: it succeeds with `asset_id` NULL.
 * Every reader of `asset_id` checks this so a text row never shows as a missing or broken file.
 */
export const isTextRow = (row: { provider?: string | null; model?: string | null }): boolean => row.provider === "gemini" && row.model === GEMINI_MODELS.write;

/** Flat price per request. */
export const LYRIA_USD: Readonly<Record<string, number>> = { "lyria-3-clip-preview": 0.04, "lyria-3.5": 0.08 };

export type ImageSize = "1K" | "2K" | "4K" | "8K";
export const NB3_IMAGE_USD: Readonly<Record<ImageSize, number>> = { "1K": 0.0336, "2K": 0.0504, "4K": 0.113, "8K": 0.3402 };
export const NB21_IMAGE_USD: Readonly<Record<"1K" | "2K", number>> = { "1K": 0.0336, "2K": 0.0504 };

/** The TTS price doubles from this instant (UTC). Prices switch by the request time. */
export const TTS_PRICE_SWITCH = Date.parse("2027-01-01T00:00:00Z");
/** USD per second of speech: USD 0.00225 per 10 s, then USD 0.0045 per 10 s. */
export const TTS_USD_PER_SECOND = { before: 0.000225, from: 0.00045 } as const;

export type OmniResolution = "360p" | "720p" | "1080p";
export const OMNI_TOKENS_PER_SECOND: Readonly<Record<OmniResolution, number>> = { "360p": 1931, "720p": 5792, "1080p": 8688 };
export const OMNI_VIDEO_USD_PER_M = 12;

export const HYDROGEN_USD_PER_M = { input: 1.5, output: 7.5 } as const;

/** Tokens Google counts for one reference image in the input (the 1K image size). */
export const REFERENCE_INPUT_TOKENS = 1120;

export interface TokenRates {
  /** USD per 1M input tokens. */
  input: number;
  /** USD per 1M output and thought tokens: the model's highest output rate, so usage never prices low. */
  output: number;
}

const after = (at: Date) => at.getTime() >= TTS_PRICE_SWITCH;

/** Token rates for every token-billed Gemini model; null for flat-priced ones (Lyria) and unknown ids. */
export function tokenRates(model: string, at: Date = new Date()): TokenRates | null {
  switch (model) {
    case GEMINI_MODELS.image:
    case GEMINI_MODELS.imageV3:
      return { input: 1.5, output: 30 };
    case GEMINI_MODELS.video:
      return { input: 1.5, output: OMNI_VIDEO_USD_PER_M };
    case GEMINI_MODELS.tts:
      return after(at) ? { input: 1.0, output: 18 } : { input: 0.5, output: 9 };
    case GEMINI_MODELS.write:
      return { input: HYDROGEN_USD_PER_M.input, output: HYDROGEN_USD_PER_M.output };
    default:
      return null;
  }
}

/** USD to Studio credits, at the precision `credits()` keeps. */
export const usdToCredits = (usd: number): number => credits(usd / USD_PER_CREDIT);

export const lyriaUsd = (model: string): number => {
  const usd = LYRIA_USD[model];
  if (usd === undefined) throw new StudioError(`No Gemini music price for "${model.slice(0, 40)}".`, "no_price");
  return usd;
};
export const imageUsd = (size: ImageSize): number => NB3_IMAGE_USD[size];
export const ttsUsd = (seconds: number, at: Date = new Date()): number => seconds * (after(at) ? TTS_USD_PER_SECOND.from : TTS_USD_PER_SECOND.before);
export const omniUsd = (seconds: number, resolution: OmniResolution): number => (seconds * OMNI_TOKENS_PER_SECOND[resolution] * OMNI_VIDEO_USD_PER_M) / 1_000_000;
export const hydrogenUsd = (inputTokens: number, outputTokens: number): number => (inputTokens * HYDROGEN_USD_PER_M.input + outputTokens * HYDROGEN_USD_PER_M.output) / 1_000_000;

/** Input tokens Studio assumes before the call: prompt chars / 4 (rounded up) plus 1,120 per reference image. */
export function estimateInput(promptChars: number, refs: number): number {
  const chars = Number.isFinite(promptChars) && promptChars > 0 ? promptChars : 0;
  const images = Number.isFinite(refs) && refs > 0 ? Math.ceil(refs) : 0;
  return Math.ceil(chars / 4) + images * REFERENCE_INPUT_TOKENS;
}

/** USD for `tokens` input tokens on `model` (0 for flat-priced models). */
export function inputUsd(model: string, tokens: number, at: Date = new Date()): number {
  const rates = tokenRates(model, at);
  return rates ? (tokens * rates.input) / 1_000_000 : 0;
}

/** The reserve for one call: its output price plus the estimated input, in credits. */
export function estimateCredits(model: string, outputUsd: number, promptChars: number, refs = 0, at: Date = new Date()): number {
  return usdToCredits(outputUsd + inputUsd(model, estimateInput(promptChars, refs), at));
}

const count = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/**
 * Google's `usage` priced in credits: input tokens at the input rate, output plus thought tokens at the output rate.
 * Null when the model is flat-priced or unknown, or `usage` is missing or not numbers (the estimate then stands).
 */
export function usageCost(model: string, usage: unknown, at: Date = new Date()): number | null {
  const rates = tokenRates(model, at);
  if (!rates || !usage || typeof usage !== "object") return null;
  const u = usage as Record<string, unknown>;
  const input = count(u.total_input_tokens);
  const output = count(u.total_output_tokens);
  const thought = u.total_thought_tokens === undefined ? 0 : count(u.total_thought_tokens);
  if (input === null || output === null || thought === null) return null;
  return usdToCredits((input * rates.input + (output + thought) * rates.output) / 1_000_000);
}

/** What a Gemini row ends up costing: never less than its estimate. */
export function settleCredits(estimate: number, usageCredits: number | null): number {
  if (usageCredits === null || !Number.isFinite(usageCredits)) return estimate;
  return Math.max(estimate, usageCredits);
}

/** The monthly cap in credits: 128. */
export const geminiCapCredits = (): number => usdToCredits(GEMINI_MONTHLY_USD_CAP);

/** Credits spent on Gemini this period, all companies, refunds and adjusts netted. */
export async function geminiUsage(ctx: PluginContext, period: string): Promise<number> {
  const rows = await ctx.db.query<{ used: unknown }>(
    `SELECT COALESCE(SUM(l.credits), 0) AS used FROM ${table(ctx, "credit_ledger")} l JOIN ${table(ctx, "generations")} g ON g.id = l.generation_id WHERE l.period = $1 AND g.provider = 'gemini'`,
    [period],
  );
  return credits(num(rows[0]?.used));
}

const usd = (creditCount: number) => (Math.round(creditCount * USD_PER_CREDIT * 100) / 100).toFixed(2);

/** Refuses when `needed` more credits would pass the cap. Throws before anything is reserved or sent. */
export function assertGeminiCapFits(used: number, needed: number): void {
  if (credits(used + needed) <= geminiCapCredits()) return;
  throw new StudioError(
    `Gemini's monthly limit of USD ${GEMINI_MONTHLY_USD_CAP} is used up: USD ${usd(used)} spent this month, this needs USD ${usd(needed)}. Nothing was started. It resets on the 1st (UTC).`,
    "provider_cap_reached",
  );
}

/**
 * Reads usage then checks the cap. A throwing read propagates: the caller starts nothing (fail closed). Callers run it
 * inside `withCompanyLock(companyId, () => withCompanyLock("provider:gemini", …))`, before the row INSERT and reserve.
 */
export async function checkGeminiCap(ctx: PluginContext, period: string, needed: number): Promise<number> {
  const used = await geminiUsage(ctx, period);
  assertGeminiCapFits(used, needed);
  return used;
}
