/**
 * Credits and monthly caps.
 *
 * A generation reserves its estimate before it runs and is settled when it finishes. Refunds and price differences
 * are separate rows, so a month's use is simply the sum of its rows and every row is idempotent.
 *
 * Caps are data, not code: a company owner sets them on the Studio page, and each check reads them fresh, so a change
 * applies to the next generation with no deploy. The cap for a piece of work is the client's own cap if it has one,
 * then the company's, then the company's default. A client's cap is measured against that client's use. The company
 * and default caps are measured against everything the company used this month, clients included. No cap anywhere
 * means generation is off: there is deliberately no built-in amount. A cap of 0 turns generation off too.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { formatClientParam, textArrayParam, type ClientScope } from "@partnersinbiz/pib-plugin-kit";
import { credits, iso, num, table } from "./db.js";
import { StudioError } from "./errors.js";
import { buildMembers, chunk, MAX_PERIODS, periodCells, periodChoices, previousPeriod, runIdsToLookUp, type LedgerGroup, type MemberUsagePayload } from "./member-usage.js";

export const DEFAULT_SCOPE = "default";
export const COMPANY_SCOPE = "company";
/**
 * The most one agent run may spend, kept in credit_limits under this key (the column is named monthly_credits, but
 * for this row the amount is per run). Above it the agent's generate call is refused, with a message that sends it to
 * the Creative Producer, not to a person. One agent can have its own limit under `agent:<agentId>` (same table, no
 * migration); it replaces this one for that agent. People on the Studio page are not limited by either: they confirm an
 * estimate before anything runs.
 */
export const AGENT_RUN_SCOPE = "agent_run";
/** Used when no per-run limit is set: enough for a few images, below one video (about 4.5 credits). */
export const DEFAULT_RUN_LIMIT = 2;

const AGENT_LIMIT_PREFIX = "agent:";
const AGENT_LIMIT_KEY = /^agent:[A-Za-z0-9_-]+$/;

/** The credit_limits key for one agent's per-run limit. */
export function agentLimitKey(agentId: string): string {
  return `${AGENT_LIMIT_PREFIX}${agentId}`;
}

export function isAgentLimitKey(value: string): boolean {
  return AGENT_LIMIT_KEY.test(value);
}

export function currentPeriod(now = new Date()): string {
  return now.toISOString().slice(0, 7);
}

export function clientScopeKey(scope: ClientRefLike): string {
  return formatClientParam(scope);
}

type ClientRefLike = NonNullable<ClientScope>;

export function isCapScope(value: string): boolean {
  return value === DEFAULT_SCOPE || value === COMPANY_SCOPE || value === AGENT_RUN_SCOPE || isAgentLimitKey(value) || /^(company|contact):[A-Za-z0-9_-]+$/.test(value);
}

export interface CapRow {
  scopeKey: string;
  monthlyCredits: number;
  updatedBy: string;
  updatedAt: string | null;
}

export async function listCaps(ctx: PluginContext, companyId: string): Promise<CapRow[]> {
  const rows = await ctx.db.query<{ scope_key: string; monthly_credits: unknown; updated_by: string; updated_at: unknown }>(
    `SELECT scope_key, monthly_credits, updated_by, updated_at FROM ${table(ctx, "credit_limits")} WHERE company_id = $1 ORDER BY scope_key`,
    [companyId],
  );
  return rows.map((r) => ({ scopeKey: r.scope_key, monthlyCredits: num(r.monthly_credits), updatedBy: r.updated_by, updatedAt: iso(r.updated_at) }));
}

export interface EffectiveCap {
  /** Null when no cap is set anywhere: generation is off. */
  monthlyCredits: number | null;
  source: "client" | "company" | "default" | "none";
  /** What the cap is measured against. */
  measuredOn: "client" | "company";
}

export function effectiveCap(caps: Array<Pick<CapRow, "scopeKey" | "monthlyCredits">>, scope: ClientScope): EffectiveCap {
  const of = (key: string) => caps.find((c) => c.scopeKey === key)?.monthlyCredits;
  const client = scope ? of(clientScopeKey(scope)) : undefined;
  if (client !== undefined) return { monthlyCredits: client, source: "client", measuredOn: "client" };
  const company = of(COMPANY_SCOPE);
  if (company !== undefined) return { monthlyCredits: company, source: "company", measuredOn: "company" };
  const fallback = of(DEFAULT_SCOPE);
  if (fallback !== undefined) return { monthlyCredits: fallback, source: "default", measuredOn: "company" };
  return { monthlyCredits: null, source: "none", measuredOn: "company" };
}

/** Credits used in a period: the company's, or (with `scope`) one client's. */
export async function usage(ctx: PluginContext, companyId: string, period: string, scope?: NonNullable<ClientScope>): Promise<number> {
  const params: unknown[] = [companyId, period];
  let where = "";
  if (scope) {
    params.push(scope.kind, scope.id);
    where = " AND client_kind = $3 AND client_ref = $4";
  }
  const rows = await ctx.db.query<{ used: unknown }>(
    `SELECT COALESCE(SUM(credits), 0) AS used FROM ${table(ctx, "credit_ledger")} WHERE company_id = $1 AND period = $2${where}`,
    params,
  );
  return credits(num(rows[0]?.used));
}

/** Credits used in a period by every client, in one query, keyed `kind:id`. */
export async function usageByClient(ctx: PluginContext, companyId: string, period: string): Promise<Map<string, number>> {
  const rows = await ctx.db.query<{ client_kind: string; client_ref: string; used: unknown }>(
    `SELECT client_kind, client_ref, COALESCE(SUM(credits), 0) AS used FROM ${table(ctx, "credit_ledger")} WHERE company_id = $1 AND period = $2 AND client_ref IS NOT NULL GROUP BY client_kind, client_ref`,
    [companyId, period],
  );
  return new Map(rows.map((r) => [`${r.client_kind}:${r.client_ref}`, credits(num(r.used))]));
}

/**
 * One period's ledger rows grouped by provider and person. Filtered exactly like `usage()` (company + period). The run is
 * only kept in the group when the row names no person, so the result is bounded by members x providers plus the runs
 * that need a lookup.
 */
async function ledgerGroups(ctx: PluginContext, companyId: string, period: string): Promise<LedgerGroup[]> {
  const rows = await ctx.db.query<{ provider: string; member: string | null; run_id: string | null; credits: unknown }>(
    `SELECT g.provider AS provider,
            COALESCE(NULLIF(g.user_id, ''), NULLIF(g.acting_user_id, '')) AS member,
            CASE WHEN COALESCE(NULLIF(g.user_id, ''), NULLIF(g.acting_user_id, '')) IS NULL THEN NULLIF(g.run_id, '') END AS run_id,
            SUM(l.credits)::text AS credits
       FROM ${table(ctx, "credit_ledger")} l
       JOIN ${table(ctx, "generations")} g ON g.id = l.generation_id
      WHERE l.company_id = $1 AND l.period = $2
      GROUP BY 1, 2, 3`,
    [companyId, period],
  );
  return rows.map((r) => ({ provider: r.provider, userId: r.member, runId: r.run_id, credits: String(r.credits ?? "0") }));
}

/** Who is responsible for each run, from core's `heartbeat_runs` (same company only, uuid ids only, in batches). */
async function runOwners(ctx: PluginContext, companyId: string, runIds: string[]): Promise<Map<string, string | null>> {
  const owners = new Map<string, string | null>();
  for (const batch of chunk(runIds)) {
    const rows = await ctx.db.query<{ id: string; responsible_user_id: string | null }>(
      `SELECT id::text AS id, responsible_user_id FROM public.heartbeat_runs WHERE company_id = $1 AND id = ANY(${textArrayParam(2)}::uuid[])`,
      [companyId, JSON.stringify(batch)],
    );
    for (const r of rows) owners.set(r.id, r.responsible_user_id);
  }
  return owners;
}

/** Net credits per member and provider for a period and the one before it (PAR-16280). Owner-only: the caller checks. */
export async function usageByMember(ctx: PluginContext, companyId: string, period: string, now = new Date()): Promise<MemberUsagePayload> {
  const previous = previousPeriod(period);
  const [groups, previousGroups, totalCredits, previousTotalCredits, known] = await Promise.all([
    ledgerGroups(ctx, companyId, period),
    ledgerGroups(ctx, companyId, previous),
    usage(ctx, companyId, period),
    usage(ctx, companyId, previous),
    ctx.db.query<{ period: string }>(`SELECT DISTINCT period FROM ${table(ctx, "credit_ledger")} WHERE company_id = $1 ORDER BY period DESC LIMIT ${MAX_PERIODS}`, [companyId]),
  ]);
  const owners = await runOwners(ctx, companyId, [...new Set([...runIdsToLookUp(groups), ...runIdsToLookUp(previousGroups)])]);
  return {
    period,
    previousPeriod: previous,
    periods: periodChoices(known.map((r) => r.period), currentPeriod(now), period),
    totalCredits,
    previousTotalCredits,
    members: buildMembers(periodCells(groups, owners, totalCredits), periodCells(previousGroups, owners, previousTotalCredits)),
  };
}

export interface CapCheck {
  cap: EffectiveCap;
  used: number;
  /** Null when no cap is set. */
  remaining: number | null;
}

export async function capCheck(ctx: PluginContext, companyId: string, scope: ClientScope, period = currentPeriod()): Promise<CapCheck> {
  const cap = effectiveCap(await listCaps(ctx, companyId), scope);
  const used = await usage(ctx, companyId, period, cap.measuredOn === "client" && scope ? scope : undefined);
  return { cap, used, remaining: cap.monthlyCredits === null ? null : credits(Math.max(0, cap.monthlyCredits - used)) };
}

/** Refuses when `needed` credits don't fit under the cap. */
export function assertFits(check: CapCheck, needed: number): void {
  const { cap, used } = check;
  if (cap.monthlyCredits === null) {
    throw new StudioError("No monthly credit cap is set, so generation is off. A company owner sets one on the Studio page.", "cap_not_set");
  }
  if (cap.monthlyCredits === 0) {
    throw new StudioError("Generation is off: the monthly credit cap is 0. A company owner can change it on the Studio page.", "cap_reached");
  }
  if (credits(used + needed) > cap.monthlyCredits) {
    const whose = cap.source === "client" ? "this client's" : "this company's";
    throw new StudioError(
      `This needs ${needed} credits, and ${whose} monthly cap of ${cap.monthlyCredits} has ${credits(Math.max(0, cap.monthlyCredits - used))} left. Nothing was started. A company owner can raise the cap on the Studio page.`,
      "cap_reached",
    );
  }
}

/** The per-run limit for one agent: its own, else the company's, else the default. Other agents' limits never apply. */
export function runLimitOf(caps: Array<Pick<CapRow, "scopeKey" | "monthlyCredits">>, agentId?: string | null): number {
  const of = (key: string) => caps.find((c) => c.scopeKey === key)?.monthlyCredits;
  return (agentId && isAgentLimitKey(agentLimitKey(agentId)) ? of(agentLimitKey(agentId)) : undefined) ?? of(AGENT_RUN_SCOPE) ?? DEFAULT_RUN_LIMIT;
}

/** Credits one agent run has used: its reservations less refunds, plus price differences. */
export async function runUsage(ctx: PluginContext, companyId: string, runId: string): Promise<number> {
  const rows = await ctx.db.query<{ used: unknown }>(
    `SELECT COALESCE(SUM(l.credits), 0) AS used FROM ${table(ctx, "credit_ledger")} l JOIN ${table(ctx, "generations")} g ON g.id = l.generation_id WHERE g.company_id = $1 AND g.run_id = $2`,
    [companyId, runId],
  );
  return credits(num(rows[0]?.used));
}

/** Refuses an agent run's generation when it would take the run over the per-run limit. Call inside the company lock. */
export async function assertRunFits(ctx: PluginContext, companyId: string, runId: string, needed: number, agentId?: string | null): Promise<void> {
  const limit = runLimitOf(await listCaps(ctx, companyId), agentId);
  const used = await runUsage(ctx, companyId, runId);
  if (credits(used + needed) > limit) {
    throw new StudioError(
      `This needs ${needed} credits, and this agent run has used ${used} of its ${limit}-credit limit per run. Nothing was started. For a video, or anything bigger than this limit, hand it to the Creative Producer through request-creative or an issue. If the monthly cap is the problem, tell PiB.`,
      "run_limit",
    );
  }
}

/** Serialises each company's check-then-reserve inside this worker, so two runs can't both take the last credits. */
const locks = new Map<string, Promise<unknown>>();

export async function withCompanyLock<T>(companyId: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(companyId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(work);
  const tail = run.catch(() => undefined);
  locks.set(companyId, tail);
  try {
    return await run;
  } finally {
    if (locks.get(companyId) === tail) locks.delete(companyId);
  }
}

export interface LedgerTarget {
  generationId: string;
  companyId: string;
  clientKind: string | null;
  clientRef: string | null;
  period: string;
}

async function entry(ctx: PluginContext, target: LedgerTarget, kind: "reserve" | "refund" | "adjust", amount: number): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "credit_ledger")} (generation_id, kind, company_id, client_kind, client_ref, period, credits) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (generation_id, kind) DO NOTHING`,
    [target.generationId, kind, target.companyId, target.clientKind, target.clientRef, target.period, amount],
  );
}

export const reserve = (ctx: PluginContext, target: LedgerTarget, amount: number) => entry(ctx, target, "reserve", amount);
export const refund = (ctx: PluginContext, target: LedgerTarget, amount: number) => entry(ctx, target, "refund", -amount);
/** The provider's real price differs from the estimate. */
export const adjust = (ctx: PluginContext, target: LedgerTarget, difference: number) => entry(ctx, target, "adjust", difference);

/**
 * Set or clear one cap. Null clears it, and the next level then applies. Callers check that the person is an owner
 * first. The log row is written first, so a change can't happen without one.
 */
export async function setCap(ctx: PluginContext, companyId: string, scopeKey: string, monthlyCredits: number | null, changedBy: string): Promise<void> {
  if (!isCapScope(scopeKey)) throw new StudioError("That is not a cap Studio knows about.", "bad_scope");
  if (monthlyCredits !== null && (!Number.isFinite(monthlyCredits) || monthlyCredits < 0)) throw new StudioError("A cap is a number of credits, 0 or more.", "bad_cap");
  const value = monthlyCredits === null ? null : credits(monthlyCredits);
  const current = (await listCaps(ctx, companyId)).find((c) => c.scopeKey === scopeKey)?.monthlyCredits ?? null;
  if (current === value) return;
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "credit_limit_changes")} (id, company_id, scope_key, old_credits, new_credits, changed_by) VALUES ($1, $2, $3, $4, $5, $6)`,
    [randomUUID(), companyId, scopeKey, current, value, changedBy],
  );
  if (value === null) {
    await ctx.db.execute(`DELETE FROM ${table(ctx, "credit_limits")} WHERE company_id = $1 AND scope_key = $2`, [companyId, scopeKey]);
    return;
  }
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "credit_limits")} (company_id, scope_key, monthly_credits, updated_by, updated_at) VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (company_id, scope_key) DO UPDATE SET monthly_credits = EXCLUDED.monthly_credits, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [companyId, scopeKey, value, changedBy],
  );
}

export interface CapChange {
  scopeKey: string;
  oldCredits: number | null;
  newCredits: number | null;
  changedBy: string;
  createdAt: string | null;
}

export async function capHistory(ctx: PluginContext, companyId: string, limit = 50): Promise<CapChange[]> {
  const rows = await ctx.db.query<{ scope_key: string; old_credits: unknown; new_credits: unknown; changed_by: string; created_at: unknown }>(
    `SELECT scope_key, old_credits, new_credits, changed_by, created_at FROM ${table(ctx, "credit_limit_changes")} WHERE company_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [companyId, limit],
  );
  return rows.map((r) => ({
    scopeKey: r.scope_key,
    oldCredits: r.old_credits == null ? null : num(r.old_credits),
    newCredits: r.new_credits == null ? null : num(r.new_credits),
    changedBy: r.changed_by,
    createdAt: iso(r.created_at),
  }));
}
