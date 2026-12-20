/**
 * Gemini Decisions spend rollup (PAR-21483 plan rev 5, Approach 4; T3a = PAR-21590).
 *
 * Kit Decisions keep a per-company day counter in the plugin's own state (`decisions.ts` namespace
 * `gemini-decisions-spend`, company scope, key `day:YYYY-MM-DD`, integer micro-USD). Once a day this job reports what
 * each counter grew (or shrank) by since the last report as one finance event per plugin, company and UTC day.
 *
 * - Kill switch: the company setting `decisionsRollupEnabled` (default true). `false` skips the company before any
 *   state read or emit. The plugins keep their settings per company, so the switch is per company.
 * - Grace: day D is reported only when `now >= D+1 01:00 UTC` (late settles of calls reserved just before midnight).
 *   The job runs at `15 1 * * *`.
 * - Window: D-1 to D-3. A company without `rollup:startedAt` (first run) also covers every day from the 1st of the
 *   previous month. The marker is written only after a run with no failure for that company, so a failed backfill is
 *   retried next night. Counters are never deleted, so old days stay readable.
 * - State per company and day (company scope, namespace `gemini-decisions-rollup`, key `day:<D>`): `{e, seq, pending}`.
 *   `e` is the counter value already reported, `seq` the next event's sequence number, `pending` the counter value an
 *   emit is under way for. `pending` is written before the emit and reused on a retry even if the live counter moved,
 *   so a retry re-sends the same receipt (`created: false`). The movement is reported under the next `seq`.
 * - Event: key `decisions:<pluginId>:<companyId>:<D>:<seq>`, amount `|c - e| / 10,000` cents (debit when the counter
 *   grew, credit when it shrank), fixed `occurredAt = <D>T23:59:59.999Z`, `estimated: true`, `projectId` null. The
 *   receipt is a pure function of the stored `(D, seq, pending, e)`.
 * - The amount is an upper bound: a call without reported usage keeps its worst-case reservation in the counter.
 * - A 409 (same key, different receipt) is logged with the key only, counted, and leaves the state as it is. Other
 *   companies and days go on. The job throws at the end when anything failed, so `trackJob` records the failure.
 *
 * Known race: two workers running the job at the same moment (a rolling release plus a manual trigger) can both write
 * `pending` for one day; the slower one then gets a 409 and the job fails loudly. The in-process guard stops overlap
 * inside one worker.
 */
import type { JsonSchema, PluginContext, PluginFinanceEventInput } from "@paperclipai/plugin-sdk";
import { trackJob } from "./cockpit.js";
import { readConfig } from "./config.js";
import { GEMINI_DECISION_MODEL_DEFAULT, GEMINI_DECISIONS_SPEND_NAMESPACE } from "./decisions.js";
import { financeErrorStatus } from "./finance-outbox.js";

export const DECISIONS_ROLLUP_NAMESPACE = "gemini-decisions-rollup";
export const DECISIONS_ROLLUP_SETTING = "decisionsRollupEnabled";
export const DECISIONS_ROLLUP_STARTED_KEY = "rollup:startedAt";
/** Days before today that every run looks at (D-1 to D-3). */
export const DECISIONS_ROLLUP_WINDOW_DAYS = 3;
/** Hours after the end of day D before D is reported. */
export const DECISIONS_ROLLUP_GRACE_HOURS = 1;

/** Declare in the plugin manifest's `jobs`; register with `registerDecisionsRollupJob`. */
export const DECISIONS_ROLLUP_JOB = {
  jobKey: "decisions-spend-rollup",
  displayName: "Report Gemini Decisions spend",
  description:
    "Once a day, writes this plugin's Gemini Decisions spend per company and UTC day to the finance ledger (an upper bound). Switch it off per company with the setting \"Report Gemini Decisions spend\".",
  schedule: "15 1 * * *",
} as const;

/** The company setting that switches the rollup off. Add it to the plugin's `instanceConfigSchema.properties`. */
export function decisionsRollupSettingSchema(): JsonSchema {
  return {
    type: "boolean",
    title: "Report Gemini Decisions spend",
    description:
      "Once a day, write this plugin's Gemini Decisions spend for the company to the finance ledger (an upper bound: a call Google reports no usage for counts at its worst case). Turn off to stop it at once.",
    default: true,
  } as JsonSchema;
}

interface RollupDayState {
  e: number;
  seq: number;
  pending: number | null;
}

export interface DecisionRollupResult {
  /** Companies with the rollup switched off. */
  disabled: number;
  companies: number;
  /** Events the host recorded now. */
  created: number;
  /** Re-sent receipts the host already had (`created: false`). */
  replayed: number;
  /** 409s: the key was used for a different receipt. State not advanced. */
  conflicts: number;
  /** Other failures (unreadable state or counter, host error, state write). State not advanced past the failure. */
  failed: number;
  /** True when another run was still going in this worker. */
  skipped: boolean;
}

const DAY_MS = 86_400_000;
const isCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const counterSlot = (companyId: string, day: string) => ({ scopeKind: "company" as const, scopeId: companyId, namespace: GEMINI_DECISIONS_SPEND_NAMESPACE, stateKey: `day:${day}` });
const rollupSlot = (companyId: string, stateKey: string) => ({ scopeKind: "company" as const, scopeId: companyId, namespace: DECISIONS_ROLLUP_NAMESPACE, stateKey });

/** Days to report, oldest first: the window (or, on a first run, from the 1st of the previous month), past the grace. */
export function decisionRollupDays(now: Date, firstRun: boolean): string[] {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const from = firstRun ? Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1) : today - DECISIONS_ROLLUP_WINDOW_DAYS * DAY_MS;
  const days: string[] = [];
  for (let d = from; d < today; d += DAY_MS) {
    if (now.getTime() >= d + DAY_MS + DECISIONS_ROLLUP_GRACE_HOURS * 3_600_000) days.push(dayOf(d));
  }
  return days;
}

/** The finance receipt for one report. Pure: the same stored values give the same bytes. */
export function decisionRollupEvent(input: { pluginId: string; companyId: string; day: string; seq: number; counter: number; reported: number }): PluginFinanceEventInput {
  const delta = input.counter - input.reported;
  return {
    companyId: input.companyId,
    idempotencyKey: `decisions:${input.pluginId}:${input.companyId}:${input.day}:${input.seq}`,
    eventKind: "inference_charge",
    direction: delta >= 0 ? "debit" : "credit",
    biller: "google",
    // micro-USD / 10,000 = cents; at most 4 decimals, exact.
    amountCents: Number((Math.abs(delta) / 10_000).toFixed(4)),
    currency: "USD",
    estimated: true,
    occurredAt: `${input.day}T23:59:59.999Z`,
    projectId: null,
    model: GEMINI_DECISION_MODEL_DEFAULT,
    description: `Gemini Decisions spend, ${input.pluginId}, ${input.day} (upper bound: a call with no reported usage counts at its worst-case reservation)`,
    metadataJson: { category: "decisions", plugin: input.pluginId, counterMicro: input.counter, seq: input.seq },
  };
}

function readDayState(saved: unknown): RollupDayState {
  if (saved === null || saved === undefined) return { e: 0, seq: 0, pending: null };
  const s = saved as Partial<RollupDayState>;
  if (typeof saved === "object" && isCount(s.e) && isCount(s.seq) && (s.pending === null || isCount(s.pending))) return { e: s.e, seq: s.seq, pending: s.pending };
  throw new Error("decisions rollup state unreadable");
}

type Outcome = "none" | "created" | "replayed" | "conflict" | "failed";

async function rollupDay(ctx: PluginContext, pluginId: string, companyId: string, day: string): Promise<Outcome> {
  const where = { plugin: pluginId, companyId, day };
  let state: RollupDayState;
  let counter: number;
  try {
    state = readDayState(await ctx.state.get(rollupSlot(companyId, `day:${day}`)));
    if (state.pending !== null) {
      counter = state.pending; // a retry: same receipt as the attempt that may have landed
    } else {
      const live = await ctx.state.get(counterSlot(companyId, day));
      if (live !== null && live !== undefined && !isCount(live)) throw new Error("decisions spend counter unreadable");
      counter = isCount(live) ? live : 0;
      if (counter === state.e) return "none";
      state = { ...state, pending: counter };
      await ctx.state.set(rollupSlot(companyId, `day:${day}`), state);
    }
  } catch (error) {
    ctx.logger.warn("Decisions rollup could not read or prepare a day", { ...where, error: error instanceof Error ? error.message : String(error) });
    return "failed";
  }
  if (counter === state.e) {
    // A pending that equals what was reported has nothing to send; clear it.
    try {
      await ctx.state.set(rollupSlot(companyId, `day:${day}`), { e: state.e, seq: state.seq, pending: null });
      return "none";
    } catch {
      return "failed";
    }
  }
  const event = decisionRollupEvent({ pluginId, companyId, day, seq: state.seq, counter, reported: state.e });
  let created: boolean;
  try {
    created = (await ctx.finance.recordEvent(event)).created;
  } catch (error) {
    const status = financeErrorStatus(error);
    if (status === 409) {
      ctx.logger.warn("Decisions rollup key already used for a different receipt; state not advanced", { key: event.idempotencyKey });
      return "conflict";
    }
    ctx.logger.warn("Decisions rollup emit failed; retried next run with the same receipt", { key: event.idempotencyKey, status });
    return "failed";
  }
  try {
    await ctx.state.set(rollupSlot(companyId, `day:${day}`), { e: counter, seq: state.seq + 1, pending: null });
  } catch (error) {
    ctx.logger.warn("Decisions rollup emitted but could not save its state; the next run re-sends the same receipt", { key: event.idempotencyKey, error: error instanceof Error ? error.message : String(error) });
    return "failed";
  }
  return created ? "created" : "replayed";
}

async function actionableCompanies(ctx: PluginContext): Promise<string[]> {
  const ids: string[] = [];
  for (let offset = 0; ; offset += 100) {
    const page = await ctx.companies.list({ limit: 100, offset, actionableOnly: true });
    for (const company of page) if (company?.id) ids.push(String(company.id));
    if (page.length < 100) return ids;
  }
}

let running = false;

/**
 * One run of the rollup for every company with saved settings. Returns the counts; throws at the end (after every
 * company was tried) when any day hit a conflict or a failure, so `trackJob` records it.
 */
export async function emitDecisionSpendRollup(ctx: PluginContext, pluginId: string, now: Date = new Date()): Promise<DecisionRollupResult> {
  const result: DecisionRollupResult = { disabled: 0, companies: 0, created: 0, replayed: 0, conflicts: 0, failed: 0, skipped: false };
  if (running) return { ...result, skipped: true };
  running = true;
  try {
    for (const companyId of await actionableCompanies(ctx)) {
      let enabled = true;
      try {
        enabled = (await readConfig(ctx, companyId))[DECISIONS_ROLLUP_SETTING] !== false;
      } catch (error) {
        // Unknown setting: do not report blind; count it so the job shows the failure.
        ctx.logger.warn("Decisions rollup could not read the company settings", { plugin: pluginId, companyId, error: error instanceof Error ? error.message : String(error) });
        result.failed += 1;
        continue;
      }
      if (!enabled) {
        result.disabled += 1;
        continue;
      }
      result.companies += 1;
      let firstRun: boolean;
      try {
        firstRun = !(await ctx.state.get(rollupSlot(companyId, DECISIONS_ROLLUP_STARTED_KEY)));
      } catch {
        result.failed += 1;
        continue;
      }
      let clean = true;
      for (const day of decisionRollupDays(now, firstRun)) {
        const outcome = await rollupDay(ctx, pluginId, companyId, day);
        if (outcome === "created") result.created += 1;
        else if (outcome === "replayed") result.replayed += 1;
        else if (outcome === "conflict") result.conflicts += 1;
        else if (outcome === "failed") result.failed += 1;
        if (outcome === "conflict" || outcome === "failed") clean = false;
      }
      if (firstRun && clean) {
        try {
          await ctx.state.set(rollupSlot(companyId, DECISIONS_ROLLUP_STARTED_KEY), now.toISOString());
        } catch {
          result.failed += 1; // the backfill runs again next night; replays are created:false
        }
      }
    }
  } finally {
    running = false;
  }
  if (result.conflicts > 0 || result.failed > 0) {
    throw new Error(`Decisions rollup: ${result.conflicts} conflict(s), ${result.failed} failure(s); ${result.created} created, ${result.replayed} replayed`);
  }
  return result;
}

/** Registers `DECISIONS_ROLLUP_JOB` for the plugin (declare it in the manifest `jobs`). Tracked for job health. */
export function registerDecisionsRollupJob(ctx: PluginContext, pluginId: string): void {
  ctx.jobs.register(DECISIONS_ROLLUP_JOB.jobKey, async () => {
    await trackJob(ctx, DECISIONS_ROLLUP_JOB.jobKey, () => emitDecisionSpendRollup(ctx, pluginId));
  });
}
