/**
 * The local copy of `contact.suppressed` (addresses, and whole domains from kit 0.42.2) (plan 5.1, section 14 note 2b): Campaigns, the CRM and the Mailbox announce
 * opt-outs and bounces, and Prospecting keeps every one, for every sender key, so the filter (W1-18) runs locally.
 *
 * Listening needs no allow-list; the host stamps the emitter into the event type and the company into the event, so
 * each row is stored under `event.companyId` only (W1-02 condition 2). Delivery is at-most-once and Campaigns re-sends
 * only new suppressions for 72 hours, so rows from before this plugin was installed never arrive here: W1-18 also asks
 * Campaigns (`CAMPAIGNS_ROUTE_EVENTS.suppressionsRequested`).
 */
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { HANDOFF_EVENTS, SUPPRESSION_SOURCES, pluginEvent, suppressionEmail } from "@partnersinbiz/pib-plugin-kit";
import { NAMESPACE } from "./namespace.js";

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

export interface SuppressionRow {
  email: string;
  senderKey: string;
  scope: "marketing" | "all";
  reason: string;
  source: string;
  at: string;
}

/** The row to keep, or null for a payload without a usable address. The source is the emitter, never the payload. */
export function suppressionRow(source: string, payload: unknown, now: Date = new Date()): SuppressionRow | null {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const raw = str(p.email);
  const email = raw ? suppressionEmail(raw) : "";
  if (!email || !email.includes("@") || email.length > 320) return null;
  const reason = (str(p.reason) ?? "manual").slice(0, 60);
  const scope = p.scope === "all" || reason === "bounced" ? "all" : "marketing";
  const at = str(p.at);
  return { email, senderKey: (str(p.senderKey) ?? "").slice(0, 200), scope, reason, source, at: at && Number.isFinite(Date.parse(at)) ? at : now.toISOString() };
}

const DOMAIN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export interface DomainSuppressionRow {
  domain: string;
  senderKey: string;
  reason: string;
  source: string;
  at: string;
}

/** A whole-domain row (kit 0.42.2: `domain` set, `email` empty), or null. A leading `@` or `.` and the case are dropped. */
export function domainSuppressionRow(source: string, payload: unknown, now: Date = new Date()): DomainSuppressionRow | null {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  if (str(p.email)) return null;
  const domain = (str(p.domain) ?? "").toLowerCase().replace(/^[@.]+/, "").replace(/\.$/, "");
  if (!DOMAIN.test(domain)) return null;
  const at = str(p.at);
  return { domain, senderKey: (str(p.senderKey) ?? "").slice(0, 200), reason: (str(p.reason) ?? "manual").slice(0, 60), source, at: at && Number.isFinite(Date.parse(at)) ? at : now.toISOString() };
}

export async function storeDomainSuppression(ctx: PluginContext, companyId: string, row: DomainSuppressionRow): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${NAMESPACE}.suppressed_domains (company_id, domain, sender_key, reason, source, suppressed_at)
     VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
     ON CONFLICT (company_id, domain, sender_key) DO NOTHING`,
    [companyId, row.domain, row.senderKey, row.reason, row.source, row.at],
  );
}

export async function storeSuppression(ctx: PluginContext, companyId: string, row: SuppressionRow): Promise<void> {
  // A later announcement for the same key never loosens: `all` wins over `marketing`.
  await ctx.db.execute(
    `INSERT INTO ${NAMESPACE}.suppressed_addresses (company_id, email, sender_key, scope, reason, source, suppressed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)
     ON CONFLICT (company_id, email, sender_key) DO UPDATE
       SET scope = CASE WHEN ${NAMESPACE}.suppressed_addresses.scope = 'all' THEN 'all' ELSE EXCLUDED.scope END`,
    [companyId, row.email, row.senderKey, row.scope, row.reason, row.source, row.at],
  );
}

export function registerSuppressionCopy(ctx: PluginContext): void {
  for (const source of SUPPRESSION_SOURCES) {
    ctx.events.on(pluginEvent(source, HANDOFF_EVENTS.contactSuppressed), async (event: PluginEvent) => {
      if (!event.companyId) return;
      const row = suppressionRow(source, event.payload);
      const domainRow = row ? null : domainSuppressionRow(source, event.payload);
      if (!row && !domainRow) return;
      try {
        if (row) await storeSuppression(ctx, event.companyId, row);
        else if (domainRow) await storeDomainSuppression(ctx, event.companyId, domainRow);
      } catch (error) {
        ctx.logger.error("Prospecting could not store a suppression", { source, error: error instanceof Error ? error.message : String(error) });
      }
    });
  }
}
