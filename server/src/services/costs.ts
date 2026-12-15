import { receiptFingerprint } from "./receipt-fingerprint.js";
import { addCents, agentAvatarUrl, resolveAgentAppearance, createCostEventSchema, createServiceCostEventSchema, normalizeCents, isUuidLike, type MoneyInput, type CostByUserReport, type CostByUserProjectReport, type CostByUserProjectRow, type CostByUserProjectPriorRow } from "@paperclipai/shared";
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, ne, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import { activityLog, agents, authUsers, companies, companyMemberships, costEvents, financeEvents, heartbeatRuns, issues, projects, goals, aiSubscriptions } from "@paperclipai/db";
import { notFound, unprocessable, conflict } from "../errors.js";
import type { BudgetServiceHooks } from "./budgets.js";
import { logActivity, type LogActivityInput, type ActivityPublication } from "./activity-log.js";
import { withAccountingReadSnapshot, withOperationAccountingTransaction } from "./accounting-transaction.js";
import { queueBudgetEvaluation } from "./budget-evaluation-work.js";
import { visibleIssueCondition } from "./issue-visibility.js";
import { normalizedNumericCents } from "./budget-exposure.js";
import { assembleCostByUserReport, type ByUserLlmRow, type ByUserNotionalRow } from "./cost-by-user-report.js";

import { resolveCostDateRange, type CostDateRange } from "./cost-date-range.js";
export type { CostDateRange } from "./cost-date-range.js";

const METERED_BILLING_TYPE = "metered_api";
const SUBSCRIPTION_BILLING_TYPES = ["subscription_included", "subscription_overage"] as const;

// Pre-receipt Codex events stored cache reads inside input; Pi/OpenCode used
// provider-qualified model IDs and already excluded cache reads. Normalize each
// historical row before aggregation so mixed old/new groups share the current
// exclusive-input contract. Preserve the original ledger and monetary amounts.
export const ordinaryInputTokens = sql<number>`case
  when ${costEvents.receiptHash} is null and ${costEvents.provider} = 'openai'
    and ${costEvents.model} not like 'openai/_%'
    then greatest(0, ${costEvents.inputTokens} - ${costEvents.cachedInputTokens})
  else ${costEvents.inputTokens} end`;

function sumAsNumber(column: typeof costEvents.costCents | typeof costEvents.inputTokens | typeof costEvents.cachedInputTokens | typeof costEvents.outputTokens | ReturnType<typeof sql>) {
  return sql<number>`coalesce(sum(${column}), 0)::double precision`;
}

function currentUtcMonthWindow(now = new Date()) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return {
    start: new Date(Date.UTC(year, month, 1, 0, 0, 0, 0)),
    end: new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0)),
  };
}

export async function getMonthlySpendTotal(
  db: Db,
  scope: { companyId: string; agentId?: string | null },
) {
  const { start, end } = currentUtcMonthWindow();
  const conditions = [
    eq(costEvents.companyId, scope.companyId),
    gte(costEvents.occurredAt, start),
    lt(costEvents.occurredAt, end),
  ];
  if (scope.agentId) {
    conditions.push(eq(costEvents.agentId, scope.agentId));
  }
  const [row] = await db
    .select({
      total: sumAsNumber(costEvents.costCents),
    })
    .from(costEvents)
    .where(and(...conditions));
  return Number(row?.total ?? 0);
}

export async function createCostEventInTransaction(db: Db, companyId: string, data: Omit<typeof costEvents.$inferInsert, "companyId" | "receiptHash" | "costCents"> & { costCents: MoneyInput }, publications: ActivityPublication[] = [], actor?: Pick<LogActivityInput, "actorType" | "actorId" | "agentId">,
  options: { deferBudgetEvaluation?: boolean } = {}) {
  const parsed = ((data.usageKind === "decision" || data.usageKind === "fast_response" || data.usageKind === "prompt_injection") ? createServiceCostEventSchema : createCostEventSchema).safeParse({ ...data, occurredAt: data.occurredAt.toISOString() });
  if (!parsed.success) throw unprocessable("Invalid cost receipt", parsed.error.flatten());
  const values = {
    ...parsed.data,
    issueId: parsed.data.issueId ?? null,
    projectId: parsed.data.projectId ?? null,
    goalId: parsed.data.goalId ?? null,
    heartbeatRunId: parsed.data.heartbeatRunId ?? null,
    billingCode: parsed.data.billingCode ?? null,
    idempotencyKey: parsed.data.idempotencyKey ?? null,
    costCents: normalizeCents(parsed.data.costCents),
    occurredAt: new Date(parsed.data.occurredAt),
  };
  const receiptHash = receiptFingerprint(values);
  // Older receipts hashed the numeric API value. Retain replay compatibility
  // only when the decimal value survives that representation exactly.
  let legacyHash: string | null = null;
  try {
    if (normalizeCents(Number(values.costCents)) === values.costCents) legacyHash = receiptFingerprint({ ...values, costCents: Number(values.costCents) });
  } catch { /* The legacy number may round beyond the decimal storage limit. */ }
  if (values.idempotencyKey) {
    const [existing] = await db.select().from(costEvents).where(and(
      eq(costEvents.companyId, companyId), eq(costEvents.idempotencyKey, values.idempotencyKey),
    ));
    if (existing) {
      if (existing.receiptHash !== receiptHash && existing.receiptHash !== legacyHash) throw conflict("Idempotency key already used for a different cost receipt");
      const [exact] = await db.select({ costCents: sql<string>`${costEvents.costCents}::text` }).from(costEvents).where(eq(costEvents.id, existing.id));
      return { ...existing, costCentsExact: normalizeCents(exact.costCents) };
    }
  }
  const links = [
    [agents, values.agentId, "Agent"], [issues, values.issueId, "Issue"],
    [projects, values.projectId, "Project"], [goals, values.goalId, "Goal"],
    [heartbeatRuns, values.heartbeatRunId, "Heartbeat run"],
  ] as const;
  for (const [table, id, label] of links) {
    if (!id) continue;
    const [row] = await db.select({ companyId: table.companyId }).from(table).where(eq(table.id, id));
    if (!row) throw notFound(`${label} not found`);
    if (row.companyId !== companyId) throw unprocessable(`${label} does not belong to company`);
  }
  let subscriptionId: string | null = null;
  if (values.heartbeatRunId) {
    const [run] = await db.select({ agentId: heartbeatRuns.agentId, context: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).where(eq(heartbeatRuns.id, values.heartbeatRunId));
    if (run.agentId !== values.agentId) throw unprocessable("Heartbeat run does not belong to agent");
    const attribution = run.context?.aiConnection as { subscriptionId?: unknown; provider?: unknown } | undefined;
    if (SUBSCRIPTION_BILLING_TYPES.includes(values.billingType as typeof SUBSCRIPTION_BILLING_TYPES[number]) && attribution?.provider === values.provider && typeof attribution.subscriptionId === "string" && isUuidLike(attribution.subscriptionId)) {
      const [account] = await db.select({ id: aiSubscriptions.id }).from(aiSubscriptions).where(and(eq(aiSubscriptions.id, attribution.subscriptionId), eq(aiSubscriptions.companyId, companyId), eq(aiSubscriptions.provider, values.provider)));
      subscriptionId = account?.id ?? null;
    }
  }
  // Server-derived attribution stays outside the immutable receipt fingerprint;
  // replaying a receipt must not depend on later account metadata changes.
  const [inserted] = await db.insert(costEvents).values({ ...values, subscriptionId, costCents: sql`${values.costCents}::numeric`, reportedCostCents: values.costCents, id: data.id, companyId, receiptHash })
    .onConflictDoNothing().returning();
  if (!inserted) {
    const [winner] = values.idempotencyKey ? await db.select().from(costEvents).where(and(
      eq(costEvents.companyId, companyId), eq(costEvents.idempotencyKey, values.idempotencyKey))) : [];
    if (!winner) throw Object.assign(new Error("Concurrent cost receipt requires a fresh snapshot"), { code: "40001" });
    if (winner.receiptHash !== receiptHash && winner.receiptHash !== legacyHash)
      throw conflict("Idempotency key already used for a different cost receipt");
    const [exact] = await db.select({ costCents: sql<string>`${costEvents.costCents}::text` }).from(costEvents).where(eq(costEvents.id, winner.id));
    return { ...winner, costCentsExact: normalizeCents(exact.costCents) };
  }
  const event = inserted;
  if (!options.deferBudgetEvaluation) await queueBudgetEvaluation(db, { companyId, agentId: event.agentId, projectId: event.projectId });
  await logActivity(db, {
    companyId, actorType: actor?.actorType ?? "system", actorId: actor?.actorId ?? "cost_accounting", agentId: actor?.agentId ?? event.agentId,
    ...((event.usageKind === "decision" || event.usageKind === "fast_response" || event.usageKind === "prompt_injection") ? { responsibleUserIdOverride: event.responsibleUserId } : {}),
    runId: event.heartbeatRunId, action: "cost.reported", entityType: "cost_event", entityId: event.id,
    details: { costCents: event.costCents, costCentsExact: values.costCents, model: event.model, costStatus: event.costStatus },
  }, publications);
  return { ...event, costCentsExact: values.costCents };
}

// --- costs.byUser (PAR-16289) -------------------------------------------------

interface ByUserWindow { from?: Date; to?: Date; toExclusive?: boolean }

function windowConditions(column: typeof costEvents.occurredAt | typeof financeEvents.occurredAt, window: ByUserWindow) {
  const conditions: SQL[] = [];
  if (window.from) conditions.push(gte(column, window.from));
  if (window.to) conditions.push(window.toExclusive ? lt(column, window.to) : lte(column, window.to));
  return conditions;
}

/** Never resolve a person through a foreign-company run. */
const costEventRunJoin = and(
  eq(heartbeatRuns.id, costEvents.heartbeatRunId),
  eq(heartbeatRuns.companyId, costEvents.companyId),
  eq(heartbeatRuns.agentId, costEvents.agentId),
);
const financeEventRunJoin = and(
  eq(heartbeatRuns.id, financeEvents.heartbeatRunId),
  eq(heartbeatRuns.companyId, financeEvents.companyId),
);
const costEventPerson = sql`case when ${costEvents.usageKind} in ('decision', 'fast_response', 'prompt_injection') then ${costEvents.responsibleUserId} else ${heartbeatRuns.responsibleUserId} end`;
/** D2.1: the stored person wins; a plugin event without one falls to its run's person. */
const financeEventPerson = sql`coalesce(${financeEvents.responsibleUserId}, ${heartbeatRuns.responsibleUserId})`;

/** Former members keep their historical spend. Non-members, the synthetic
 * Board principal and missing people fold into Unattributed (null), so the
 * report still reconciles with the company totals. */
function memberJoin(companyId: string, person: SQL | typeof heartbeatRuns.responsibleUserId) {
  return and(
    eq(companyMemberships.companyId, companyId),
    eq(companyMemberships.principalType, "user"),
    ne(companyMemberships.principalId, "local-board"),
    eq(companyMemberships.principalId, person),
  );
}

/** D1 per-run list price in cents: the first readable of the three price
 * fields; null for a malformed value or a session-cumulative counter.
 * PAR-20142: the five fields are read once with `jsonb_to_record` (same text
 * as `->>`). Each `->>` decompresses the whole `usage_json`, and the price
 * expression names each field several times: ~40 decompressions per run took
 * ~2 s for 25k runs on live data. */
const runUsage = sql.raw(`run_usage`);
const runListPriceCents = sql`(select case when coalesce(${runUsage}."usageSource", 'per_run') <> 'session_cumulative'
  and coalesce(${runUsage}."usageBasis", 'per_run') <> 'session_cumulative' then
  coalesce(${normalizedNumericCents(sql`${runUsage}."cacheAdjustedCostUsd"`, true)},
  ${normalizedNumericCents(sql`${runUsage}."costUsdExact"`, true)},
  ${normalizedNumericCents(sql`${runUsage}."costUsd"`, true)}) else null end
  from jsonb_to_record(case when jsonb_typeof(${heartbeatRuns.usageJson}) = 'object' then ${heartbeatRuns.usageJson} end)
    as ${runUsage}("usageSource" text, "usageBasis" text, "cacheAdjustedCostUsd" text, "costUsdExact" text, "costUsd" text))`;

/** Same net as `finance.summary`: USD only, provider cost reports excluded. */
const signedFinanceAmount = sql`case when ${financeEvents.direction} = 'debit' then ${financeEvents.amountCents}
  when ${financeEvents.direction} = 'credit' then -${financeEvents.amountCents} else 0 end`;
function externalConditions(companyId: string, window: ByUserWindow) {
  return and(
    eq(financeEvents.companyId, companyId),
    eq(financeEvents.currency, "USD"),
    sql`${financeEvents.metadataJson}->>'source' is distinct from 'provider_cost_report'`,
    ...windowConditions(financeEvents.occurredAt, window),
  );
}

/** byUser's current window (inclusive `to`) and its prior: the equal-length
 * window just before `from`, with an exclusive end; null when unbounded. */
function byUserWindows(range?: CostDateRange): { window: ByUserWindow; prior: ByUserWindow | null } {
  const bounds = resolveCostDateRange(range);
  const window: ByUserWindow = { from: bounds.from, to: bounds.to };
  // A bounded range compares with the equal-length window just before it.
  // The prior window ends before `from`, so no event counts in both.
  const prior: ByUserWindow | null = bounds.from && bounds.to && !bounds.allTime
    ? { from: new Date(2 * bounds.from.getTime() - bounds.to.getTime()), to: bounds.from, toExclusive: true }
    : null;
  return { window, prior };
}

/** The body of `costs.byUser`, run inside the caller's read snapshot so
 * `costs.byUserProject` can share it (PAR-20114 Q15). No behaviour change.
 * `perPerson`: the LLM and notional rows already read in this snapshot (the
 * per-person sums of the byUserProject cells), so they are not read twice. */
async function byUserInSnapshot(
  tx: Db, companyId: string, range?: CostDateRange,
  perPerson?: { llm: ByUserLlmRow[]; notional: ByUserNotionalRow[] },
): Promise<CostByUserReport> {
  // Keep membership, identity and every bucket in one non-blocking read snapshot.
  const members = await tx.select({
    userId: companyMemberships.principalId,
    status: companyMemberships.status,
    userName: authUsers.name,
    userImage: authUsers.image,
  }).from(companyMemberships)
    .leftJoin(authUsers, eq(authUsers.id, companyMemberships.principalId))
    .where(and(
      eq(companyMemberships.companyId, companyId),
      eq(companyMemberships.principalType, "user"),
      ne(companyMemberships.principalId, "local-board"),
    ));

  const { window, prior } = byUserWindows(range);

  const llm = perPerson ? perPerson.llm : await tx.select({
    userId: companyMemberships.principalId,
    eventCount: sql<number>`count(*)::int`,
    estimatedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'estimated')::int`,
    unpricedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'unpriced' and ${costEvents.billingType} <> 'subscription_included')::int`,
    costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
    inputTokens: sumAsNumber(ordinaryInputTokens),
    cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
    outputTokens: sumAsNumber(costEvents.outputTokens),
    runCount: sql<number>`count(distinct ${heartbeatRuns.id})::int`,
  }).from(costEvents)
    .leftJoin(heartbeatRuns, costEventRunJoin)
    .leftJoin(companyMemberships, memberJoin(companyId, costEventPerson))
    .where(and(eq(costEvents.companyId, companyId), ...windowConditions(costEvents.occurredAt, window)))
    .groupBy(companyMemberships.principalId);

  // D1: each run with a flat-plan event in the window counts once, at its
  // own per-run list price. Session-cumulative counters are never summed.
  // The price is computed inside the DISTINCT subquery (never inlined), so it is
  // read once per row there rather than once per aggregate below (PAR-20142).
  const subscriptionRuns = tx.selectDistinct({
    runId: sql<string>`${heartbeatRuns.id}`.as("run_id"),
    responsibleUserId: sql<string | null>`${heartbeatRuns.responsibleUserId}`.as("run_responsible_user_id"),
    listPriceCents: sql<string | null>`${runListPriceCents}`.as("list_price_cents"),
  }).from(costEvents)
    .innerJoin(heartbeatRuns, costEventRunJoin)
    .where(and(
      eq(costEvents.companyId, companyId),
      inArray(costEvents.billingType, [...SUBSCRIPTION_BILLING_TYPES]),
      ...windowConditions(costEvents.occurredAt, window),
    ))
    .as("subscription_runs");
  const notional = perPerson ? perPerson.notional : await tx.select({
    userId: companyMemberships.principalId,
    notionalCentsExact: sql<string>`coalesce(sum(${subscriptionRuns.listPriceCents}), 0)::text`,
    unpricedRunCount: sql<number>`count(*) filter (where ${subscriptionRuns.listPriceCents} is null)::int`,
  }).from(subscriptionRuns)
    .leftJoin(companyMemberships, memberJoin(companyId, sql`${subscriptionRuns.responsibleUserId}`))
    .groupBy(companyMemberships.principalId);

  const external = await tx.select({
    userId: companyMemberships.principalId,
    biller: financeEvents.biller,
    netCentsExact: sql<string>`coalesce(sum(${signedFinanceAmount}), 0)::text`,
    estimatedNetCentsExact: sql<string>`coalesce(sum(${signedFinanceAmount}) filter (where ${financeEvents.estimated}), 0)::text`,
    estimated: sql<boolean>`coalesce(bool_or(${financeEvents.estimated}), false)`,
  }).from(financeEvents)
    .leftJoin(heartbeatRuns, financeEventRunJoin)
    .leftJoin(companyMemberships, memberJoin(companyId, financeEventPerson))
    .where(externalConditions(companyId, window))
    .groupBy(companyMemberships.principalId, financeEvents.biller);

  const priorRows = prior ? {
    llm: await tx.select({ userId: companyMemberships.principalId, centsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text` })
      .from(costEvents)
      .leftJoin(heartbeatRuns, costEventRunJoin)
      .leftJoin(companyMemberships, memberJoin(companyId, costEventPerson))
      .where(and(eq(costEvents.companyId, companyId), ...windowConditions(costEvents.occurredAt, prior)))
      .groupBy(companyMemberships.principalId),
    external: await tx.select({ userId: companyMemberships.principalId, centsExact: sql<string>`coalesce(sum(${signedFinanceAmount}), 0)::text` })
      .from(financeEvents)
      .leftJoin(heartbeatRuns, financeEventRunJoin)
      .leftJoin(companyMemberships, memberJoin(companyId, financeEventPerson))
      .where(externalConditions(companyId, prior))
      .groupBy(companyMemberships.principalId),
  } : null;

  return assembleCostByUserReport({ members, llm, notional, external, prior: priorRows });
}

// --- costs.byUserProject (PAR-20142, plan PAR-20114 Q12) ------------------------

interface ProjectCellSqlRow extends Record<string, unknown> {
  user_id: string | null; project_id: string | null; project_name: string | null;
  event_count: number | null; estimated_event_count: number | null; unpriced_event_count: number | null;
  cost_cents_exact: string | null; input_tokens: number | null; cached_input_tokens: number | null; output_tokens: number | null;
  run_count: number | null; notional_cents_exact: string | null; notional_unpriced_run_count: number | null;
}

/** The (person, project) cells of one window, with byUser's person fold.
 * - LLM (events, cost, tokens): per event, at the event's own project when that
 *   project is in this company, else No project (N1).
 * - Runs and notional: at the run's home project, the project of its earliest
 *   event in the window whose project is in this company (ties on event id).
 *   A foreign or missing project id is never a home.
 * - runCount is byUser's distinct runs per person, spread over homes, so a
 *   project total is the sum of per-person counts, not distinct runs.
 * - LLM, runs and notional are keyed on (person, project) and merged by a full
 *   outer join, so a notional cell can exist where the person has no LLM cell.
 * Per person, the cells sum exactly to the byUser row (LLM, tokens, runs, notional). */
async function byUserProjectRowsInSnapshot(tx: Db, companyId: string, window: ByUserWindow): Promise<{
  rows: CostByUserProjectRow[];
  perPerson: { llm: ByUserLlmRow[]; notional: ByUserNotionalRow[] };
}> {
  const inWindow = and(eq(costEvents.companyId, companyId), ...windowConditions(costEvents.occurredAt, window));
  const ownProject = and(eq(projects.id, costEvents.projectId), eq(projects.companyId, companyId));
  // Full joins need hash- or merge-joinable keys, so null person / project become text keys.
  const userKey = sql`coalesce('u:' || ${companyMemberships.principalId}, 'none')`;
  const result = await tx.execute<ProjectCellSqlRow>(sql`
    with home as (
      select distinct on (${costEvents.heartbeatRunId}) ${costEvents.heartbeatRunId} as run_id, ${projects.id} as project_id
      from ${costEvents}
      inner join ${heartbeatRuns} on ${costEventRunJoin}
      inner join ${projects} on ${ownProject}
      where ${inWindow}
      order by ${costEvents.heartbeatRunId}, ${costEvents.occurredAt}, ${costEvents.id}
    ),
    llm as (
      select ${userKey} as uk, coalesce(${projects.id}::text, 'none') as pk,
        ${companyMemberships.principalId} as user_id, ${projects.id} as project_id,
        count(*)::int as event_count,
        count(*) filter (where ${costEvents.costStatus} = 'estimated')::int as estimated_event_count,
        count(*) filter (where ${costEvents.costStatus} = 'unpriced' and ${costEvents.billingType} <> 'subscription_included')::int as unpriced_event_count,
        coalesce(sum(${costEvents.costCents}), 0)::text as cost_cents_exact,
        ${sumAsNumber(ordinaryInputTokens)} as input_tokens,
        ${sumAsNumber(costEvents.cachedInputTokens)} as cached_input_tokens,
        ${sumAsNumber(costEvents.outputTokens)} as output_tokens
      from ${costEvents}
      left join ${heartbeatRuns} on ${costEventRunJoin}
      left join ${companyMemberships} on ${memberJoin(companyId, costEventPerson)}
      left join ${projects} on ${ownProject}
      where ${inWindow}
      group by ${companyMemberships.principalId}, ${projects.id}
    ),
    runs as (
      select ${userKey} as uk, coalesce(home.project_id::text, 'none') as pk,
        ${companyMemberships.principalId} as user_id, home.project_id as project_id,
        count(distinct ${heartbeatRuns.id})::int as run_count
      from ${costEvents}
      inner join ${heartbeatRuns} on ${costEventRunJoin}
      left join ${companyMemberships} on ${memberJoin(companyId, costEventPerson)}
      left join home on home.run_id = ${heartbeatRuns.id}
      where ${inWindow}
      group by ${companyMemberships.principalId}, home.project_id
    ),
    subscription_runs as (
      select distinct ${heartbeatRuns.id} as run_id, ${heartbeatRuns.responsibleUserId} as responsible_user_id,
        ${runListPriceCents} as list_price_cents
      from ${costEvents}
      inner join ${heartbeatRuns} on ${costEventRunJoin}
      where ${inWindow} and ${inArray(costEvents.billingType, [...SUBSCRIPTION_BILLING_TYPES])}
    ),
    notional as (
      select ${userKey} as uk, coalesce(home.project_id::text, 'none') as pk,
        ${companyMemberships.principalId} as user_id, home.project_id as project_id,
        coalesce(sum(subscription_runs.list_price_cents), 0)::text as notional_cents_exact,
        count(*) filter (where subscription_runs.list_price_cents is null)::int as notional_unpriced_run_count
      from subscription_runs
      left join ${companyMemberships} on ${memberJoin(companyId, sql`subscription_runs.responsible_user_id`)}
      left join home on home.run_id = subscription_runs.run_id
      group by ${companyMemberships.principalId}, home.project_id
    ),
    cells as (
      select coalesce(llm.user_id, runs.user_id, notional.user_id) as user_id,
        coalesce(llm.project_id, runs.project_id, notional.project_id) as project_id,
        llm.event_count, llm.estimated_event_count, llm.unpriced_event_count, llm.cost_cents_exact,
        llm.input_tokens, llm.cached_input_tokens, llm.output_tokens, runs.run_count,
        notional.notional_cents_exact, notional.notional_unpriced_run_count
      from llm
      full join runs using (uk, pk)
      full join notional using (uk, pk)
    )
    select cells.*, cell_project.name as project_name
    from cells
    left join ${projects} as cell_project on cell_project.id = cells.project_id
    order by cells.user_id nulls last, cells.project_id nulls last
  `);
  const raw = Array.from(result as Iterable<ProjectCellSqlRow>);
  const rows = raw.map((row): CostByUserProjectRow => {
    const costCentsExact = normalizeCents(row.cost_cents_exact ?? 0);
    const notionalCentsExact = normalizeCents(row.notional_cents_exact ?? 0);
    return {
      userId: row.user_id ?? null,
      projectId: row.project_id ?? null,
      projectName: row.project_name ?? null,
      eventCount: Number(row.event_count ?? 0),
      estimatedEventCount: Number(row.estimated_event_count ?? 0),
      unpricedEventCount: Number(row.unpriced_event_count ?? 0),
      costCents: Number(costCentsExact),
      costCentsExact,
      inputTokens: Number(row.input_tokens ?? 0),
      cachedInputTokens: Number(row.cached_input_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      runCount: Number(row.run_count ?? 0),
      notionalCents: Number(notionalCentsExact),
      notionalCentsExact,
      notionalUnpricedRunCount: Number(row.notional_unpriced_run_count ?? 0),
    };
  });
  // byUser's per-person rows are the sums of these cells: an LLM row for each
  // person with an event, a notional row for each person with a flat-plan run.
  const llm = new Map<string | null, ByUserLlmRow>();
  const notional = new Map<string | null, ByUserNotionalRow>();
  raw.forEach((source, index) => {
    const row = rows[index]!;
    if (source.event_count !== null || source.run_count !== null) {
      const found = llm.get(row.userId);
      llm.set(row.userId, found ? {
        ...found,
        eventCount: found.eventCount + row.eventCount,
        estimatedEventCount: found.estimatedEventCount + row.estimatedEventCount,
        unpricedEventCount: found.unpricedEventCount + row.unpricedEventCount,
        costCentsExact: addCents(found.costCentsExact, row.costCentsExact),
        inputTokens: found.inputTokens + row.inputTokens,
        cachedInputTokens: found.cachedInputTokens + row.cachedInputTokens,
        outputTokens: found.outputTokens + row.outputTokens,
        runCount: found.runCount + row.runCount,
      } : {
        userId: row.userId, eventCount: row.eventCount, estimatedEventCount: row.estimatedEventCount,
        unpricedEventCount: row.unpricedEventCount, costCentsExact: row.costCentsExact, inputTokens: row.inputTokens,
        cachedInputTokens: row.cachedInputTokens, outputTokens: row.outputTokens, runCount: row.runCount,
      });
    }
    if (source.notional_unpriced_run_count !== null) {
      const found = notional.get(row.userId);
      notional.set(row.userId, {
        userId: row.userId,
        notionalCentsExact: found ? addCents(found.notionalCentsExact, row.notionalCentsExact) : row.notionalCentsExact,
        unpricedRunCount: (found?.unpricedRunCount ?? 0) + row.notionalUnpricedRunCount,
      });
    }
  });
  return { rows, perPerson: { llm: [...llm.values()], notional: [...notional.values()] } };
}

/** Billed LLM per event project (N1) in byUser's prior window; no external (Q16). */
async function projectPriorInSnapshot(tx: Db, companyId: string, prior: ByUserWindow): Promise<CostByUserProjectPriorRow[]> {
  const rows = await tx.select({
    projectId: projects.id,
    projectName: projects.name,
    costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
  }).from(costEvents)
    .leftJoin(projects, and(eq(projects.id, costEvents.projectId), eq(projects.companyId, companyId)))
    .where(and(eq(costEvents.companyId, companyId), ...windowConditions(costEvents.occurredAt, prior)))
    .groupBy(projects.id, projects.name)
    .orderBy(sql`${projects.id} nulls last`);
  return rows.map(row => {
    const costCentsExact = normalizeCents(row.costCentsExact);
    return { projectId: row.projectId, projectName: row.projectName, costCents: Number(costCentsExact), costCentsExact };
  });
}

export function costService(db: Db, _budgetHooks: BudgetServiceHooks = {}) {
  return {
    createEvent: async (companyId: string, data: Omit<typeof costEvents.$inferInsert, "companyId" | "receiptHash" | "costCents"> & { costCents: MoneyInput }, actor?: Pick<LogActivityInput, "actorType" | "actorId" | "agentId">) => {
      if (data.idempotencyKey?.startsWith("heartbeat:")) throw unprocessable("The heartbeat idempotency namespace is reserved for run receipts");
      const event = await withOperationAccountingTransaction(db, companyId, (tx, publications) => createCostEventInTransaction(tx, companyId, data, publications, actor));
      return event;
    },

    summary: async (companyId: string, range?: CostDateRange) => withAccountingReadSnapshot(db, companyId, async (db) => {
      const company = await db
        .select()
        .from(companies)
        .where(eq(companies.id, companyId))
        .then((rows) => rows[0] ?? null);

      if (!company) throw notFound("Company not found");

      range = resolveCostDateRange(range);
      const conditions: ReturnType<typeof eq>[] = [eq(costEvents.companyId, companyId)];
      if (range?.from) conditions.push(gte(costEvents.occurredAt, range.from));
      if (range?.to) conditions.push(lte(costEvents.occurredAt, range.to));

      const [{ total, totalExact, eventCount, unpricedEventCount, estimatedEventCount, unknownBillingEventCount }] = await db
        .select({
          eventCount: sql<number>`count(*)::int`,
          estimatedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'estimated')::int`,
          unknownBillingEventCount: sql<number>`count(*) filter (where ${costEvents.billingType} = 'unknown')::int`,
          unpricedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'unpriced' and ${costEvents.billingType} <> 'subscription_included')::int`,
          total: sumAsNumber(costEvents.costCents),
          totalExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
        })
        .from(costEvents)
        .where(and(...conditions));

      const pendingConditions = [eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.costAccountingPending, true),
        inArray(heartbeatRuns.status, ["succeeded", "failed", "timed_out", "cancelled", "interrupted"])];
      if (range?.from) pendingConditions.push(sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.createdAt}) >= ${range.from.toISOString()}::timestamptz`);
      if (range?.to) pendingConditions.push(sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.createdAt}) <= ${range.to.toISOString()}::timestamptz`);
      const [pending] = await db.select({ count: sql<number>`count(*)::int` }).from(heartbeatRuns).where(and(...pendingConditions));
      const pendingRunCount = pending?.count ?? 0;
      const spendCents = Number(total);
      const utilization =
        company.budgetMonthlyCents > 0
          ? (spendCents / company.budgetMonthlyCents) * 100
          : 0;

      return {
        companyId,
        eventCount,
        unpricedEventCount,
        unknownBillingEventCount,
        estimatedEventCount,
        pendingRunCount,
        pricingComplete: unpricedEventCount === 0 && pendingRunCount === 0,
        spendCents,
        spendCentsExact: normalizeCents(totalExact),
        budgetCents: company.budgetMonthlyCents,
        utilizationPercent: Number(utilization.toFixed(2)),
      };
    }),

    issueTreeSummary: async (
      companyId: string,
      issueId: string,
      options: { excludeRoot?: boolean } = {},
    ) => {
      // Callers must resolve and authorize a visible root issue before invoking this.
      // The route does that so zero counts are not mistaken for a missing root.
      const childIssues = alias(issues, "child");

      // The seed of the recursive CTE: when excludeRoot is true, start from
      // the direct children so the root issue itself is not counted.
      const cteSeed = options.excludeRoot
        ? sql`
            SELECT ${issues.id}
            FROM ${issues}
            WHERE ${issues.companyId} = ${companyId}
              AND ${issues.parentId} = ${issueId}
              AND ${issues.hiddenAt} IS NULL
              AND ${issues.harnessKind} IS NULL
          `
        : sql`
            SELECT ${issues.id}
            FROM ${issues}
            WHERE ${issues.companyId} = ${companyId}
              AND ${issues.id} = ${issueId}
              AND ${issues.hiddenAt} IS NULL
              AND ${issues.harnessKind} IS NULL
          `;

      const cteSeedText = options.excludeRoot
        ? sql`
            SELECT (${issues.id})::text AS id
            FROM ${issues}
            WHERE ${issues.companyId} = ${companyId}
              AND ${issues.parentId} = ${issueId}
              AND ${issues.hiddenAt} IS NULL
              AND ${issues.harnessKind} IS NULL
          `
        : sql`
            SELECT (${issues.id})::text AS id
            FROM ${issues}
            WHERE ${issues.companyId} = ${companyId}
              AND ${issues.id} = ${issueId}
              AND ${issues.hiddenAt} IS NULL
              AND ${issues.harnessKind} IS NULL
          `;

      const issueTreeCondition = sql<boolean>`
        ${issues.id} IN (
          WITH RECURSIVE issue_tree(id) AS (
            ${cteSeed}
            UNION ALL
            SELECT ${childIssues.id}
            FROM ${issues} ${childIssues}
            JOIN issue_tree ON ${childIssues.parentId} = issue_tree.id
            WHERE ${childIssues.companyId} = ${companyId}
              AND ${childIssues.hiddenAt} IS NULL
              AND ${childIssues.harnessKind} IS NULL
          )
          SELECT id FROM issue_tree
        )
      `;

      const runSummarySql = sql`
        WITH RECURSIVE issue_tree(id) AS (
          ${cteSeedText}
          UNION ALL
          SELECT (${childIssues.id})::text
          FROM ${issues} ${childIssues}
          JOIN issue_tree ON (${childIssues.parentId})::text = issue_tree.id
          WHERE ${childIssues.companyId} = ${companyId}
            AND ${childIssues.hiddenAt} IS NULL
            AND ${childIssues.harnessKind} IS NULL
        )
        SELECT
          count(distinct ${heartbeatRuns.id})::int AS "runCount",
          coalesce(sum(extract(epoch from (coalesce(${heartbeatRuns.finishedAt}, now()) - ${heartbeatRuns.startedAt})) * 1000), 0)::double precision AS "runtimeMs"
        FROM ${heartbeatRuns}
        WHERE ${heartbeatRuns.companyId} = ${companyId}
          AND ${heartbeatRuns.startedAt} IS NOT NULL
          AND (
            ${heartbeatRuns.contextSnapshot} ->> 'issueId' IN (SELECT id FROM issue_tree)
            OR EXISTS (
              SELECT 1
              FROM ${activityLog}
              JOIN issue_tree ON ${activityLog.entityId} = issue_tree.id
              WHERE ${activityLog.companyId} = ${companyId}
                AND ${activityLog.entityType} = 'issue'
                AND ${activityLog.runId} = ${heartbeatRuns.id}
            )
          )
      `;

      // Run cost-event aggregation and run-duration aggregation in parallel.
      // They're separate queries because cost_events fan out per-event and
      // joining heartbeat_runs through them would double-count run durations.
      const [costRowResult, runRowResult] = await Promise.all([
        db
          .select({
            issueCount: sql<number>`count(distinct ${issues.id})::int`,
            costCents: sumAsNumber(costEvents.costCents),
          costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
            inputTokens: sumAsNumber(ordinaryInputTokens),
            cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
            outputTokens: sumAsNumber(costEvents.outputTokens),
          })
          .from(issues)
          .leftJoin(
            costEvents,
            and(
              eq(costEvents.companyId, companyId),
              eq(costEvents.issueId, issues.id),
            ),
          )
          .where(
            and(
              eq(issues.companyId, companyId),
              visibleIssueCondition(),
              issueTreeCondition,
            ),
          ),
        db.execute(runSummarySql),
      ]);

      const costRow = costRowResult[0];
      const runRow = Array.isArray(runRowResult)
        ? (runRowResult[0] as { runCount?: number | string | null; runtimeMs?: number | string | null } | undefined)
        : undefined;

      return {
        issueId,
        issueCount: Number(costRow?.issueCount ?? 0),
        includeDescendants: true,
        costCents: Number(costRow?.costCents ?? 0),
        costCentsExact: normalizeCents(costRow?.costCentsExact ?? 0),
        inputTokens: Number(costRow?.inputTokens ?? 0),
        cachedInputTokens: Number(costRow?.cachedInputTokens ?? 0),
        outputTokens: Number(costRow?.outputTokens ?? 0),
        runCount: Number(runRow?.runCount ?? 0),
        runtimeMs: Number(runRow?.runtimeMs ?? 0),
      };
    },

    byUser: (companyId: string, range?: CostDateRange): Promise<CostByUserReport> =>
      withAccountingReadSnapshot(db, companyId, tx => byUserInSnapshot(tx, companyId, range)),

    // PAR-20142 (plan PAR-20114 Q12, Q15, Q16): the members report, the (person, project)
    // cells and the project prior, all from one read snapshot so the views cannot drift.
    byUserProject: (companyId: string, range?: CostDateRange): Promise<CostByUserProjectReport> =>
      withAccountingReadSnapshot(db, companyId, async tx => {
        const { window, prior } = byUserWindows(range);
        const cells = await byUserProjectRowsInSnapshot(tx, companyId, window);
        const members = await byUserInSnapshot(tx, companyId, range, cells.perPerson);
        const projectPrior = prior ? await projectPriorInSnapshot(tx, companyId, prior) : null;
        return { members, projects: cells.rows, projectPrior };
      }),

    byAgent: async (companyId: string, range?: CostDateRange) => {
      range = resolveCostDateRange(range);
      const conditions: ReturnType<typeof eq>[] = [eq(costEvents.companyId, companyId)];
      if (range?.from) conditions.push(gte(costEvents.occurredAt, range.from));
      if (range?.to) conditions.push(lte(costEvents.occurredAt, range.to));

      const rows = await db
        .select({
          agentId: costEvents.agentId,
          agentName: agents.name,
          agentAppearance: agents.appearance,
          agentStatus: agents.status,
          eventCount: sql<number>`count(*)::int`,
          estimatedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'estimated')::int`,
          costCents: sumAsNumber(costEvents.costCents),
          costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
          inputTokens: sumAsNumber(ordinaryInputTokens),
          cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
          outputTokens: sumAsNumber(costEvents.outputTokens),
          apiRunCount:
            sql<number>`count(distinct case when ${costEvents.billingType} = ${METERED_BILLING_TYPE} then ${costEvents.heartbeatRunId} end)::int`,
          subscriptionRunCount:
            sql<number>`count(distinct case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.heartbeatRunId} end)::int`,
          subscriptionCachedInputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.cachedInputTokens} else 0 end), 0)::double precision`,
          subscriptionInputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${ordinaryInputTokens} else 0 end), 0)::double precision`,
          subscriptionOutputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.outputTokens} else 0 end), 0)::double precision`,
        })
        .from(costEvents)
        .leftJoin(agents, eq(costEvents.agentId, agents.id))
        .where(and(...conditions))
        .groupBy(costEvents.agentId, agents.name, agents.appearance, agents.status)
        .orderBy(desc(sumAsNumber(costEvents.costCents)));
      return rows.map(row => {
        const appearance = row.agentId ? resolveAgentAppearance(row.agentAppearance, row.agentId) : null;
        return { ...row, agentAppearance: appearance, avatarUrl: appearance ? agentAvatarUrl(appearance, 512) : undefined };
      });
    },

    byProvider: async (companyId: string, range?: CostDateRange) => {
      range = resolveCostDateRange(range);
      const conditions: ReturnType<typeof eq>[] = [eq(costEvents.companyId, companyId)];
      if (range?.from) conditions.push(gte(costEvents.occurredAt, range.from));
      if (range?.to) conditions.push(lte(costEvents.occurredAt, range.to));

      return db
        .select({
          provider: costEvents.provider,
          biller: costEvents.biller,
          billingType: costEvents.billingType,
          model: costEvents.model,
          costCents: sumAsNumber(costEvents.costCents),
          costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
          eventCount: sql<number>`count(*)::int`,
          estimatedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'estimated')::int`,
          unpricedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'unpriced' and ${costEvents.billingType} <> 'subscription_included')::int`,
          inputTokens: sumAsNumber(ordinaryInputTokens),
          cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
          outputTokens: sumAsNumber(costEvents.outputTokens),
          apiRunCount:
            sql<number>`count(distinct case when ${costEvents.billingType} = ${METERED_BILLING_TYPE} then ${costEvents.heartbeatRunId} end)::int`,
          subscriptionRunCount:
            sql<number>`count(distinct case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.heartbeatRunId} end)::int`,
          subscriptionCachedInputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.cachedInputTokens} else 0 end), 0)::double precision`,
          subscriptionInputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${ordinaryInputTokens} else 0 end), 0)::double precision`,
          subscriptionOutputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.outputTokens} else 0 end), 0)::double precision`,
        })
        .from(costEvents)
        .where(and(...conditions))
        .groupBy(costEvents.provider, costEvents.biller, costEvents.billingType, costEvents.model)
        .orderBy(desc(sumAsNumber(costEvents.costCents)));
    },

    byBiller: async (companyId: string, range?: CostDateRange) => {
      range = resolveCostDateRange(range);
      const conditions: ReturnType<typeof eq>[] = [eq(costEvents.companyId, companyId)];
      if (range?.from) conditions.push(gte(costEvents.occurredAt, range.from));
      if (range?.to) conditions.push(lte(costEvents.occurredAt, range.to));

      return db
        .select({
          biller: costEvents.biller,
          costCents: sumAsNumber(costEvents.costCents),
          costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
          eventCount: sql<number>`count(*)::int`,
          estimatedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'estimated')::int`,
          unpricedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'unpriced' and ${costEvents.billingType} <> 'subscription_included')::int`,
          inputTokens: sumAsNumber(ordinaryInputTokens),
          cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
          outputTokens: sumAsNumber(costEvents.outputTokens),
          apiRunCount:
            sql<number>`count(distinct case when ${costEvents.billingType} = ${METERED_BILLING_TYPE} then ${costEvents.heartbeatRunId} end)::int`,
          subscriptionRunCount:
            sql<number>`count(distinct case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.heartbeatRunId} end)::int`,
          subscriptionCachedInputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.cachedInputTokens} else 0 end), 0)::double precision`,
          subscriptionInputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${ordinaryInputTokens} else 0 end), 0)::double precision`,
          subscriptionOutputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.outputTokens} else 0 end), 0)::double precision`,
          providerCount: sql<number>`count(distinct ${costEvents.provider})::int`,
          modelCount: sql<number>`count(distinct ${costEvents.model})::int`,
        })
        .from(costEvents)
        .where(and(...conditions))
        .groupBy(costEvents.biller)
        .orderBy(desc(sumAsNumber(costEvents.costCents)));
    },

    /**
     * aggregates cost_events by provider for each of three rolling windows:
     * last 5 hours, last 24 hours, last 7 days.
     * purely internal consumption data, no external rate-limit sources.
     */
    windowSpend: async (companyId: string) => {
      const windows = [
        { label: "5h", hours: 5 },
        { label: "24h", hours: 24 },
        { label: "7d", hours: 168 },
      ] as const;

      const now = new Date();
      const results = await Promise.all(
        windows.map(async ({ label, hours }) => {
          const since = new Date(now.getTime() - hours * 60 * 60 * 1000);
          const rows = await db
            .select({
              provider: costEvents.provider,
              biller: sql<string>`case when count(distinct ${costEvents.biller}) = 1 then min(${costEvents.biller}) else 'mixed' end`,
              costCents: sumAsNumber(costEvents.costCents),
          costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
              inputTokens: sumAsNumber(ordinaryInputTokens),
              cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
              outputTokens: sumAsNumber(costEvents.outputTokens),
            })
            .from(costEvents)
            .where(
              and(
                eq(costEvents.companyId, companyId),
                gte(costEvents.occurredAt, since),
                lte(costEvents.occurredAt, now),
              ),
            )
            .groupBy(costEvents.provider)
            .orderBy(desc(sumAsNumber(costEvents.costCents)));

          return rows.map((row) => ({
            provider: row.provider,
            biller: row.biller,
            window: label as string,
            windowHours: hours,
            costCents: row.costCents,
            costCentsExact: normalizeCents(row.costCentsExact),
            inputTokens: row.inputTokens,
            cachedInputTokens: row.cachedInputTokens,
            outputTokens: row.outputTokens,
          }));
        }),
      );

      return results.flat();
    },

    byAgentModel: async (companyId: string, range?: CostDateRange) => {
      range = resolveCostDateRange(range);
      const conditions: ReturnType<typeof eq>[] = [eq(costEvents.companyId, companyId)];
      if (range?.from) conditions.push(gte(costEvents.occurredAt, range.from));
      if (range?.to) conditions.push(lte(costEvents.occurredAt, range.to));

      // single query: group by agent + provider + model.
      // the (companyId, agentId, occurredAt) composite index covers this well.
      // order by provider + model for stable db-level ordering; cost-desc sort
      // within each agent's sub-rows is done client-side in the ui memo.
      const rows = await db
        .select({
          agentId: costEvents.agentId,
          agentName: agents.name,
          agentAppearance: agents.appearance,
          provider: costEvents.provider,
          biller: costEvents.biller,
          billingType: costEvents.billingType,
          model: costEvents.model,
          eventCount: sql<number>`count(*)::int`,
          estimatedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'estimated')::int`,
          costCents: sumAsNumber(costEvents.costCents),
          costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
          inputTokens: sumAsNumber(ordinaryInputTokens),
          cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
          outputTokens: sumAsNumber(costEvents.outputTokens),
        })
        .from(costEvents)
        .leftJoin(agents, eq(costEvents.agentId, agents.id))
        .where(and(...conditions))
        .groupBy(
          costEvents.agentId,
          agents.name,
          agents.appearance,
          costEvents.provider,
          costEvents.biller,
          costEvents.billingType,
          costEvents.model,
        )
        .orderBy(costEvents.provider, costEvents.biller, costEvents.billingType, costEvents.model);
      return rows.map(row => {
        const appearance = row.agentId ? resolveAgentAppearance(row.agentAppearance, row.agentId) : null;
        return { ...row, agentAppearance: appearance, avatarUrl: appearance ? agentAvatarUrl(appearance, 512) : undefined };
      });
    },

    byProject: async (companyId: string, range?: CostDateRange) => {
      const issueIdAsText = sql<string>`${issues.id}::text`;
      const runProjectLinks = db
        .select({
          runId: activityLog.runId,
          projectId: sql<string>`min(${issues.projectId}::text)::uuid`.as("linked_project_id"),
        })
        .from(activityLog)
        .innerJoin(
          issues,
          and(
            eq(activityLog.entityType, "issue"),
            eq(activityLog.entityId, issueIdAsText),
          ),
        )
        .where(
          and(
            eq(activityLog.companyId, companyId),
            eq(issues.companyId, companyId),
            isNotNull(activityLog.runId),
            isNotNull(issues.projectId),
          ),
        )
        .groupBy(activityLog.runId)
        .having(sql`count(distinct ${issues.projectId}) = 1`)
        .as("run_project_links");

      const effectiveProjectId = sql<string | null>`coalesce(${costEvents.projectId}, case when ${costEvents.receiptHash} is null then ${runProjectLinks.projectId} end)`;
      range = resolveCostDateRange(range);
      const conditions: ReturnType<typeof eq>[] = [eq(costEvents.companyId, companyId)];
      if (range?.from) conditions.push(gte(costEvents.occurredAt, range.from));
      if (range?.to) conditions.push(lte(costEvents.occurredAt, range.to));

      const costCentsExpr = sumAsNumber(costEvents.costCents);

      return db
        .select({
          projectId: projects.id,
          projectName: projects.name,
          eventCount: sql<number>`count(*)::int`,
          estimatedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'estimated')::int`,
          costCents: costCentsExpr,
          costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
          inputTokens: sumAsNumber(ordinaryInputTokens),
          cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
          outputTokens: sumAsNumber(costEvents.outputTokens),
        })
        .from(costEvents)
        .leftJoin(runProjectLinks, eq(costEvents.heartbeatRunId, runProjectLinks.runId))
        .leftJoin(projects, and(eq(projects.companyId, companyId), sql`${projects.id} = ${effectiveProjectId}`))
        .where(and(...conditions))
        .groupBy(projects.id, projects.name)
        .orderBy(desc(costCentsExpr));
    },
  };
}
