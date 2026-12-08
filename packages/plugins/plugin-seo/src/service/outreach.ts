/**
 * Ongoing listicle / citation outreach ledger & live-link verification (0.56.0).
 *
 * Scoped per sprint (own org or CRM client). Enforces the live-before-pay gate:
 * a paid placement (`quotedAmountMinor > 0`) cannot move to `paid` until
 * `verify-outreach-live` has confirmed a live link to the sprint's domain.
 */
import { randomUUID } from "node:crypto";
import * as db from "../db.js";
import { num, oneOf, reqStr, SeoError, str, type Actor, type Env, type Params } from "./common.js";
import { assertWritable, requireSprint } from "./context.js";

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
}

function normalizeHttpUrl(raw: string, field: string): { url: string; host: string } {
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) throw new SeoError(`${field} must be an http(s) URL`);
  const host = hostOf(trimmed);
  if (!host) throw new SeoError(`${field} is not a valid URL`);
  return { url: trimmed, host };
}

/** Pure HTML link verifier: finds the first `<a href>` pointing at `siteHost` (or a subdomain). */
export function findLiveLinkInHtml(html: string, siteHost: string): { found: boolean; matchedHref: string | null; inTopHalf: boolean } {
  const cleanHost = siteHost.replace(/^www\./, "").toLowerCase();
  const body = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "").replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  const hrefRe = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;
  let match: RegExpExecArray | null;
  while ((match = hrefRe.exec(body)) !== null) {
    const href = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!/^https?:\/\//i.test(href)) continue;
    const h = hostOf(href);
    if (h && (h === cleanHost || h.endsWith(`.${cleanHost}`))) {
      const inTopHalf = body.length === 0 ? true : match.index <= body.length * 0.55;
      return { found: true, matchedHref: href, inTopHalf };
    }
  }
  return { found: false, matchedHref: null, inTopHalf: false };
}

function targetView(row: db.OutreachTarget) {
  return {
    targetId: row.id,
    sprintId: row.sprintId,
    targetUrl: row.targetUrl,
    hostDomain: row.hostDomain,
    querySource: row.querySource,
    currentPosition: row.currentPosition,
    targetPosition: row.targetPosition,
    domainRating: row.domainRating,
    contactEmail: row.contactEmail,
    contactName: row.contactName,
    offerType: row.offerType,
    status: row.status,
    quotedAmountMinor: row.quotedAmountMinor,
    quotedCurrency: row.quotedCurrency,
    campaignId: row.campaignId,
    mailboxThreadId: row.mailboxThreadId,
    decideAskId: row.decideAskId,
    verifiedLiveAt: row.verifiedLiveAt,
    verifiedAnchorUrl: row.verifiedAnchorUrl,
    notes: row.notes,
    updatedAt: row.updatedAt,
  };
}

export async function addOutreachTargetTool(env: Env, companyId: string, _actor: Actor, params: Params) {
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  assertWritable(sprint);
  const { url, host } = normalizeHttpUrl(reqStr(params, "targetUrl"), "targetUrl");
  const siteHost = hostOf(sprint.siteUrl);
  if (siteHost && (host === siteHost || host.endsWith(`.${siteHost}`))) {
    throw new SeoError("Outreach target must be a third-party site, not the sprint's own domain");
  }
  const offerType = oneOf(params, "offerType", db.OUTREACH_OFFER_TYPES) ?? "editorial";
  const targetPosition = Math.min(Math.max(Math.round(num(params, "targetPosition") ?? 1), 1), 10);
  const currentPosition = num(params, "currentPosition");
  const domainRating = num(params, "domainRating");
  const id = randomUUID();
  const inserted = await db.insertOutreachTarget(env.ctx.db, {
    id,
    companyId,
    sprintId: sprint.id,
    clientKind: sprint.clientKind,
    clientRef: sprint.clientRef,
    targetUrl: url,
    hostDomain: host,
    querySource: str(params, "querySource") ?? null,
    currentPosition: currentPosition != null ? Math.round(currentPosition) : null,
    targetPosition,
    domainRating: domainRating != null ? Math.round(domainRating) : null,
    contactEmail: str(params, "contactEmail") ?? null,
    contactName: str(params, "contactName") ?? null,
    offerType,
    notes: str(params, "notes") ?? null,
  });
  const row = inserted ? await db.getOutreachTarget(env.ctx.db, companyId, id) : await db.getOutreachTargetByUrl(env.ctx.db, companyId, sprint.id, url);
  return { created: inserted, target: row ? targetView(row) : null };
}

export async function listOutreachTargetsTool(env: Env, companyId: string, params: Params) {
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  const status = oneOf(params, "status", db.OUTREACH_STATUSES) ?? undefined;
  const offerType = oneOf(params, "offerType", db.OUTREACH_OFFER_TYPES) ?? undefined;
  const rows = await db.listOutreachTargets(env.ctx.db, companyId, sprint.id, { status, offerType });
  return {
    sprintId: sprint.id,
    outreachMaxAutoUsd: sprint.outreachMaxAutoUsd,
    count: rows.length,
    targets: rows.map(targetView),
  };
}

export async function updateOutreachTargetTool(env: Env, companyId: string, _actor: Actor, params: Params) {
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  assertWritable(sprint);
  const targetId = reqStr(params, "targetId");
  const existing = await db.getOutreachTarget(env.ctx.db, companyId, targetId);
  if (!existing || existing.sprintId !== sprint.id) throw new SeoError("Outreach target not found in this sprint");

  const nextStatus = oneOf(params, "status", db.OUTREACH_STATUSES);
  const quotedMinor = num(params, "quotedAmountMinor");
  const effectiveQuoted = quotedMinor != null ? Math.round(quotedMinor) : existing.quotedAmountMinor;
  if (nextStatus === "paid" && (effectiveQuoted ?? 0) > 0 && !existing.verifiedLiveAt) {
    throw new SeoError("Cannot mark a paid placement as paid before verify-outreach-live confirms the link is live.");
  }

  const patch: Record<string, unknown> = {};
  if (nextStatus) patch.status = nextStatus;
  const offerType = oneOf(params, "offerType", db.OUTREACH_OFFER_TYPES);
  if (offerType) patch.offer_type = offerType;
  if ("contactEmail" in params) patch.contact_email = str(params, "contactEmail");
  if ("contactName" in params) patch.contact_name = str(params, "contactName");
  if ("querySource" in params) patch.query_source = str(params, "querySource");
  if ("currentPosition" in params) patch.current_position = num(params, "currentPosition") != null ? Math.round(num(params, "currentPosition")!) : null;
  if ("targetPosition" in params) patch.target_position = Math.min(Math.max(Math.round(num(params, "targetPosition") ?? 1), 1), 10);
  if ("domainRating" in params) patch.domain_rating = num(params, "domainRating") != null ? Math.round(num(params, "domainRating")!) : null;
  if (quotedMinor != null) patch.quoted_amount_minor = Math.round(quotedMinor);
  if ("quotedCurrency" in params) patch.quoted_currency = str(params, "quotedCurrency");
  if ("campaignId" in params) patch.campaign_id = str(params, "campaignId");
  if ("mailboxThreadId" in params) patch.mailbox_thread_id = str(params, "mailboxThreadId");
  if ("decideAskId" in params) patch.decide_ask_id = str(params, "decideAskId");
  if ("notes" in params) patch.notes = str(params, "notes");

  if (Object.keys(patch).length > 0) await db.updateOutreachTarget(env.ctx.db, companyId, targetId, patch);
  const updated = await db.getOutreachTarget(env.ctx.db, companyId, targetId);
  const needsOwnerMoneyApproval =
    (updated?.quotedAmountMinor ?? 0) > 0 &&
    (updated?.quotedCurrency?.toUpperCase() === "USD" ? (updated.quotedAmountMinor! / 100) > sprint.outreachMaxAutoUsd : true) &&
    !updated?.decideAskId;
  return { target: updated ? targetView(updated) : null, needsOwnerMoneyApproval };
}

export async function verifyOutreachLiveTool(env: Env, companyId: string, _actor: Actor, params: Params) {
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  assertWritable(sprint);
  const targetId = reqStr(params, "targetId");
  const existing = await db.getOutreachTarget(env.ctx.db, companyId, targetId);
  if (!existing || existing.sprintId !== sprint.id) throw new SeoError("Outreach target not found in this sprint");
  const siteHost = hostOf(sprint.siteUrl);
  if (!siteHost) throw new SeoError("Sprint siteUrl is missing a host");

  const res = await env.site(existing.targetUrl, { maxChars: 500_000 });
  const check = res.status >= 200 && res.status < 300 ? findLiveLinkInHtml(res.text, siteHost) : { found: false, matchedHref: null, inTopHalf: false };
  if (check.found) {
    const now = env.now().toISOString();
    const patch: Record<string, unknown> = {
      verified_live_at: now,
      verified_anchor_url: check.matchedHref,
    };
    if (existing.status === "agreed_pending_live" || existing.status === "pitched" || existing.status === "negotiating") {
      patch.status = "live_verified";
    }
    await db.updateOutreachTarget(env.ctx.db, companyId, targetId, patch);
  }
  const updated = await db.getOutreachTarget(env.ctx.db, companyId, targetId);
  return {
    httpStatus: res.status,
    live: check.found,
    matchedHref: check.matchedHref,
    inTopHalf: check.inTopHalf,
    target: updated ? targetView(updated) : null,
  };
}
