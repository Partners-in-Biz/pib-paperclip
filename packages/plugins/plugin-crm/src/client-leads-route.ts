/**
 * A client's leads for Campaigns (PAR-9246, plan PAR-9192 rev 2 section 5.5): an event request/reply through
 * `registerProducerRoute`, so only `partnersinbiz.campaigns` is heard and the company is the host-set one, never the
 * payload's. The client in the payload must be a company or contact of that company; a ref from another company is
 * `no_client`. Leads stay in the CRM (`client_leads`, POPIA): Campaigns gets one page at a time, without the message.
 *
 * Each lead carries the consent on file for THAT client's list (`senderKeyOf` the client) from `consent_records`, per
 * channel. A lead with only a social handle (no email, no phone) is `reachable: false`: nothing can be sent to it.
 *
 * When the CRM erases a person, it announces the client leads that went with `client-lead.erased` (`leadIds` are the
 * lead keys, the id Campaigns keeps as `crm_lead_id`), as a hand-off: recorded and re-sent hourly for a day.
 *
 * Contract (Campaigns listens on `plugin.partnersinbiz.crm.<name>`):
 * - `client-leads.requested` { requestId, clientKind, clientRef, limit? (1-200, default 100), cursor? }
 * - `client-leads.read` { requestId, clientKind, clientRef, sender, leads: ClientLeadForCampaign[], nextCursor }
 * - `client-leads.failed` { requestId, reason: invalid_input | no_client | failed, hint? }
 * - `client-lead.erased` { key, leadIds }
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { consentSubjectKey, PIB_PLUGINS, senderKeyOf } from "@partnersinbiz/pib-plugin-kit";
import { getAccount, getContact } from "./db.js";
import { registerProducerRoute } from "./drive/producer-route.js";
import { sendHandoff } from "./handoffs.js";
import { consentsForSubjects, type ConsentRow } from "./lead-store.js";
import type { ClientKind } from "./refs.js";
import { clientLeadsPage, type ClientLead } from "./store.js";

export const CLIENT_LEADS_EVENTS = {
  requested: "client-leads.requested",
  read: "client-leads.read",
  failed: "client-leads.failed",
  erased: "client-lead.erased",
} as const;

/** The only plugin that may read a client's leads. */
export const CLIENT_LEADS_READERS: readonly string[] = [PIB_PLUGINS.campaigns];

export interface ConsentView {
  granted: boolean;
  basis: string;
  source: string;
  recordedAt: string;
  expiresAt: string | null;
  /** Granted and not expired. */
  active: boolean;
}

export interface ClientLeadForCampaign {
  /** The lead key: Campaigns keeps it as `crm_lead_id` and deletes by it on `client-lead.erased`. */
  leadId: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  handle: string | null;
  platform: string | null;
  source: string;
  capturedAt: string | null;
  /** False when there is no email and no phone (a social handle only): nothing can be sent to it. */
  reachable: boolean;
  unreachableReason: "social_only" | "no_contact" | null;
  /** Consent on file for this client's list, per channel; null when none is recorded. */
  consent: { email: ConsentView | null; sms: ConsentView | null };
}

export interface ClientLeadsDeps {
  /** True when the client is a company or contact of this company. */
  clientInCompany: (ctx: PluginContext, companyId: string, kind: ClientKind, ref: string) => Promise<boolean>;
  readLeads: typeof clientLeadsPage;
  readConsent: typeof consentsForSubjects;
}

const REF = /^[A-Za-z0-9_-]{1,128}$/;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
const ERASED_BATCH = 200;
const PURPOSES = ["marketing_email", "marketing_sms"] as const;

async function clientInCompany(ctx: PluginContext, companyId: string, kind: ClientKind, ref: string): Promise<boolean> {
  const row = kind === "company" ? await getAccount(ctx, ref) : await getContact(ctx, ref);
  return Boolean(row && row.companyId === companyId);
}

const DEFAULT_DEPS: ClientLeadsDeps = { clientInCompany, readLeads: clientLeadsPage, readConsent: consentsForSubjects };

export function encodeCursor(lead: Pick<ClientLead, "capturedAt" | "key">): string | null {
  return lead.capturedAt ? Buffer.from(JSON.stringify([lead.capturedAt, lead.key])).toString("base64url") : null;
}

export function decodeCursor(cursor: string): { capturedAt: string; key: string } | null {
  if (cursor.length > 1024) return null;
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [capturedAt, key] = value;
    if (typeof capturedAt !== "string" || !Number.isFinite(Date.parse(capturedAt)) || typeof key !== "string" || !key) return null;
    return { capturedAt, key };
  } catch {
    return null;
  }
}

function view(row: ConsentRow | undefined, now: number): ConsentView | null {
  if (!row) return null;
  const expired = row.expiresAt ? Date.parse(row.expiresAt) <= now : false;
  return { granted: row.granted, basis: row.basis, source: row.source, recordedAt: row.recordedAt, expiresAt: row.expiresAt, active: row.granted && !expired };
}

/** The leads of one page with their consent for `senderKey`. */
export function leadsForCampaign(leads: readonly ClientLead[], consent: readonly ConsentRow[], now = Date.now()): ClientLeadForCampaign[] {
  const bySubject = new Map(consent.map((row) => [`${row.subjectKey}|${row.purpose}`, row]));
  return leads.map((lead) => {
    const email = lead.email?.trim() || null;
    const phone = lead.phone?.trim() || null;
    const emailKey = email ? consentSubjectKey({ email }) : null;
    const phoneKey = phone ? consentSubjectKey({ phone }) : null;
    const pick = (subject: string | null, purpose: string) => (subject ? bySubject.get(`${subject}|${purpose}`) : undefined);
    const reachable = Boolean(email || phone);
    return {
      leadId: lead.key,
      name: lead.name,
      email,
      phone,
      handle: lead.handle,
      platform: lead.platform,
      source: lead.source,
      capturedAt: lead.capturedAt,
      reachable,
      unreachableReason: reachable ? null : lead.handle ? "social_only" : "no_contact",
      consent: {
        email: view(pick(emailKey, "marketing_email"), now),
        sms: view(pick(phoneKey, "marketing_sms") ?? pick(emailKey, "marketing_sms"), now),
      },
    };
  });
}

function subjectKeysOf(leads: readonly ClientLead[]): string[] {
  const keys: string[] = [];
  for (const lead of leads) {
    if (lead.email) keys.push(consentSubjectKey({ email: lead.email }) ?? "");
    if (lead.phone) keys.push(consentSubjectKey({ phone: lead.phone }) ?? "");
  }
  return keys.filter(Boolean);
}

export function registerClientLeadsRoute(ctx: Pick<PluginContext, "events" | "logger">, deps: ClientLeadsDeps = DEFAULT_DEPS, readers: readonly string[] = CLIENT_LEADS_READERS): void {
  registerProducerRoute(
    ctx,
    CLIENT_LEADS_EVENTS.requested,
    async ({ producer, companyId, requestId, payload, reply }) => {
      const kind = payload.clientKind;
      const ref = payload.clientRef;
      const limit = payload.limit === undefined ? DEFAULT_LIMIT : payload.limit;
      const after = typeof payload.cursor === "string" && payload.cursor ? decodeCursor(payload.cursor) : null;
      const badCursor = payload.cursor !== undefined && payload.cursor !== null && payload.cursor !== "" && !after;
      if ((kind !== "company" && kind !== "contact") || typeof ref !== "string" || !REF.test(ref) || typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT || badCursor) {
        await reply(CLIENT_LEADS_EVENTS.failed, { reason: "invalid_input" });
        return;
      }
      try {
        const pluginCtx = ctx as PluginContext;
        if (!(await deps.clientInCompany(pluginCtx, companyId, kind, ref))) {
          await reply(CLIENT_LEADS_EVENTS.failed, { reason: "no_client", hint: "That client is not a company or contact in this company's CRM." });
          return;
        }
        const leads = await deps.readLeads(pluginCtx, companyId, kind, ref, limit, after);
        const sender = senderKeyOf({ clientKind: kind, clientRef: ref });
        const consent = await deps.readConsent(pluginCtx, companyId, sender, subjectKeysOf(leads), PURPOSES);
        const last = leads[leads.length - 1];
        await reply(CLIENT_LEADS_EVENTS.read, {
          clientKind: kind,
          clientRef: ref,
          sender,
          leads: leadsForCampaign(leads, consent),
          nextCursor: last && leads.length === limit ? encodeCursor(last) : null,
        });
      } catch (e) {
        ctx.logger.info("Client leads request failed", { requestId, producer, error: e instanceof Error ? e.message : String(e) });
        await reply(CLIENT_LEADS_EVENTS.failed, { reason: "failed" }).catch(() => undefined);
      }
    },
    readers,
  );
}

/** Announces client leads an erasure removed, so Campaigns deletes the rows it copied from them. Returns the events sent. */
export async function announceClientLeadsErased(ctx: PluginContext, companyId: string, leadIds: readonly string[]): Promise<number> {
  const ids = [...new Set(leadIds.filter((id) => typeof id === "string" && id))];
  let sent = 0;
  for (let at = 0; at < ids.length; at += ERASED_BATCH) {
    const batch = ids.slice(at, at + ERASED_BATCH);
    if (await sendHandoff(ctx, companyId, CLIENT_LEADS_EVENTS.erased, { key: `client-lead.erased:${randomUUID()}`, leadIds: batch })) sent += 1;
  }
  return sent;
}
