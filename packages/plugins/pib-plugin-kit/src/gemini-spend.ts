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
 * - Namespace (PAR-17829 T2a): every helper takes an optional `namespace`; the default stays `gemini-files-spend`, so
 *   the counters telephony and accounting pdf-read already hold do not move. A reservation remembers its namespace, so
 *   settle and release write where reserve did. `exhaustGeminiSpendDay` sets a namespace's instance day counter to at
 *   least the day cap (after a 402), so the rest of that UTC day refuses without calling Google.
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
  /** Set only when reserved under a non-default namespace; absent = `GEMINI_SPEND_NAMESPACE`. */
  namespace?: string;
}

export type GeminiReserveOutcome =
  | { ok: true; reservation: GeminiReservation }
  | { ok: false; reason: "budget_month" | "budget_day" | "budget_company" | "state_error" | "bad_input" };

type SpendState = Pick<PluginContext, "state">;

export const geminiSpendDayKey = (now: Date) => `day:${now.toISOString().slice(0, 10)}`;
export const geminiSpendMonthKey = (now: Date) => `month:${now.toISOString().slice(0, 7)}`;

const instanceSlot = (stateKey: string, namespace = GEMINI_SPEND_NAMESPACE) => ({ scopeKind: "instance" as const, namespace, stateKey });
const companySlot = (companyId: string, stateKey: string, namespace = GEMINI_SPEND_NAMESPACE) => ({ scopeKind: "company" as const, scopeId: companyId, namespace, stateKey });
const validNamespace = (ns: unknown): ns is string => typeof ns === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(ns);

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
export function reserveGeminiSpend(
  ctx: SpendState,
  input: { companyId: string; amount: number; caps: GeminiSpendCaps; now?: Date; namespace?: string },
): Promise<GeminiReserveOutcome> {
  return withGeminiSpendLock(async (): Promise<GeminiReserveOutcome> => {
    const { companyId, amount, caps } = input;
    const share = caps.companyShare ?? GEMINI_COMPANY_DAY_SHARE;
    const ns = input.namespace ?? GEMINI_SPEND_NAMESPACE;
    if (!companyId || !isCount(amount) || amount === 0 || !isCount(caps.monthCapMicroUsd) || !isCount(caps.dayCapMicroUsd) || !(share > 0 && share <= 1) || !validNamespace(ns)) {
      return { ok: false, reason: "bad_input" };
    }
    const now = input.now ?? new Date();
    const day = geminiSpendDayKey(now);
    const month = geminiSpendMonthKey(now);
    let spentMonth: number;
    let spentDay: number;
    let spentCompany: number;
    try {
      spentMonth = await readCount(ctx, instanceSlot(month, ns));
      spentDay = await readCount(ctx, instanceSlot(day, ns));
      spentCompany = await readCount(ctx, companySlot(companyId, day, ns));
    } catch {
      return { ok: false, reason: "state_error" };
    }
    // Month first: a used-up month does not come back tomorrow, so it is the most useful reason.
    if (spentMonth + amount > caps.monthCapMicroUsd) return { ok: false, reason: "budget_month" };
    if (spentDay + amount > caps.dayCapMicroUsd) return { ok: false, reason: "budget_day" };
    if (spentCompany + amount > Math.floor(caps.dayCapMicroUsd * share)) return { ok: false, reason: "budget_company" };
    try {
      await ctx.state.set(instanceSlot(month, ns), spentMonth + amount);
      await ctx.state.set(instanceSlot(day, ns), spentDay + amount);
      await ctx.state.set(companySlot(companyId, day, ns), spentCompany + amount);
    } catch {
      // No rollback: earlier counters may already hold this call. Over-count, never under.
      return { ok: false, reason: "state_error" };
    }
    return { ok: true, reservation: { amount, companyId, day, month, ...(ns === GEMINI_SPEND_NAMESPACE ? {} : { namespace: ns }) } };
  });
}

/** Adds `delta` (may be negative, floored at 0) to all three counters of a reservation. Throws on a state error. */
async function shift(ctx: SpendState, r: GeminiReservation, delta: number): Promise<void> {
  const ns = r.namespace ?? GEMINI_SPEND_NAMESPACE;
  for (const slot of [companySlot(r.companyId, r.day, ns), instanceSlot(r.day, ns), instanceSlot(r.month, ns)]) {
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

/**
 * After a 402 (balance used up): raises the namespace's instance `day:` counter to at least `dayCapMicroUsd`, so every
 * reserve for the rest of that UTC day refuses without calling Google. The month and company counters are untouched.
 * An unreadable counter is overwritten with the cap. Returns false when the write fails or the input is bad. Never throws.
 */
export function exhaustGeminiSpendDay(ctx: SpendState, input: { dayCapMicroUsd: number; now?: Date; namespace?: string; day?: string }): Promise<boolean> {
  const ns = input.namespace ?? GEMINI_SPEND_NAMESPACE;
  if (!isCount(input.dayCapMicroUsd) || !validNamespace(ns)) return Promise.resolve(false);
  return withGeminiSpendLock(async () => {
    const slot = instanceSlot(input.day ?? geminiSpendDayKey(input.now ?? new Date()), ns);
    let spent = 0;
    try {
      spent = await readCount(ctx, slot);
    } catch {
      spent = 0;
    }
    if (spent >= input.dayCapMicroUsd) return true;
    try {
      await ctx.state.set(slot, input.dayCapMicroUsd);
      return true;
    } catch {
      return false;
    }
  });
}
