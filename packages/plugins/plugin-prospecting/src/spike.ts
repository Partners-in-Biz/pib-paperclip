/**
 * SPIKE W1-02 (PAR-20817, never merged): the smallest `partnersinbiz.prospecting` that answers plan PAR-20807 4.1 C.
 * Not a package yet (W1-11 makes it one): it imports the kit by path so the server spike test can load it.
 *
 * - (a) page action `prospecting.leads`: the candidates, each with `inCrm` (from the CRM projection) and `suppressed`
 *   (from Campaigns' `contact.suppressed`). A Campaigns page runs it over the host's plugin-action route.
 * - (b) `proposeCampaign`: request/reply to Campaigns (`campaign.draft.requested`), and `checkSuppressed`
 *   (`suppressions.check.requested`) for addresses suppressed before this plugin was installed.
 * - (c) `registerCrmProjection` (companies + contacts) and a receiver for `contact.suppressed` from every
 *   `SUPPRESSION_SOURCES` plugin (Campaigns, CRM, Mailbox).
 */
import { randomUUID } from "node:crypto";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import {
  CAMPAIGNS_ROUTE_EVENTS,
  HANDOFF_EVENTS,
  PIB_PLUGINS,
  SUPPRESSION_SOURCES,
  pluginEvent,
  registerCrmProjection,
} from "../../pib-plugin-kit/src/index.js";

export const PLUGIN_ID = PIB_PLUGINS.prospecting;

/** What W1-11's manifest needs for this much (the stub has no worker entry). */
export const SPIKE_CAPABILITIES = ["events.subscribe", "events.emit", "ui.action.register", "database.namespace.migrate", "database.namespace.read", "database.namespace.write"] as const;

/** The spike schema: the kit projection tables plus the candidate and suppression copies. */
export function spikeSchemaSql(ns: string): string[] {
  return [
    `CREATE SCHEMA IF NOT EXISTS ${ns}`,
    `CREATE TABLE IF NOT EXISTS ${ns}.crm_companies (id text PRIMARY KEY, company_id text NOT NULL, name text NOT NULL, domain text, lifecycle text, updated_at timestamptz NOT NULL, deleted boolean NOT NULL DEFAULT false)`,
    `CREATE TABLE IF NOT EXISTS ${ns}.crm_contacts (id text PRIMARY KEY, company_id text NOT NULL, name text NOT NULL, emails text[] NOT NULL DEFAULT '{}', phones text[] NOT NULL DEFAULT '{}', lifecycle text, tags text[] NOT NULL DEFAULT '{}', account_ids text[] NOT NULL DEFAULT '{}', updated_at timestamptz NOT NULL, deleted boolean NOT NULL DEFAULT false)`,
    `CREATE TABLE IF NOT EXISTS ${ns}.candidates (id text PRIMARY KEY, company_id text NOT NULL, name text NOT NULL, email text NOT NULL, domain text)`,
    `CREATE TABLE IF NOT EXISTS ${ns}.suppressions (company_id text NOT NULL, email text NOT NULL, sender_key text NOT NULL DEFAULT '', source text NOT NULL, reason text NOT NULL, PRIMARY KEY (company_id, email, sender_key))`,
  ];
}

type Pending = Map<string, { companyId: string; resolve: (v: { ok: boolean; payload: Record<string, unknown> }) => void }>;

export function registerProspectingSpike(ctx: PluginContext, namespace: string) {
  // (c) the CRM projection, exactly as Campaigns registers it (worker.ts:241), companies + contacts only.
  registerCrmProjection(ctx, namespace, { companies: true, contacts: true });

  // (c) Campaigns, the CRM and the Mailbox announce opt-outs and bounces; nobody allow-lists the listener.
  for (const source of SUPPRESSION_SOURCES) {
    ctx.events.on(pluginEvent(source, HANDOFF_EVENTS.contactSuppressed), async (event: PluginEvent) => {
      const p = (event.payload ?? {}) as Record<string, unknown>;
      const email = typeof p.email === "string" ? p.email.trim().toLowerCase() : "";
      if (!event.companyId || !email) return;
      await ctx.db.execute(
        `INSERT INTO ${namespace}.suppressions (company_id, email, sender_key, source, reason) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (company_id, email, sender_key) DO NOTHING`,
        [event.companyId, email, typeof p.senderKey === "string" ? p.senderKey : "", source, String(p.reason ?? "manual")],
      );
      ctx.logger.info("prospecting: contact.suppressed stored", { from: source, email });
    });
  }

  // (b) Campaigns' replies, matched by requestId and the host-set company.
  const pending: Pending = new Map();
  const answer = (name: string, ok: boolean) =>
    ctx.events.on(pluginEvent(PIB_PLUGINS.campaigns, name), async (event: PluginEvent) => {
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      const entry = typeof payload.requestId === "string" ? pending.get(payload.requestId) : undefined;
      if (!entry || entry.companyId !== event.companyId) return;
      pending.delete(payload.requestId as string);
      entry.resolve({ ok, payload });
    });
  answer(CAMPAIGNS_ROUTE_EVENTS.draftCreated, true);
  answer(CAMPAIGNS_ROUTE_EVENTS.draftFailed, false);
  answer(CAMPAIGNS_ROUTE_EVENTS.suppressionsRead, true);

  const ask = (name: string, companyId: string, body: Record<string, unknown>, timeoutMs: number) =>
    new Promise<{ ok: boolean; payload: Record<string, unknown> } | { ok: false; payload: { reason: "no_ack" } }>((resolve) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => {
        pending.delete(requestId);
        resolve({ ok: false, payload: { reason: "no_ack" } });
      }, timeoutMs);
      pending.set(requestId, { companyId, resolve: (v) => { clearTimeout(timer); resolve(v); } });
      void ctx.events.emit(name, companyId, { ...body, requestId });
    });

  // (a) the page action a Campaigns page runs.
  ctx.actions.register("prospecting.leads", async (_params, context) => {
    const companyId = (context as { companyId?: string | null }).companyId;
    if (!companyId) return { ok: false, error: "companyId is required" };
    const rows = await ctx.db.query<{ id: string; name: string; email: string; in_crm: boolean; suppressed: boolean }>(
      `SELECT c.id, c.name, c.email,
              EXISTS (SELECT 1 FROM ${namespace}.crm_contacts k WHERE k.company_id = c.company_id AND NOT k.deleted AND c.email = ANY(k.emails)) AS in_crm,
              EXISTS (SELECT 1 FROM ${namespace}.suppressions s WHERE s.company_id = c.company_id AND s.email = c.email) AS suppressed
         FROM ${namespace}.candidates c WHERE c.company_id = $1 ORDER BY c.id`,
      [companyId],
    );
    return { leads: rows.map((r) => ({ id: r.id, name: r.name, email: r.email, inCrm: r.in_crm, suppressed: r.suppressed })) };
  });

  return {
    proposeCampaign: (companyId: string, input: { name: string; icpId?: string | null }, timeoutMs = 5_000) =>
      ask(CAMPAIGNS_ROUTE_EVENTS.draftRequested, companyId, { name: input.name, icpId: input.icpId ?? null }, timeoutMs),
    checkSuppressed: (companyId: string, emails: string[], senderKey = "own", timeoutMs = 5_000) =>
      ask(CAMPAIGNS_ROUTE_EVENTS.suppressionsRequested, companyId, { emails, senderKey }, timeoutMs),
  };
}
