/**
 * A client's leads, from the CRM, for "Pick from CRM" on a client campaign (Stage 4e, plan PAR-9192 rev 2, 5.5).
 * The CRM (0.63.0, PAR-9246) answers `client-leads.requested` once on its own `client-leads.read` / `failed` events;
 * the host sets the company, so a reply for another company is never taken. Leads stay in the CRM: Campaigns copies
 * only the ones a person ticks into the client's list, with the CRM lead id, and deletes those rows when the CRM
 * announces `client-lead.erased`.
 *
 * Pickable: a lead the CRM can reach (an email or a mobile, not a social handle only) with active consent on file for
 * that client's list. Only the channels with consent are copied: an email without email consent stays behind.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { PIB_PLUGINS, pluginEvent, textArrayParam } from "@partnersinbiz/pib-plugin-kit";
import { normalizePhone } from "./channels.js";
import { table } from "./db.js";

export const CLIENT_LEADS_EVENTS = {
  requested: "client-leads.requested",
  read: "client-leads.read",
  failed: "client-leads.failed",
  erased: "client-lead.erased",
} as const;

export const LEADS_PAGE = 200;
const DEFAULT_TIMEOUT_MS = 20_000;

export interface LeadConsent { granted: boolean; active: boolean; basis?: string; source?: string; recordedAt?: string; expiresAt?: string | null }
/** One lead as the CRM sends it (plugin-crm `ClientLeadForCampaign`). */
export interface CrmClientLead {
  leadId: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  handle: string | null;
  platform: string | null;
  source: string;
  capturedAt: string | null;
  reachable: boolean;
  unreachableReason: "social_only" | "no_contact" | null;
  consent: { email: LeadConsent | null; sms: LeadConsent | null };
}

export type LeadBlock = "not_reachable" | "no_consent" | "consent_inactive";
/** A lead as the picker shows it. */
export interface PickableLead {
  leadId: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  handle: string | null;
  source: string;
  pickable: boolean;
  /** Why it cannot be ticked; null when it can. */
  blocked: LeadBlock | null;
  /** The channels a copied row carries: only those with active consent. */
  channels: { email: boolean; sms: boolean };
}

export type ClientLeadsPage =
  | { status: "read"; leads: CrmClientLead[]; nextCursor: string | null }
  | { status: "failed"; reason: string; hint?: string }
  | { status: "no_ack" };

export type ClientLeadsReader = (companyId: string, client: { kind: "company" | "contact"; id: string }, cursor: string | null) => Promise<ClientLeadsPage>;

type Pending = Map<string, { companyId: string; resolve: (ok: boolean, payload: Record<string, unknown>) => void }>;
const pendingByCtx = new WeakMap<Pick<PluginContext, "events">, Pending>();

function pendingFor(ctx: Pick<PluginContext, "events">): Pending {
  const known = pendingByCtx.get(ctx);
  if (known) return known;
  const pending: Pending = new Map();
  pendingByCtx.set(ctx, pending);
  const on = (name: string, ok: boolean) =>
    ctx.events.on(pluginEvent(PIB_PLUGINS.crm, name), async (event: PluginEvent) => {
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      if (typeof payload.requestId !== "string") return;
      const entry = pending.get(payload.requestId);
      if (!entry || entry.companyId !== event.companyId) return;
      pending.delete(payload.requestId);
      entry.resolve(ok, payload);
    });
  on(CLIENT_LEADS_EVENTS.read, true);
  on(CLIENT_LEADS_EVENTS.failed, false);
  return pending;
}

/** Subscribe to the CRM's replies at setup, so the first request doesn't subscribe mid-action. Idempotent. */
export function registerClientLeadsReplies(ctx: Pick<PluginContext, "events">): void {
  pendingFor(ctx);
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
function consentOf(v: unknown): LeadConsent | null {
  if (!v || typeof v !== "object") return null;
  const c = v as Record<string, unknown>;
  return { granted: c.granted === true, active: c.active === true, basis: str(c.basis) ?? undefined, source: str(c.source) ?? undefined, recordedAt: str(c.recordedAt) ?? undefined, expiresAt: str(c.expiresAt) };
}

/** One lead from a reply, known fields only. Null when it has no lead id. */
export function leadOf(v: unknown): CrmClientLead | null {
  if (!v || typeof v !== "object") return null;
  const l = v as Record<string, unknown>;
  const leadId = str(l.leadId);
  if (!leadId) return null;
  const consent = (l.consent && typeof l.consent === "object" ? l.consent : {}) as Record<string, unknown>;
  const email = str(l.email)?.toLowerCase() ?? null;
  const phone = str(l.phone);
  return {
    leadId, name: str(l.name)?.slice(0, 200) ?? null, email, phone, handle: str(l.handle), platform: str(l.platform),
    source: str(l.source) ?? "crm", capturedAt: str(l.capturedAt),
    // Never reachable without an email or a phone, whatever the reply says.
    reachable: l.reachable === true && Boolean(email || phone),
    unreachableReason: l.unreachableReason === "social_only" || l.unreachableReason === "no_contact" ? l.unreachableReason : null,
    consent: { email: consentOf(consent.email), sms: consentOf(consent.sms) },
  };
}

/** One page of a client's leads from the CRM, over the event bus. */
export function crmClientLeadsReader(ctx: Pick<PluginContext, "events">, timeoutMs = DEFAULT_TIMEOUT_MS): ClientLeadsReader {
  return (companyId, client, cursor) => {
    const pending = pendingFor(ctx);
    const requestId = randomUUID().replace(/-/g, "");
    return new Promise<ClientLeadsPage>((resolve) => {
      let settled = false;
      const settle = (result: ClientLeadsPage) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pending.delete(requestId);
        resolve(result);
      };
      const timer = setTimeout(() => settle({ status: "no_ack" }), timeoutMs);
      pending.set(requestId, {
        companyId,
        resolve: (ok, p) => {
          if (!ok) return settle({ status: "failed", reason: str(p.reason) ?? "failed", hint: str(p.hint) ?? undefined });
          // The CRM names the client it read; a page for another client is never shown as this one's.
          if (p.clientKind !== client.kind || p.clientRef !== client.id) return settle({ status: "failed", reason: "wrong_client" });
          const leads = (Array.isArray(p.leads) ? p.leads : []).map(leadOf).filter((lead): lead is CrmClientLead => lead !== null);
          settle({ status: "read", leads, nextCursor: str(p.nextCursor) });
        },
      });
      Promise.resolve()
        .then(() => ctx.events.emit(CLIENT_LEADS_EVENTS.requested as never, companyId, { requestId, clientKind: client.kind, clientRef: client.id, limit: LEADS_PAGE, ...(cursor ? { cursor } : {}) }))
        .catch((error) => settle({ status: "failed", reason: "emit_failed", hint: error instanceof Error ? error.message : String(error) }));
    });
  };
}

/** Whether a lead may be ticked, and which of its channels a copied row carries. */
export function pickability(lead: CrmClientLead): PickableLead {
  const email = Boolean(lead.email && lead.consent.email?.active);
  const sms = Boolean(lead.phone && normalizePhone(lead.phone) && lead.consent.sms?.active);
  const blocked: LeadBlock | null = !lead.reachable ? "not_reachable"
    : email || sms ? null
    : !lead.consent.email && !lead.consent.sms ? "no_consent"
    : "consent_inactive";
  return { leadId: lead.leadId, name: lead.name, email: lead.email, phone: lead.phone, handle: lead.handle, source: lead.source, pickable: blocked === null, blocked, channels: { email, sms } };
}

/** A failed or missing CRM answer, as the person reads it. */
export function leadsFailureText(page: Exclude<ClientLeadsPage, { status: "read" }>): string {
  if (page.status === "no_ack") return "The CRM did not answer. Check that the CRM module is on (version 0.63.0 or later) and try again.";
  if (page.reason === "no_client") return "This client is not in the CRM of this company.";
  return `The CRM could not read the client's leads (${page.reason})${page.hint ? `: ${page.hint}` : ""}`;
}

/** The CRM erased a person: delete every list row copied from those leads. Idempotent (the CRM re-sends for a day). */
export async function onClientLeadsErased(ctx: PluginContext, event: PluginEvent): Promise<number> {
  const companyId = event.companyId;
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  const ids = Array.isArray(payload.leadIds) ? [...new Set(payload.leadIds.filter((id): id is string => typeof id === "string" && id.trim() !== ""))] : [];
  if (!companyId || ids.length === 0) return 0;
  const res = await ctx.db.execute(
    `DELETE FROM ${table(ctx, "audience_members")} WHERE company_id = $1 AND crm_lead_id = ANY(${textArrayParam(2)})`,
    [companyId, JSON.stringify(ids)],
  );
  const removed = res.rowCount ?? 0;
  if (removed) ctx.logger.info("CRM erased client leads: copied list rows deleted", { companyId, key: payload.key, removed });
  return removed;
}
