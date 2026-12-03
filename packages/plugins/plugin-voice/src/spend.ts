import type { PluginContext } from "@paperclipai/plugin-sdk";
import { LIVE_DAY_CAP_MICRO_USD, LIVE_MONTH_CAP_MICRO_USD } from "./live-price.js";

/**
 * The Gemini Live budget counter (plan PAR-16196 rev 4, Approach "Budget counter"). Instance-wide: one key, one
 * credit pool. Plugin state, scope `instance`, namespace `live-spend`, keys `month:YYYY-MM` and `day:YYYY-MM-DD`
 * (UTC), each an integer micro-USD. Nothing else is stored.
 *
 * It is a counter of reserved slices, not a hard cap. Every failure errs towards over-counting: a write that throws
 * stops at once with no rollback, so a counter can be above the true reservations but never below.
 */

const NAMESPACE = "live-spend";
const slot = (stateKey: string) => ({ scopeKind: "instance" as const, namespace: NAMESPACE, stateKey });

export const dayKey = (now: Date) => `day:${now.toISOString().slice(0, 10)}`;
export const monthKey = (now: Date) => `month:${now.toISOString().slice(0, 7)}`;

/** One reservation, with the keys it was written under, so a release after midnight still hits the same day. */
export interface LiveReservation {
  amount: number;
  day: string;
  month: string;
}

export type ReserveOutcome = { ok: true; reservation: LiveReservation } | { ok: false; reason: "budget_day" | "budget_month" | "state_error" };

/**
 * In-process async lock (as Studio's GEMINI_LOCK). Every read-modify-write of the counter runs inside it, so two
 * calls in one worker never read the same total. Two workers during a rolling release can each pass once (Risks).
 */
let tail: Promise<unknown> = Promise.resolve();
export function withSpendLock<T>(work: () => Promise<T>): Promise<T> {
  const run = tail.then(work, work);
  tail = run.catch(() => undefined);
  return run;
}

/** A missing key is 0. Anything but a non-negative integer is unreadable: fail closed. */
async function readCount(ctx: PluginContext, stateKey: string): Promise<number> {
  const saved = await ctx.state.get(slot(stateKey));
  if (saved === null || saved === undefined) return 0;
  if (typeof saved === "number" && Number.isSafeInteger(saved) && saved >= 0) return saved;
  throw new Error("live-spend counter unreadable");
}

/** Reserves `amount` micro-USD for one slice. Reads both, refuses over a cap, then writes month, then day. */
export function reserveLiveSlice(ctx: PluginContext, amount: number, now: Date = new Date()): Promise<ReserveOutcome> {
  return withSpendLock(async (): Promise<ReserveOutcome> => {
    const day = dayKey(now);
    const month = monthKey(now);
    let spentDay: number;
    let spentMonth: number;
    try {
      spentMonth = await readCount(ctx, month);
      spentDay = await readCount(ctx, day);
    } catch {
      return { ok: false, reason: "state_error" };
    }
    // Month first: a used-up month does not come back tomorrow, so it is the more useful reason.
    if (spentMonth + amount > LIVE_MONTH_CAP_MICRO_USD) return { ok: false, reason: "budget_month" };
    if (spentDay + amount > LIVE_DAY_CAP_MICRO_USD) return { ok: false, reason: "budget_day" };
    try {
      await ctx.state.set(slot(month), spentMonth + amount);
      await ctx.state.set(slot(day), spentDay + amount);
    } catch {
      // No rollback: the month may already hold this slice. Over-count, never under.
      return { ok: false, reason: "state_error" };
    }
    return { ok: true, reservation: { amount, day, month } };
  });
}

/**
 * Gives a reservation back. Only for a mint that answered non-2xx or threw in the same action (server-observed);
 * there is no client refund. Day first, then month; any throw stops and leaves the over-count. Never throws.
 */
export function releaseLiveSlice(ctx: PluginContext, reservation: LiveReservation): Promise<boolean> {
  return withSpendLock(async () => {
    try {
      const spentDay = await readCount(ctx, reservation.day);
      await ctx.state.set(slot(reservation.day), Math.max(0, spentDay - reservation.amount));
      const spentMonth = await readCount(ctx, reservation.month);
      await ctx.state.set(slot(reservation.month), Math.max(0, spentMonth - reservation.amount));
      return true;
    } catch {
      return false;
    }
  });
}
