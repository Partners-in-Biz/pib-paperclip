/**
 * One do-not-email list across the CRM, Campaigns and the Mailbox, kept per sender.
 *
 * - Campaigns keeps its own table (`suppressions`) and never enrolls, emails
 *   or opens a step issue for an address that is on it for the campaign's sender.
 * - A list belongs to a sender: `own` (PiB's own marketing), `company:<id>` or
 *   `contact:<id>` (a client's). Unsubscribing from one client's list does not
 *   silence PiB or another client (kit `suppressionBlocks`). A hard bounce is per
 *   address: it stops every sender. A row from before 0.6, or an event with no
 *   `senderKey`, has an empty sender and stays on every list: nobody who opted out
 *   is emailed because a sender was unknown.
 * - A campaign reply or link that unsubscribes emits `contact.suppressed` with the
 *   sender. The CRM and the Mailbox store it too.
 * - `contact.suppressed` from the CRM and the Mailbox lands in the same table and
 *   stops the contact's running campaigns of that sender at once; an open step issue
 *   is cancelled with a note.
 * - Events are at-most-once, so the hourly job re-announces what Campaigns
 *   found in the last 3 days (receivers upsert by address and sender).
 */
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import {
  HANDOFF_EVENTS,
  pluginEvent,
  suppressionEmail,
  suppressionKey,
  suppressionScope,
  SUPPRESSION_SOURCES,
  type ContactSuppressed,
  type SuppressionReason,
} from "@partnersinbiz/pib-plugin-kit";
import {
  addSuppressedDomain,
  addSuppression,
  ownSuppressedDomainsSince,
  ownSuppressionsSince,
  removeSuppressedDomain,
  stopEnrollmentsForSender,
  suppressedDomainRows,
  type SuppressedDomain,
} from "./db.js";
import { campaignSuppressionReason, kitSuppressionReason, SUPPRESSION_REASON_LABELS, type CampaignSuppressionReason } from "./domain.js";
import { PLUGIN_ID } from "./namespace.js";
import { recipientsByEmail } from "./recipient.js";

export const REANNOUNCE_HOURS = 72;
const KIT_REASONS: SuppressionReason[] = ["unsubscribed", "bounced", "complained", "manual"];
const EMAIL_RE = /^[^\s@<>(),;:"[\]\\]+@[^\s@<>(),;:"[\]\\]+\.[^\s@<>(),;:"[\]\\]+$/;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The events Campaigns listens to: every other plugin that suppresses addresses. */
export function suppressionEvents(): string[] {
  return SUPPRESSION_SOURCES.filter((source) => source !== PLUGIN_ID).map((source) => pluginEvent(source, HANDOFF_EVENTS.contactSuppressed));
}

/** A valid `contact.suppressed` payload, or null. */
export function asContactSuppressed(payload: unknown, sender: string | null): ContactSuppressed | null {
  if (!payload || typeof payload !== "object") return null;
  const body = payload as Record<string, unknown>;
  const email = typeof body.email === "string" ? suppressionEmail(body.email) : "";
  if (!email || email.length > 320 || !EMAIL_RE.test(email)) return null;
  const reason = KIT_REASONS.includes(body.reason as SuppressionReason) ? (body.reason as SuppressionReason) : null;
  if (!reason) return null;
  const scope = body.scope === "all" || body.scope === "marketing" ? body.scope : suppressionScope(reason);
  return {
    key: typeof body.key === "string" && body.key ? body.key : `suppress:${email}:${reason}`,
    email,
    reason,
    scope,
    source: typeof body.source === "string" && body.source ? body.source : sender ?? "unknown",
    clientKind: body.clientKind === "company" || body.clientKind === "contact" ? body.clientKind : null,
    clientRef: typeof body.clientRef === "string" ? body.clientRef : null,
    senderKey: typeof body.senderKey === "string" && body.senderKey.trim() ? body.senderKey.trim() : null,
    at: typeof body.at === "string" ? body.at : new Date().toISOString(),
  };
}

/** `plugin.partnersinbiz.crm.contact.suppressed` → `partnersinbiz.crm`. */
function senderOf(eventType: string): string | null {
  const suffix = `.${HANDOFF_EVENTS.contactSuppressed}`;
  return eventType.startsWith("plugin.") && eventType.endsWith(suffix) ? eventType.slice("plugin.".length, -suffix.length) : null;
}

export interface SuppressOutcome {
  created: boolean;
  stoppedContacts: number;
  cancelledIssues: number;
}

/**
 * Adds the address to the list for a sender, stops the running campaigns of that
 * sender for the contacts that use it (every sender's when the opt-out is for all
 * mail or has no sender), and cancels their open step issues with a note, so
 * nobody emails them by hand either. `senderKey` is empty for every sender.
 */
export async function suppressAddress(
  ctx: PluginContext,
  input: { companyId: string; email: string; reason: CampaignSuppressionReason; scope: "marketing" | "all"; source: string; senderKey: string; contactId?: string | null; campaignId?: string | null },
): Promise<SuppressOutcome> {
  const email = suppressionEmail(input.email);
  const created = await addSuppression(ctx, {
    companyId: input.companyId,
    email,
    reason: input.reason,
    scope: input.scope,
    source: input.source,
    contactId: input.contactId ?? null,
    campaignId: input.campaignId ?? null,
    senderKey: input.senderKey,
  });
  const contactIds = new Set<string>(input.contactId ? [input.contactId] : []);
  for (const person of await recipientsByEmail(ctx, input.companyId, email)) contactIds.add(person.id);
  let cancelledIssues = 0;
  for (const contactId of contactIds) {
    const stopped = await stopEnrollmentsForSender(ctx, input.companyId, contactId, input.scope === "all" ? "" : input.senderKey);
    for (const row of stopped) {
      if (row.open_issue_id && (await cancelStepIssue(ctx, input.companyId, row.open_issue_id, email, input.reason))) cancelledIssues += 1;
    }
  }
  return { created, stoppedContacts: contactIds.size, cancelledIssues };
}

export async function cancelStepIssue(ctx: PluginContext, companyId: string, issueId: string, who: string, reason: CampaignSuppressionReason | "stopped"): Promise<boolean> {
  try {
    const issue = await ctx.issues.get(issueId, companyId);
    if (!issue || issue.status === "done" || issue.status === "cancelled") return false;
    await ctx.issues.update(issueId, { status: "cancelled" }, companyId);
    const why = reason === "stopped" ? "opted out" : SUPPRESSION_REASON_LABELS[reason];
    await ctx.issues.createComment(
      issueId,
      `Do not send this. ${who} ${why}, so every campaign for this contact stopped (POPIA). Nothing else to do here.`,
      companyId,
    );
    return true;
  } catch (error) {
    ctx.logger.info("Could not cancel the step issue of a suppressed contact", { issueId, error: message(error) });
    return false;
  }
}

/** Tells the CRM and the Mailbox. Never throws. */
export async function announceSuppression(ctx: PluginContext, companyId: string, payload: ContactSuppressed): Promise<boolean> {
  try {
    await ctx.events.emit(HANDOFF_EVENTS.contactSuppressed, companyId, payload as unknown as Record<string, unknown>);
    return true;
  } catch (error) {
    ctx.logger.info("contact.suppressed emit failed; the hourly job announces it again", { error: message(error) });
    return false;
  }
}

export function suppressionPayload(input: {
  email: string;
  reason: CampaignSuppressionReason;
  scope: "marketing" | "all";
  clientKind?: "company" | "contact" | null;
  clientRef?: string | null;
  /** Whose list; empty or absent is every sender. */
  senderKey?: string | null;
  at?: string;
}): ContactSuppressed {
  const email = suppressionEmail(input.email);
  const reason = kitSuppressionReason(input.reason);
  const senderKey = input.senderKey?.trim() || null;
  return {
    key: senderKey ? suppressionKey(email, reason, senderKey) : suppressionKey(email, reason),
    email,
    reason,
    scope: input.scope,
    source: PLUGIN_ID,
    clientKind: input.clientKind ?? null,
    clientRef: input.clientRef ?? null,
    ...(senderKey ? { senderKey } : {}),
    at: input.at ?? new Date().toISOString(),
  };
}

/** `contact.suppressed` from the CRM or the Mailbox. */
export async function onContactSuppressed(ctx: PluginContext, event: PluginEvent): Promise<void> {
  const companyId = event.companyId;
  const payload = asContactSuppressed(event.payload, senderOf(String(event.eventType)));
  if (!companyId || !payload) return;
  try {
    await suppressAddress(ctx, {
      companyId,
      email: payload.email,
      reason: campaignSuppressionReason(payload.reason),
      scope: payload.scope,
      source: payload.source,
      // No sender on the event: it stays on every list.
      senderKey: payload.senderKey ?? "",
    });
  } catch (error) {
    ctx.logger.error("Campaign suppression failed", { error: message(error) });
  }
}

/** Hourly: announce again what Campaigns suppressed in the last 3 days. */
export async function reannounceSuppressions(ctx: PluginContext, now = Date.now()): Promise<number> {
  const since = new Date(now - REANNOUNCE_HOURS * 3_600_000).toISOString();
  let sent = 0;
  for (const row of await ownSuppressionsSince(ctx, PLUGIN_ID, since)) {
    // Only unsubscribes are announced: the Mailbox itself decides which bounces are hard.
    if (row.reason !== "unsubscribe") continue;
    const at = row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at ?? new Date(now).toISOString());
    if (await announceSuppression(ctx, row.company_id, suppressionPayload({ email: row.email, reason: row.reason, scope: row.scope, senderKey: row.sender_key ?? "", at }))) sent += 1;
  }
  return sent;
}

// Domain rows (W1-09, plan PAR-20807 rev 3, M15 and B3): a whole domain never gets cold or marketing email, before a lead exists.

const FREE_MAIL = new Set(["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com", "icloud.com", "me.com", "proton.me", "protonmail.com", "aol.com", "gmx.com", "mweb.co.za", "telkomsa.net"]);
const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** `https://www.AHSLaw.co.za/x`, `@ahslaw.co.za` or `ahslaw.co.za` become `ahslaw.co.za`; null when it is not a domain. */
export function normalizeDomain(input: unknown): string | null {
  if (typeof input !== "string") return null;
  let value = input.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^[^@/]*@/, "");
  value = value.split(/[/?#:]/)[0]!.replace(/^www\./, "").replace(/\.$/, "");
  return DOMAIN_RE.test(value) ? value : null;
}

/** True when `host` is the suppressed domain or one of its subdomains. */
export function domainCovers(suppressed: string, host: string): boolean {
  return host === suppressed || host.endsWith(`.${suppressed}`);
}

/** The domain of an address, lower case; null when it has none. */
export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  return at > 0 && at < email.length - 1 ? email.slice(at + 1).trim().toLowerCase() : null;
}

/** Whether any of `hosts` falls under a suppressed domain; returns the row's domain, or null. */
export function matchSuppressedDomain(rows: readonly Pick<SuppressedDomain, "domain">[], hosts: readonly string[]): string | null {
  for (const row of rows) if (hosts.some((host) => domainCovers(row.domain, host))) return row.domain;
  return null;
}

export function domainSuppressionPayload(row: { domain: string; reason?: string; senderKey?: string | null; at?: string }): ContactSuppressed {
  const senderKey = row.senderKey?.trim() || null;
  return {
    key: `suppress-domain:${row.domain}:${senderKey ?? "all"}`,
    email: "",
    domain: row.domain,
    reason: "manual",
    scope: "marketing",
    source: PLUGIN_ID,
    clientKind: null,
    clientRef: null,
    ...(senderKey ? { senderKey } : {}),
    at: row.at ?? new Date().toISOString(),
  };
}

export interface SuppressDomainResult {
  domain: string;
  sender: string;
  added: boolean;
  announced: boolean;
}

/** Adds a domain row (an agent may). Idempotent. `senderKey` empty is every sender. The event carries the domain so Prospecting's copy sees it. */
export async function suppressDomain(ctx: PluginContext, input: { companyId: string; domain: unknown; reason?: unknown; senderKey: string; actor: string | null }): Promise<SuppressDomainResult> {
  const domain = normalizeDomain(input.domain);
  if (!domain) throw new Error("domain must be a domain such as ahslaw.co.za");
  if (FREE_MAIL.has(domain)) throw new Error(`${domain} is a free mail domain: suppress the addresses (suppress-address), not the whole domain.`);
  const reason = typeof input.reason === "string" && input.reason.trim() ? input.reason.trim().slice(0, 200) : "manual";
  const added = await addSuppressedDomain(ctx, { companyId: input.companyId, domain, senderKey: input.senderKey, reason, source: PLUGIN_ID, createdBy: input.actor });
  const announced = await announceSuppression(ctx, input.companyId, domainSuppressionPayload({ domain, senderKey: input.senderKey }));
  return { domain, sender: input.senderKey || "every sender", added, announced };
}

/** Takes a row off. Who may is the caller's check (owner only). */
export async function unsuppressDomain(ctx: PluginContext, input: { companyId: string; domain: unknown; senderKey: string }): Promise<{ domain: string; sender: string; removed: boolean }> {
  const domain = normalizeDomain(input.domain);
  if (!domain) throw new Error("domain must be a domain such as ahslaw.co.za");
  return { domain, sender: input.senderKey || "every sender", removed: await removeSuppressedDomain(ctx, input.companyId, domain, input.senderKey) };
}

/** Hourly: announce again the domain rows made in the last 3 days (events are at-most-once). */
export async function reannounceSuppressedDomains(ctx: PluginContext, now = Date.now()): Promise<number> {
  const since = new Date(now - REANNOUNCE_HOURS * 3_600_000).toISOString();
  let sent = 0;
  for (const row of await ownSuppressedDomainsSince(ctx, PLUGIN_ID, since)) {
    if (await announceSuppression(ctx, row.companyId, domainSuppressionPayload({ domain: row.domain, senderKey: row.senderKey, at: row.createdAt ?? undefined }))) sent += 1;
  }
  return sent;
}
