/**
 * Promotion of an approved tranche into the CRM (W1-22, plan PAR-20807 rev 3, 5.2 step 5 and 14 note 3; B1, B6, S4).
 * Prospecting never writes the CRM: Campaigns asks here over the kit route (`PROSPECTING_ROUTE_EVENTS.promoteRequested`),
 * turns the answer into the CRM's own import, and the approving person's page sends it in their session.
 *
 * - **Bind once.** The first request for an approval moves the ICP's `accepted` rows to `promoting` in one statement,
 *   with the approval id and an idempotency key per approval and candidate. It does so only when the accepted rows still
 *   hash to the approved tranche hash (`tranche_changed` otherwise), so only the people the approver saw are promoted.
 *   Only rows with a verified email count (G2, `IN_TRANCHE`, the same condition as the snapshot); an accepted row still
 *   waiting for its email check is skipped and stays `accepted`.
 * - **Reconcile (S4).** Every request (the first one too) marks a `promoting` row `promoted` when the CRM projection shows
 *   a contact with its address and the ICP's outbound tag. The rest come back as `pending`, and Campaigns re-sends the
 *   same import for them: the CRM dedupes by address, so a re-send folds into the contact instead of making a second one.
 *   A run killed half way is finished by the next request; no row is lost and no contact is duplicated.
 * - **Client re-check (B6, W1-23 rules).** A `promoting` row whose person is, or works at, a client is dropped
 *   (`excluded`, reason `client`) before it is sent. A failed read refuses the whole request (`client_check_unavailable`)
 *   and changes nothing (S6).
 * - Nothing here enrolls or sends (B1). The answer carries plain values only; Campaigns checks every one again.
 */
import { createHash } from "node:crypto";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { knownProducerOf, outboundTag, producerEventName, PROSPECTING_ROUTE_CALLERS, PROSPECTING_ROUTE_EVENTS, textArrayParam } from "@partnersinbiz/pib-plugin-kit";
import { matchClient, readClientFacts, type ClientFacts } from "./client-match.js";
import { getIcp } from "./icps.js";
import { NAMESPACE } from "./namespace.js";
import { IN_TRANCHE, trancheHash } from "./tranche.js";

/** At most this many pending rows per answer: Campaigns sends them as one import and asks again for the rest. */
export const PROMOTE_BATCH = 500;

export class PromoteError extends Error {}

export interface PendingLead { candidateId: string; key: string; personName: string | null; email: string; country: string | null; entityType: string; basis: string }

export interface Promotion {
  icpId: string;
  icpName: string;
  tag: string;
  approvalId: string;
  /** Rows bound to this approval, whatever their state now. */
  total: number;
  promoted: number;
  droppedClients: number;
  /** Rows still `promoting` (not yet seen in the CRM projection). */
  pendingTotal: number;
  /** The first `PROMOTE_BATCH` of them, for the import. */
  pending: PendingLead[];
}

/** The idempotency key of one candidate under one approval. Pure. */
export function promotionKey(approvalId: string, candidateId: string): string {
  return createHash("sha256").update(`${approvalId}\n${candidateId}`).digest("hex");
}

/** True when the projection shows a contact with this address that carries the tag. Pure. */
export function inCrmWithTag(email: string, tag: string, facts: ClientFacts): string | null {
  const wanted = tag.toLowerCase();
  const hit = (facts.contactsByEmail.get(email.trim().toLowerCase()) ?? []).find((c) => c.tags.some((t) => t.trim().toLowerCase() === wanted));
  return hit?.id ?? null;
}

// promoting and promoted rows always have an email (CHECK candidates_promote_email, migration 003); the type says null for the rest.
interface BoundRow { id: string; person_name: string | null; email: string | null; org_domain: string | null; country: string | null; entity_type: string; basis_proposed: string; status: string; excluded_reason: string | null; promotion_key: string | null }

async function boundRows(ctx: PluginContext, companyId: string, icpId: string, approvalId: string): Promise<BoundRow[]> {
  return ctx.db.query<BoundRow>(
    `SELECT id, person_name, email, org_domain, country, entity_type, basis_proposed, status, excluded_reason, promotion_key FROM ${NAMESPACE}.candidates
      WHERE company_id = $1 AND icp_id = $2 AND promotion_approval = $3 ORDER BY created_at, id`,
    [companyId, icpId, approvalId],
  );
}

/** Binds the approved tranche (once), reconciles it against the projection and drops clients. See the file header. */
export async function promoteTranche(ctx: PluginContext, companyId: string, input: { icpId: string; approvalId: string; trancheHash: string }): Promise<Promotion> {
  const icp = await getIcp(ctx, companyId, input.icpId);
  if (!icp) throw new PromoteError("icp_not_found");
  let bound = await boundRows(ctx, companyId, icp.id, input.approvalId);
  if (bound.length === 0) {
    const accepted = await ctx.db.query<{ id: string; email: string | null }>(
      `SELECT id, email FROM ${NAMESPACE}.candidates WHERE company_id = $1 AND icp_id = $2 AND ${IN_TRANCHE}`,
      [companyId, icp.id],
    );
    if (accepted.length === 0 || trancheHash(accepted) !== input.trancheHash) throw new PromoteError("tranche_changed");
    const ids = accepted.map((r) => r.id);
    const keys = ids.map((id) => promotionKey(input.approvalId, id));
    // One statement: a kill before it binds nothing, after it binds all. A row rejected since the read is not bound.
    await ctx.db.execute(
      `UPDATE ${NAMESPACE}.candidates AS c SET status = 'promoting', promotion_approval = $3, promotion_key = k.key, updated_at = now()
        FROM (SELECT * FROM unnest(${textArrayParam(4)}, ${textArrayParam(5)}) AS t(id, key)) AS k
        WHERE c.id = k.id AND c.company_id = $1 AND c.icp_id = $2 AND c.promotion_approval IS NULL AND ${IN_TRANCHE}`,
      [companyId, icp.id, input.approvalId, JSON.stringify(ids), JSON.stringify(keys)],
    );
    bound = await boundRows(ctx, companyId, icp.id, input.approvalId);
  }
  const tag = outboundTag(icp.id);
  const open = bound.filter((r): r is BoundRow & { email: string } => r.status === "promoting" && r.email !== null);
  if (open.length > 0) {
    let facts: ClientFacts;
    try {
      facts = await readClientFacts(ctx, companyId, open.map((r) => r.email));
    } catch {
      throw new PromoteError("client_check_unavailable");
    }
    for (const r of open) {
      const contactId = inCrmWithTag(r.email, tag, facts);
      if (contactId) {
        await ctx.db.execute(
          `UPDATE ${NAMESPACE}.candidates SET status = 'promoted', crm_contact_id = $3, updated_at = now() WHERE company_id = $1 AND id = $2 AND status = 'promoting'`,
          [companyId, r.id, contactId],
        );
        r.status = "promoted";
      } else if (matchClient({ email: r.email, orgDomain: r.org_domain }, facts).client) {
        await ctx.db.execute(
          `UPDATE ${NAMESPACE}.candidates SET status = 'excluded', excluded_reason = 'client', basis_proposed = 'none', updated_at = now() WHERE company_id = $1 AND id = $2 AND status = 'promoting'`,
          [companyId, r.id],
        );
        r.status = "excluded";
        r.excluded_reason = "client";
      }
    }
  }
  const pending = bound.filter((r): r is BoundRow & { email: string } => r.status === "promoting" && r.email !== null);
  return {
    icpId: icp.id,
    icpName: icp.name,
    tag,
    approvalId: input.approvalId,
    total: bound.length,
    promoted: bound.filter((r) => r.status === "promoted").length,
    droppedClients: bound.filter((r) => r.status === "excluded" && r.excluded_reason === "client").length,
    pendingTotal: pending.length,
    pending: pending.slice(0, PROMOTE_BATCH).map((r) => ({
      candidateId: r.id,
      key: r.promotion_key ?? promotionKey(input.approvalId, r.id),
      personName: r.person_name ? r.person_name.slice(0, 200) : null,
      email: r.email,
      country: r.country,
      entityType: r.entity_type,
      basis: r.basis_proposed,
    })),
  };
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const HASH = /^[0-9a-f]{64}$/;

/** Answers `tranche.promote.requested` from the allow-listed callers. Called from the worker's `setup`. */
export function registerPromoteRoute(ctx: Pick<PluginContext, "events" | "logger" | "db">, callers: readonly string[] = PROSPECTING_ROUTE_CALLERS): void {
  const name = PROSPECTING_ROUTE_EVENTS.promoteRequested;
  const handle = async (event: PluginEvent) => {
    const caller = knownProducerOf(event, name, callers);
    if (!caller || !event.companyId) return;
    const payload = (event.payload as Record<string, unknown> | undefined) ?? {};
    const requestId = typeof payload.requestId === "string" && payload.requestId.trim() ? payload.requestId.trim().slice(0, 100) : null;
    if (!requestId) return;
    const companyId = event.companyId;
    const reply = (replyName: string, body: Record<string, unknown>) => ctx.events.emit(replyName, companyId, { ...body, requestId });
    const icpId = typeof payload.icpId === "string" && ID.test(payload.icpId) ? payload.icpId : null;
    const approvalId = typeof payload.approvalId === "string" && ID.test(payload.approvalId) ? payload.approvalId : null;
    const hash = typeof payload.trancheHash === "string" && HASH.test(payload.trancheHash) ? payload.trancheHash : null;
    try {
      if (!icpId || !approvalId || !hash) return await reply(PROSPECTING_ROUTE_EVENTS.promoteFailed, { reason: "invalid_input" });
      const promotion = await promoteTranche(ctx as PluginContext, companyId, { icpId, approvalId, trancheHash: hash });
      await reply(PROSPECTING_ROUTE_EVENTS.promoteRead, { promotion });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (!(error instanceof PromoteError)) ctx.logger.info("Promotion failed", { caller, error: reason });
      await reply(PROSPECTING_ROUTE_EVENTS.promoteFailed, { reason: reason.slice(0, 300) }).catch(() => undefined);
    }
  };
  for (const caller of callers) ctx.events.on(producerEventName(caller, name), handle);
}
