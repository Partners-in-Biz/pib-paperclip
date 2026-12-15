/**
 * Member Economics data (PAR-16299, PAR-16278 Stage 7): revenue per Account Owner over
 * 30 days, the calendar month and 90 days (each with its prior window), the deal closer
 * beside it, and the owner gate every read passes first. The sums are in the pure model.
 */
import type { PluginActingPersonContext, PluginContext, PluginCostsByUserProjectReport, PluginCostsByUserReport as CostByUserReport } from "@paperclipai/plugin-sdk";
import { actingPersonOf } from "@partnersinbiz/pib-plugin-kit";
import { isCanaryClientRef } from "./acceptance-model.js";
import { effortSettings } from "./client-cost.js";
import { buildMemberEconomics, revenueWindows, type ClientInfo, type MemberInfo, type PaidAggregate, type WindowKey } from "./member-economics-model.js";
import type { Env } from "./env.js";
import { readMemberEconomicsLinks, type MemberEconomicsLinks } from "./member-economics-links.js";
import { NAMESPACE } from "./namespace.js";

const REVENUE = `${NAMESPACE}.client_revenue`;
const COMPANIES = `${NAMESPACE}.crm_companies`;
const CLOSERS = `${NAMESPACE}.client_closers`;
const LOCAL_BOARD = "local-board";

export const MEMBER_ECONOMICS_KEY = "member-economics";

export class OwnerOnlyError extends Error {
  constructor(message = "Member economics is for the company owner only.") {
    super(message);
    this.name = "OwnerOnlyError";
  }
}

type Actor = PluginActingPersonContext | null | undefined;

/**
 * The owner gate. Runs before any db read. Passes an active `owner` whose restriction is
 * `unrestricted`, or the local board. An admin, operator, member, viewer, restricted owner,
 * an agent with no person and an actor the host did not describe are refused. The person is
 * the kit's one reader's (PAR-16697 stage 5): system work and an unclassed run have none, even
 * when core still sends the owner for them, and neither does a run with several people.
 */
export async function assertOwner(ctx: PluginContext, companyId: string, actor: Actor): Promise<void> {
  if (!companyId) throw new OwnerOnlyError();
  const person = actingPersonOf(actor);
  if (!person || person.restricted) throw new OwnerOnlyError();
  const userId = person.userId;
  // Today the host sends a null person for the local board (plugin-acting-person.ts), so a local_trusted
  // install is refused above ("owner only"). This branch passes only if the host ever sends this id.
  if (userId === LOCAL_BOARD) return;
  const members = await ctx.access.members.list({ companyId });
  const me = members.find((m) => m.principalType === "user" && m.principalId === userId && m.status === "active");
  if (me?.membershipRole !== "owner") throw new OwnerOnlyError();
}

/**
 * The data key's answer (PAR-16398). A refused caller gets `{ allowed: false }` as a normal answer,
 * not a thrown error: the host turns a worker error into a 502, which the page retries for about
 * 30 s on "Loading". The gate still runs first, so a refusal reads nothing else.
 */
export async function memberEconomicsData(ctx: PluginContext, companyId: string, actor: Actor, now: Date, env?: Env) {
  try {
    await assertOwner(ctx, companyId, actor);
  } catch (error) {
    if (error instanceof OwnerOnlyError) return { allowed: false as const };
    throw error;
  }
  return { allowed: true as const, ...(await memberEconomics(ctx, companyId, now, env)) };
}

/** First write wins: a later first win, or a re-sent event, never changes the closer. True when stored. */
export async function recordCloser(ctx: PluginContext, companyId: string, row: { clientRef: string; closerUserId: string; dealId: string | null; wonAt: string }): Promise<boolean> {
  const result = await ctx.db.execute(
    `INSERT INTO ${CLOSERS} (company_id, client_ref, closer_user_id, deal_id, won_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (company_id, client_ref) DO NOTHING`,
    [companyId, row.clientRef, row.closerUserId.slice(0, 200), row.dealId, row.wonAt],
  );
  return (result.rowCount ?? 0) > 0;
}

async function paid(ctx: PluginContext, companyId: string, from: string, to: string): Promise<PaidAggregate[]> {
  const rows = await ctx.db.query<Record<string, unknown>>(
    `SELECT client_ref, upper(currency) AS currency, SUM(total_minor)::bigint AS total_minor, COUNT(*)::int AS invoices
       FROM ${REVENUE} WHERE company_id = $1 AND paid_at >= $2 AND paid_at < $3
      GROUP BY client_ref, upper(currency)`,
    [companyId, from, to],
  );
  return rows
    .filter((r) => !isCanaryClientRef(r.client_ref == null ? null : String(r.client_ref)))
    .map((r) => ({ clientRef: r.client_ref == null ? null : String(r.client_ref), currency: String(r.currency ?? "ZAR"), totalMinor: Number(r.total_minor) || 0, invoices: Number(r.invoices) || 0 }));
}

/** The member-economics report for one company. Call after `assertOwner`. */
export async function memberEconomics(ctx: PluginContext, companyId: string, now: Date, env?: Env) {
  const accessMembers = await ctx.access.members.list({ companyId });
  const members: MemberInfo[] = accessMembers
    .filter((m) => m.principalType === "user" && m.status === "active")
    .map((m) => ({ userId: m.principalId, role: m.membershipRole ?? null }));
  const companyRows = await ctx.db.query<Record<string, unknown>>(
    `SELECT id, name, managers->>'ownerUserId' AS owner_user_id FROM ${COMPANIES} WHERE company_id = $1 AND deleted = false`,
    [companyId],
  );
  const clients: ClientInfo[] = companyRows.map((r) => ({ clientRef: `company:${String(r.id)}`, name: String(r.name ?? r.id), ownerUserId: r.owner_user_id ? String(r.owner_user_id) : null }));
  const closerRows = await ctx.db.query<Record<string, unknown>>(`SELECT client_ref, closer_user_id FROM ${CLOSERS} WHERE company_id = $1`, [companyId]);
  const closers: Record<string, string> = {};
  for (const r of closerRows) closers[String(r.client_ref)] = String(r.closer_user_id);

  const payments = {} as Record<WindowKey, { current: PaidAggregate[]; prior: PaidAggregate[] }>;
  for (const w of revenueWindows(now)) {
    payments[w.key] = { current: await paid(ctx, companyId, w.from, w.to), prior: await paid(ctx, companyId, w.priorFrom, w.priorTo) };
  }
  const { usdRate } = await effortSettings(ctx, companyId);
  // The cost side: one host read per window (`byUserProject`: members, project cells and project prior from one snapshot).
  // A failed read leaves the revenue standing and says why. `cost` keeps the byUser shape the page reads.
  const usage = {} as Record<WindowKey, PluginCostsByUserProjectReport | null>;
  const cost = {} as Record<WindowKey, CostByUserReport | null>;
  let costError: string | null = null;
  for (const w of revenueWindows(now)) {
    try {
      const report = await ctx.costs.byUserProject({ companyId, from: w.from, to: w.to });
      usage[w.key] = report;
      cost[w.key] = report.members;
    } catch (error) {
      usage[w.key] = null;
      cost[w.key] = null;
      costError = error instanceof Error ? error.message : String(error);
    }
  }
  // Project -> client links. A failed read is "pending" (views hidden), never "No client".
  let links: MemberEconomicsLinks | undefined;
  if (env) {
    try {
      links = await readMemberEconomicsLinks(env, companyId);
    } catch {
      links = undefined;
    }
  }
  return { generatedAt: now.toISOString(), usdRate, cost, costError, ...buildMemberEconomics({ now, members, clients, closers, payments, usage, links }) };
}
