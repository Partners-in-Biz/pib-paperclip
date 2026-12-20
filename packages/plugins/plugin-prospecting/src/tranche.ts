/**
 * The tranche snapshot (W1-21, plan PAR-20807 rev 3, 5.1 and 5.2 step 4). The first tranche approval in Campaigns also
 * approves the ICP criteria: no version rows. Campaigns stores this snapshot with the approval and asks for it again
 * when a person approves or the campaign launches; a changed tranche or changed criteria refuses the approval.
 *
 * - The tranche is the ICP's `accepted` candidates that have an email. Its hash is a sha256 over their sorted ids and
 *   lower-case addresses, so one row more, one less or a swapped row changes it. An accepted row with no email yet
 *   (migration 003) is left out of the tranche and its hash until the finder sets one; promotion skips it the same way.
 * - Campaigns asks over a request/reply route (kit `PROSPECTING_ROUTE_EVENTS`). Only plugins on
 *   `PROSPECTING_ROUTE_CALLERS` are heard, and the company is the host-set `event.companyId`, never the payload.
 * - Sample rows carry no address: name, title, organisation, country, basis and fit. Every value is data.
 */
import { createHash } from "node:crypto";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { knownProducerOf, producerEventName, PROSPECTING_ROUTE_CALLERS, PROSPECTING_ROUTE_EVENTS } from "@partnersinbiz/pib-plugin-kit";
import { getIcp, type IcpCriteria } from "./icps.js";
import { NAMESPACE } from "./namespace.js";

export const TRANCHE_SAMPLES = 10;

export interface TrancheSample { personName: string | null; title: string | null; orgName: string | null; orgDomain: string | null; country: string | null; basis: string; fit: number | null }

export interface TrancheSnapshot {
  icp: { id: string; name: string; scope: string; status: string; criteria: IcpCriteria; criteriaHash: string };
  tranche: { count: number; hash: string; byBasis: Record<string, number>; byCountry: Record<string, number>; clientsExcluded: number; samples: TrancheSample[] };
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
      WHERE company_id = $1 AND icp_id = $2 AND status = 'accepted' AND email IS NOT NULL ORDER BY fit DESC NULLS LAST, id`,
    [companyId, icp.id],
  );
  const excluded = await ctx.db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${NAMESPACE}.candidates WHERE company_id = $1 AND icp_id = $2 AND status = 'excluded' AND excluded_reason = 'client'`,
    [companyId, icp.id],
  );
  const byBasis: Record<string, number> = {};
  const byCountry: Record<string, number> = {};
  for (const r of rows) {
    byBasis[r.basis_proposed] = (byBasis[r.basis_proposed] ?? 0) + 1;
    const country = r.country ?? "unknown";
    byCountry[country] = (byCountry[country] ?? 0) + 1;
  }
  const { id, name, scope, status, criteriaHash, companyId: _c, createdBy: _b, createdAt: _a, updatedAt: _u, ...criteria } = icp;
  return {
    icp: { id, name, scope, status, criteria, criteriaHash },
    tranche: {
      count: rows.length,
      hash: trancheHash(rows),
      byBasis,
      byCountry,
      clientsExcluded: excluded[0]?.n ?? 0,
      samples: rows.slice(0, TRANCHE_SAMPLES).map((r) => ({ personName: short(r.person_name), title: short(r.title), orgName: short(r.org_name), orgDomain: short(r.org_domain), country: r.country, basis: r.basis_proposed, fit: r.fit })),
    },
  };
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
    try {
      if (!icpId) return await reply(PROSPECTING_ROUTE_EVENTS.trancheFailed, { reason: "invalid_input" });
      const snapshot = await trancheSnapshot(ctx as PluginContext, companyId, icpId);
      if (!snapshot) return await reply(PROSPECTING_ROUTE_EVENTS.trancheFailed, { reason: "icp_not_found" });
      await reply(PROSPECTING_ROUTE_EVENTS.trancheRead, { snapshot });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      ctx.logger.info("Tranche snapshot failed", { caller, error: reason });
      await reply(PROSPECTING_ROUTE_EVENTS.trancheFailed, { reason: reason.slice(0, 300) }).catch(() => undefined);
    }
  };
  for (const caller of callers) ctx.events.on(producerEventName(caller, name), handle);
}
