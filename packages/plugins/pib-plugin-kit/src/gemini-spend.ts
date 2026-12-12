/**
 * Gemini spend counter for plugin jobs (PAR-16199 plan rev 4, Approach 2; T1 = PAR-17394). Generalised from
 * `plugin-voice/src/spend.ts`.
 *
 * - Storage (rule PAR-6670): the calling plugin's own state. Instance scope, namespace `gemini-files-spend`, keys
 *   `month:YYYY-MM` and `day:YYYY-MM-DD`; company scope (same namespace), key `day:YYYY-MM-DD` for the per-company share
 *   (row 1b). UTC keys, integer micro-USD. Nothing else is stored.
 * - `reserveGeminiSpend` runs before every call with the call's worst case (the same `maxOutputTokens` the call
 *   sends). It checks month, then day, then the company share (60% of the day cap), and fails closed on a state error.
 * - `settleGeminiSpend` moves a reservation to the cost Google reports. It is never refused, also above the
 *   reservation or a cap. Without usage it keeps the reservation.
 * - `releaseGeminiSpend` gives a reservation back only for an outcome with `charged: "no"`.
 * - Every failure errs towards over-counting: a write that throws stops at once with no rollback.
 * - Every read-modify-write runs under one in-process lock. Two workers during a rolling release can each pass once.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";

export const GEMINI_SPEND_NAMESPACE = "gemini-files-spend";
/** Row 1b: one company may use at most this share of the plugin's day cap. */
export const GEMINI_COMPANY_DAY_SHARE = 0.6;

/** USD per 1M tokens equals micro-USD per token. `gemini-4-hydrogen` (pricing.md, read 2026-12-08). */
export const GEMINI_HYDROGEN_RATES: GeminiRates = { inputMicroUsdPerToken: 1.5, outputMicroUsdPerToken: 7.5 };

export interface GeminiRates {
  inputMicroUsdPerToken: number;
  /** Output and thinking tokens (they share `maxOutputTokens` and the output price). */
  outputMicroUsdPerToken: number;
}

export interface GeminiSpendCaps {
  monthCapMicroUsd: number;
  dayCapMicroUsd: number;
  /** Default `GEMINI_COMPANY_DAY_SHARE`. */
  companyShare?: number;
}

/** A reservation with the keys it was written under, so a settle after midnight still hits the same day and month. */
export interface GeminiReservation {
  amount: number;
  companyId: string;
  day: string;
  month: string;
}

export type GeminiReserveOutcome =
  | { ok: true; reservation: GeminiReservation }
  | { ok: false; reason: "budget_month" | "budget_day" | "budget_company" | "state_error" | "bad_input" };

type SpendState = Pick<PluginContext, "state">;

export const geminiSpendDayKey = (now: Date) => `day:${now.toISOString().slice(0, 10)}`;
export const geminiSpendMonthKey = (now: Date) => `month:${now.toISOString().slice(0, 7)}`;

const instanceSlot = (stateKey: string) => ({ scopeKind: "instance" as const, namespace: GEMINI_SPEND_NAMESPACE, stateKey });
const companySlot = (companyId: string, stateKey: string) => ({ scopeKind: "company" as const, scopeId: companyId, namespace: GEMINI_SPEND_NAMESPACE, stateKey });

const isCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/** Worst case for one call in micro-USD, rounded up: estimated input plus the full `maxOutputTokens`. */
export function geminiReserveMicroUsd(rates: GeminiRates, inputTokens: number, maxOutputTokens: number): number {
  return Math.ceil(inputTokens * rates.inputMicroUsdPerToken + maxOutputTokens * rates.outputMicroUsdPerToken);
}

/** Cost of a reported usage in micro-USD, rounded up; output and thinking at the output rate. Null without usage. */
export function geminiUsageMicroUsd(
  rates: GeminiRates,
  usage: { inputTokens: number; outputTokens: number; thoughtTokens: number } | null | undefined,
): number | null {
  if (!usage) return null;
  const parts = [usage.inputTokens, usage.outputTokens, usage.thoughtTokens];
  if (!parts.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) return null;
  return Math.ceil(usage.inputTokens * rates.inputMicroUsdPerToken + (usage.outputTokens + usage.thoughtTokens) * rates.outputMicroUsdPerToken);
}

let tail: Promise<unknown> = Promise.resolve();
/** In-process async lock (as Voice's `withSpendLock`): two calls in one worker never read the same total. */
export function withGeminiSpendLock<T>(work: () => Promise<T>): Promise<T> {
  const run = tail.then(work, work);
  tail = run.catch(() => undefined);
  return run;
}

/** A missing key is 0. Anything but a non-negative integer is unreadable: the caller fails closed. */
async function readCount(ctx: SpendState, slot: Parameters<PluginContext["state"]["get"]>[0]): Promise<number> {
  const saved = await ctx.state.get(slot);
  if (saved === null || saved === undefined) return 0;
  if (isCount(saved)) return saved;
  throw new Error("gemini-spend counter unreadable");
}

/** Reserves `amount` micro-USD for one call. Reads all three, refuses over a cap, then writes month, day, company. */
export function reserveGeminiSpend(ctx: SpendState, input: { companyId: string; amount: number; caps: GeminiSpendCaps; now?: Date }): Promise<GeminiReserveOutcome> {
  return withGeminiSpendLock(async (): Promise<GeminiReserveOutcome> => {
    const { companyId, amount, caps } = input;
    const share = caps.companyShare ?? GEMINI_COMPANY_DAY_SHARE;
    if (!companyId || !isCount(amount) || amount === 0 || !isCount(caps.monthCapMicroUsd) || !isCount(caps.dayCapMicroUsd) || !(share > 0 && share <= 1)) {
      return { ok: false, reason: "bad_input" };
    }
    const now = input.now ?? new Date();
    const day = geminiSpendDayKey(now);
    const month = geminiSpendMonthKey(now);
    let spentMonth: number;
    let spentDay: number;
    let spentCompany: number;
    try {
      spentMonth = await readCount(ctx, instanceSlot(month));
      spentDay = await readCount(ctx, instanceSlot(day));
      spentCompany = await readCount(ctx, companySlot(companyId, day));
    } catch {
      return { ok: false, reason: "state_error" };
    }
    // Month first: a used-up month does not come back tomorrow, so it is the most useful reason.
    if (spentMonth + amount > caps.monthCapMicroUsd) return { ok: false, reason: "budget_month" };
    if (spentDay + amount > caps.dayCapMicroUsd) return { ok: false, reason: "budget_day" };
    if (spentCompany + amount > Math.floor(caps.dayCapMicroUsd * share)) return { ok: false, reason: "budget_company" };
    try {
      await ctx.state.set(instanceSlot(month), spentMonth + amount);
      await ctx.state.set(instanceSlot(day), spentDay + amount);
      await ctx.state.set(companySlot(companyId, day), spentCompany + amount);
    } catch {
      // No rollback: earlier counters may already hold this call. Over-count, never under.
      return { ok: false, reason: "state_error" };
    }
    return { ok: true, reservation: { amount, companyId, day, month } };
  });
}

/** Adds `delta` (may be negative, floored at 0) to all three counters of a reservation. Throws on a state error. */
async function shift(ctx: SpendState, r: GeminiReservation, delta: number): Promise<void> {
  for (const slot of [companySlot(r.companyId, r.day), instanceSlot(r.day), instanceSlot(r.month)]) {
    const spent = await readCount(ctx, slot);
    await ctx.state.set(slot, Math.max(0, spent + delta));
  }
}

export type GeminiSettleOutcome = { settled: true; amount: number } | { settled: false; amount: number; reason: "no_usage" | "state_error" };

/**
 * Moves a reservation to `costMicroUsd` (from `geminiUsageMicroUsd`). Never refused: a cost above the reservation or
 * a cap is written as is. A null cost (no usage) keeps the reservation. `amount` is what the counters now hold for
 * this call (on a state error: the reservation, as far as we know). Never throws.
 */
export function settleGeminiSpend(ctx: SpendState, reservation: GeminiReservation, costMicroUsd: number | null): Promise<GeminiSettleOutcome> {
  return withGeminiSpendLock(async (): Promise<GeminiSettleOutcome> => {
    if (costMicroUsd === null || !isCount(costMicroUsd)) return { settled: false, amount: reservation.amount, reason: "no_usage" };
    const delta = costMicroUsd - reservation.amount;
    if (delta === 0) return { settled: true, amount: costMicroUsd };
    try {
      await shift(ctx, reservation, delta);
    } catch {
      return { settled: false, amount: reservation.amount, reason: "state_error" };
    }
    return { settled: true, amount: costMicroUsd };
  });
}

/**
 * Gives a reservation back, only for an outcome Google did not bill (`charged: "no"`). Anything else keeps it and
 * returns false. Company, then day, then month; any throw stops and leaves the over-count. Never throws.
 */
export function releaseGeminiSpend(ctx: SpendState, reservation: GeminiReservation, outcome: { charged: "no" | "maybe" }): Promise<boolean> {
  if (outcome?.charged !== "no") return Promise.resolve(false);
  return withGeminiSpendLock(async () => {
    try {
      await shift(ctx, reservation, -reservation.amount);
      return true;
    } catch {
      return false;
    }
  });
}
