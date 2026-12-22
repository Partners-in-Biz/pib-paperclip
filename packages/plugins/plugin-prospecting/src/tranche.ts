/**
 * The tranche snapshot (W1-21, plan PAR-20807 rev 3, 5.1 and 5.2 step 4). The first tranche approval in Campaigns also
 * approves the ICP criteria: no version rows. Campaigns stores this snapshot with the approval and asks for it again
 * when a person approves or the campaign launches; a changed tranche or changed criteria refuses the approval.
 *
 * - The tranche is the ICP's `accepted` candidates with a verified email (G2, `IN_TRANCHE`). Its hash is a sha256 over
 *   their sorted ids and lower-case addresses, so one row more, one less or a swapped row changes it. An accepted row
 *   still waiting for its email check is left out and stays `accepted`; the snapshot counts it as `awaiting`. Only the
 *   finder's terminal outcome excludes a row (`email_not_sendable`), never the tranche or the promotion.
 * - Campaigns asks over a request/reply route (kit `PROSPECTING_ROUTE_EVENTS`). Only plugins on
 *   `PROSPECTING_ROUTE_CALLERS` are heard, and the company is the host-set `event.companyId`, never the payload.
 * - Sample rows carry no address: name, title, organisation, country, basis and fit. Every value is data.
 * - A request that names an approval (`approvalId`, S5-07) also gets the CRM contacts promoted under it. Read only: it
 *   binds and reconciles nothing. Campaigns launches to exactly those contacts, never to a tag.
 */
import { createHash } from "node:crypto";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { knownProducerOf, producerEventName, PROSPECTING_ROUTE_CALLERS, PROSPECTING_ROUTE_EVENTS } from "@partnersinbiz/pib-plugin-kit";
import { getIcp, type IcpCriteria } from "./icps.js";
import { NAMESPACE } from "./namespace.js";

export const TRANCHE_SAMPLES = 10;

/**
 * G2: the one condition for being in a tranche. The snapshot, its hash and both promotion statements (`promote.ts`) use
 * it, so the approver, the hash and the bind always mean the same rows. The finder writes both columns in one statement.
 */
export const IN_TRANCHE = "status = 'accepted' AND email IS NOT NULL AND email_status = 'verified' AND email_outcome = 'verified'";

export interface TrancheSample { personName: string | null; title: string | null; orgName: string | null; orgDomain: string | null; country: string | null; basis: string; fit: number | null }

export interface TrancheSnapshot {
  icp: { id: string; name: string; scope: string; status: string; criteria: IcpCriteria; criteriaHash: string };
  /** `count` is the verified rows (the tranche); `accepted` = `count` + `awaiting` (accepted, no verified email yet). */
  tranche: { count: number; accepted: number; awaiting: number; hash: string; byBasis: Record<string, number>; byCountry: Record<string, number>; clientsExcluded: number; samples: TrancheSample[] };
}

/** What became of the rows bound to one tranche approval (S5-07). A row dropped as a client is in neither. */
export interface PromotedList {
  approvalId: string;
  /** Bound rows the CRM does not show yet. Campaigns asks for no launch approval while there are any. */
  pending: number;
  /** One per promoted row: the CRM contact and the verified address it was promoted with. */
  contacts: Array<{ contactId: string; email: string }>;
}

/** Same rows in any order give the same hash. Pure. */
export function trancheHash(rows: Array<{ id: string; email: string | null }>): string {
  // A row with no email is not part of a tranche (the readers leave it out); dropping it here keeps the hash total.
  const lines = rows.flatMap((r) => (r.email ? [`${r.id}\t${r.email.toLowerCase()}`] : [])).sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

const short = (v: unknown, max = 200): string | null => (typeof v === "string" && v ? v.slice(0, max) : null);

/** The ICP's criteria and its accepted tranche, as they are now. Null when the ICP is not this company's. */
export async function trancheSnapshot(ctx: PluginContext, companyId: string, icpId: string): Promise<TrancheSnapshot | null> {
  const icp = await getIcp(ctx, companyId, icpId);
  if (!icp) return null;
  const rows = await ctx.db.query<{ id: string; email: string; person_name: string | null; title: string | null; org_name: string | null; org_domain: string | null; country: string | null; basis_proposed: string; fit: number | null }>(
    `SELECT id, email, person_name, title, org_name, org_domain, country, basis_proposed, fit FROM ${NAMESPACE}.candidates
      WHERE company_id = $1 AND icp_id = $2 AND ${IN_TRANCHE} ORDER BY fit DESC NULLS LAST, id`,
    [companyId, icp.id],
  );
  // IS NOT TRUE, not NOT: `email_outcome` is null until the first check.
  const others = await ctx.db.query<{ clients: number; awaiting: number }>(
    `SELECT count(*) FILTER (WHERE status = 'excluded' AND excluded_reason = 'client')::int AS clients,
            count(*) FILTER (WHERE status = 'accepted' AND (${IN_TRANCHE}) IS NOT TRUE)::int AS awaiting
       FROM ${NAMESPACE}.candidates WHERE company_id = $1 AND icp_id = $2`,
    [companyId, icp.id],
  );
  const byBasis: Record<string, number> = {};
  const byCountry: Record<string, number> = {};
  for (const r of rows) {
    byBasis[r.basis_proposed] = (byBasis[r.basis_proposed] ?? 0) + 1;
    const country = r.country ?? "unknown";
    byCountry[country] = (byCountry[country] ?? 0) + 1;
  }
  const awaiting = others[0]?.awaiting ?? 0;
  const { id, name, scope, status, criteriaHash, companyId: _c, createdBy: _b, createdAt: _a, updatedAt: _u, ...criteria } = icp;
  return {
    icp: { id, name, scope, status, criteria, criteriaHash },
    tranche: {
      count: rows.length,
      accepted: rows.length + awaiting,
      awaiting,
      hash: trancheHash(rows),
      byBasis,
      byCountry,
      clientsExcluded: others[0]?.clients ?? 0,
      samples: rows.slice(0, TRANCHE_SAMPLES).map((r) => ({ personName: short(r.person_name), title: short(r.title), orgName: short(r.org_name), orgDomain: short(r.org_domain), country: r.country, basis: r.basis_proposed, fit: r.fit })),
    },
  };
}

/** The contacts promoted under one tranche approval, and how many of its rows are still on their way. Changes nothing. */
export async function promotedList(ctx: PluginContext, companyId: string, icpId: string, approvalId: string): Promise<PromotedList> {
  const rows = await ctx.db.query<{ email: string | null; crm_contact_id: string | null; status: string }>(
    `SELECT email, crm_contact_id, status FROM ${NAMESPACE}.candidates
      WHERE company_id = $1 AND icp_id = $2 AND promotion_approval = $3 AND status IN ('promoting', 'promoted') ORDER BY id`,
    [companyId, icpId, approvalId],
  );
  // A promoted row with no contact id cannot be mailed; counting it as pending refuses the launch instead of hiding it.
  const contacts = rows.flatMap((r) => (r.status === "promoted" && r.crm_contact_id && r.email ? [{ contactId: r.crm_contact_id, email: r.email.toLowerCase() }] : []));
  return { approvalId, pending: rows.length - contacts.length, contacts };
}

/** Answers `tranche.snapshot.requested` from the allow-listed callers. Called from the worker's `setup`. */
export function registerTrancheRoute(ctx: Pick<PluginContext, "events" | "logger" | "db">, callers: readonly string[] = PROSPECTING_ROUTE_CALLERS): void {
  const name = PROSPECTING_ROUTE_EVENTS.trancheRequested;
  const handle = async (event: PluginEvent) => {
    const caller = knownProducerOf(event, name, callers);
    if (!caller || !event.companyId) return;
    const payload = (event.payload as Record<string, unknown> | undefined) ?? {};
    const requestId = typeof payload.requestId === "string" && payload.requestId.trim() ? payload.requestId.trim().slice(0, 100) : null;
    if (!requestId) return;
    const companyId = event.companyId;
    const reply = (replyName: string, body: Record<string, unknown>) => ctx.events.emit(replyName, companyId, { ...body, requestId });
    const icpId = typeof payload.icpId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(payload.icpId) ? payload.icpId : null;
    const withApproval = payload.approvalId !== undefined && payload.approvalId !== null;
    const approvalId = typeof payload.approvalId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(payload.approvalId) ? payload.approvalId : null;
    try {
      if (!icpId || (withApproval && !approvalId)) return await reply(PROSPECTING_ROUTE_EVENTS.trancheFailed, { reason: "invalid_input" });
      const snapshot = await trancheSnapshot(ctx as PluginContext, companyId, icpId);
      if (!snapshot) return await reply(PROSPECTING_ROUTE_EVENTS.trancheFailed, { reason: "icp_not_found" });
      await reply(PROSPECTING_ROUTE_EVENTS.trancheRead, approvalId ? { snapshot, promoted: await promotedList(ctx as PluginContext, companyId, snapshot.icp.id, approvalId) } : { snapshot });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      ctx.logger.info("Tranche snapshot failed", { caller, error: reason });
      await reply(PROSPECTING_ROUTE_EVENTS.trancheFailed, { reason: reason.slice(0, 300) }).catch(() => undefined);
    }
  };
  for (const caller of callers) ctx.events.on(producerEventName(caller, name), handle);
}
