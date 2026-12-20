/**
 * The review gate's data (W1-20, plan PAR-20807 rev 3, section 5.2 step 4; S7). The Campaigns Leads tab reads and acts
 * through three Prospecting actions (`prospecting.leads-list`, `-reject`, `-accept`); this file is what they run.
 *
 * - **A rejected row never enters a tranche.** Accepting moves only rows that are `scored` right now (one UPDATE with the
 *   status in its WHERE): a `rejected`, `excluded`, `new` or already `accepted` row stays as it is, whatever ids the
 *   caller sends. A reject also tombstones the address (hash only), so the person is not sourced again (plan N2).
 * - **Fit never authorises (S7).** Accepting runs the deterministic chain again on the chosen rows (tombstone, suppression,
 *   client, country, entity type, dedupe) and only those that still pass move on. A read that fails holds the row back.
 * - **Everything scraped is data.** The list returns plain strings; the Campaigns tab renders them as React text nodes.
 *   Nothing here builds markup.
 * - Nothing is bought, sent or written to the CRM: accepted is a status on a candidate row.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { textArrayParam } from "@partnersinbiz/pib-plugin-kit";
import { rowTombstone } from "./erase.js";
import { judgeCandidate, readFilterFacts, type FilterCandidate, type FilterReason } from "./filter.js";
import { getIcp } from "./icps.js";
import { NAMESPACE } from "./namespace.js";

export class LeadsError extends Error {}

export const LEAD_STATUSES = ["scored", "accepted", "rejected"] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];
export const MAX_LEADS_PAGE = 100;
export const MAX_LEAD_IDS = 500;

export interface LeadScore { criterion: string; score: number; reason: string }
export interface LeadView {
  id: string;
  personName: string | null;
  title: string | null;
  /** Null for a native row whose email is not found yet (migration 003). */
  email: string | null;
  emailStatus: string;
  orgName: string | null;
  orgDomain: string | null;
  orgSize: string | null;
  industry: string | null;
  country: string | null;
  entityType: string;
  basis: string;
  fit: number | null;
  status: string;
  scores: LeadScore[];
  sourceUrl: string | null;
  flags: string[];
}

interface Row {
  id: string; person_name: string | null; title: string | null; email: string | null; email_status: string; org_name: string | null; org_domain: string | null;
  org_size: string | null; industry: string | null; country: string | null; entity_type: string; basis_proposed: string; fit: number | null; status: string;
  scores: unknown; provenance: unknown;
}
const COLUMNS = "id, person_name, title, email, email_status, org_name, org_domain, org_size, industry, country, entity_type, basis_proposed, fit, status, scores, provenance";

/** Plain-words flags a person should see before accepting. Pure. */
export function leadFlags(r: Pick<Row, "email_status" | "country" | "entity_type" | "basis_proposed" | "fit" | "scores"> & { email?: string | null }): string[] {
  const flags: string[] = [];
  if (r.email === null) flags.push("No email yet: it stays out of the tranche until one is found");
  else if (r.email_status === "catch_all") flags.push("Email: catch-all domain, may not reach a person");
  else if (r.email_status === "unknown") flags.push("Email: not verified");
  if (!r.country) flags.push("Country unknown");
  if (r.entity_type === "unknown") flags.push("Not known whether a company or a sole trader");
  else if (r.entity_type === "sole_trader") flags.push("Sole trader");
  if (r.basis_proposed === "consent_request") flags.push("Needs a consent request first (one message only)");
  if (r.basis_proposed === "none") flags.push("No lawful basis proposed");
  if (r.fit === null) flags.push("Not scored");
  const scores = Array.isArray(r.scores) ? (r.scores as LeadScore[]) : [];
  if (scores.some((s) => /instruction-like text/i.test(String(s?.reason ?? "")))) flags.push("Instruction-like text was removed from this lead before scoring");
  return flags;
}

const text = (v: unknown, max = 400): string | null => (typeof v === "string" && v ? v.slice(0, max) : null);

function view(r: Row): LeadView {
  const prov = r.provenance && typeof r.provenance === "object" ? (r.provenance as Record<string, unknown>) : {};
  const scores = (Array.isArray(r.scores) ? (r.scores as unknown[]) : []).slice(0, 12).map((s) => {
    const o = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
    return { criterion: text(o.criterion, 400) ?? "", score: typeof o.score === "number" ? o.score : 0, reason: text(o.reason, 800) ?? "" };
  });
  return {
    id: r.id, personName: text(r.person_name), title: text(r.title), email: r.email, emailStatus: r.email_status, orgName: text(r.org_name), orgDomain: text(r.org_domain),
    orgSize: text(r.org_size), industry: text(r.industry), country: r.country, entityType: r.entity_type, basis: r.basis_proposed, fit: r.fit, status: r.status,
    scores, sourceUrl: text(prov.url, 2000), flags: leadFlags(r),
  };
}

const ids = (input: unknown): string[] => {
  if (!Array.isArray(input)) throw new LeadsError("candidateIds must be a list");
  const list = [...new Set(input.filter((v): v is string => typeof v === "string" && v.length > 0 && v.length <= 100))];
  if (list.length === 0) throw new LeadsError("Choose at least one lead");
  if (list.length > MAX_LEAD_IDS) throw new LeadsError(`At most ${MAX_LEAD_IDS} leads at a time`);
  return list;
};

export interface LeadsPage { leads: LeadView[]; nextCursor: string | null; counts: Record<LeadStatus, number>; icp: { id: string; name: string; criteriaHash: string | null } }

/** One ICP's reviewable leads (`scored`, `accepted`, `rejected`), best fit first. `cursor` is the offset as a string. */
export async function listLeads(ctx: PluginContext, companyId: string, input: { icpId?: unknown; status?: unknown; cursor?: unknown; limit?: unknown }): Promise<LeadsPage> {
  const icp = await getIcp(ctx, companyId, String(input.icpId ?? ""));
  if (!icp) throw new LeadsError("ICP not found");
  const status = LEAD_STATUSES.includes(input.status as LeadStatus) ? (input.status as LeadStatus) : "scored";
  const offset = Math.max(0, Number.parseInt(String(input.cursor ?? "0"), 10) || 0);
  const limit = Math.min(MAX_LEADS_PAGE, Math.max(1, Number.parseInt(String(input.limit ?? "50"), 10) || 50));
  const rows = await ctx.db.query<Row>(
    `SELECT ${COLUMNS} FROM ${NAMESPACE}.candidates WHERE company_id = $1 AND icp_id = $2 AND status = $3 ORDER BY fit DESC NULLS LAST, created_at, id LIMIT ${limit + 1} OFFSET ${offset}`,
    [companyId, icp.id, status],
  );
  const counted = await ctx.db.query<{ status: string; n: number }>(
    `SELECT status, count(*)::int AS n FROM ${NAMESPACE}.candidates WHERE company_id = $1 AND icp_id = $2 AND status IN ('scored', 'accepted', 'rejected') GROUP BY status`,
    [companyId, icp.id],
  );
  const counts: Record<LeadStatus, number> = { scored: 0, accepted: 0, rejected: 0 };
  for (const c of counted) if (c.status in counts) counts[c.status as LeadStatus] = c.n;
  return { leads: rows.slice(0, limit).map(view), nextCursor: rows.length > limit ? String(offset + limit) : null, counts, icp: { id: icp.id, name: icp.name, criteriaHash: icp.criteriaHash ?? null } };
}

/** Rejects scored (or accepted) rows of this ICP and tombstones their addresses. Returns how many moved. */
export async function rejectLeads(ctx: PluginContext, companyId: string, input: { icpId?: unknown; candidateIds?: unknown }): Promise<{ rejected: number }> {
  const icp = await getIcp(ctx, companyId, String(input.icpId ?? ""));
  if (!icp) throw new LeadsError("ICP not found");
  const list = ids(input.candidateIds);
  const picked = await ctx.db.query<{ id: string; email: string | null; person_name: string | null; org_domain: string | null }>(
    `SELECT id, email, person_name, org_domain FROM ${NAMESPACE}.candidates WHERE company_id = $1 AND icp_id = $2 AND id = ANY(${textArrayParam(3)}) AND status IN ('scored', 'accepted')`,
    [companyId, icp.id, JSON.stringify(list)],
  );
  if (picked.length === 0) return { rejected: 0 };
  const done = await ctx.db.execute(
    `UPDATE ${NAMESPACE}.candidates SET status = 'rejected', updated_at = now() WHERE company_id = $1 AND id = ANY(${textArrayParam(2)}) AND status IN ('scored', 'accepted')`,
    [companyId, JSON.stringify(picked.map((r) => r.id))],
  );
  // Tombstone every picked person (hash only): the address, or with no email the name and domain (migration 003).
  // A row that moved on between the read and the write is still kept out.
  for (const r of picked) {
    const tomb = rowTombstone(r);
    if (!tomb) continue;
    await ctx.db.execute(
      `INSERT INTO ${NAMESPACE}.tombstones (company_id, kind, hash, reason) VALUES ($1, $2, $3, 'rejected') ON CONFLICT (company_id, kind, hash) DO NOTHING`,
      [companyId, tomb.kind, tomb.hash],
    );
  }
  const moved = { length: done.rowCount ?? picked.length };
  return { rejected: moved.length };
}

export interface AcceptResult { accepted: number; held: Array<{ id: string; reason: FilterReason | "not_scored" }> }

/**
 * Accepts the chosen rows as a tranche: only rows still `scored` that pass the deterministic chain again. The held list
 * says why a row did not move. Rows that failed the chain are excluded with that reason; rows not scored are untouched.
 */
export async function acceptTranche(ctx: PluginContext, companyId: string, input: { icpId?: unknown; candidateIds?: unknown }): Promise<AcceptResult> {
  const icp = await getIcp(ctx, companyId, String(input.icpId ?? ""));
  if (!icp) throw new LeadsError("ICP not found");
  const list = ids(input.candidateIds);
  const rows = await ctx.db.query<{ id: string; icp_id: string; email: string | null; person_name: string | null; org_domain: string | null; country: string | null; entity_type: string | null; created_at: string }>(
    `SELECT id, icp_id, email, person_name, org_domain, country, entity_type, created_at FROM ${NAMESPACE}.candidates
      WHERE company_id = $1 AND icp_id = $2 AND id = ANY(${textArrayParam(3)}) AND status = 'scored'`,
    [companyId, icp.id, JSON.stringify(list)],
  );
  const held: AcceptResult["held"] = list.filter((id) => !rows.some((r) => r.id === id)).map((id) => ({ id, reason: "not_scored" as const }));
  const candidates: FilterCandidate[] = rows.map((r) => ({ id: r.id, icpId: r.icp_id, email: r.email, personName: r.person_name, orgDomain: r.org_domain, country: r.country, entityType: r.entity_type, createdAt: r.created_at }));
  if (candidates.length === 0) return { accepted: 0, held };
  const facts = await readFilterFacts(ctx, companyId, icp.id, candidates);
  const pass: string[] = [];
  const out = new Map<FilterReason, string[]>();
  for (const c of candidates) {
    const outcome = judgeCandidate(c, icp, facts);
    if (outcome.keep) pass.push(c.id);
    else out.set(outcome.reason, [...(out.get(outcome.reason) ?? []), c.id]);
  }
  let accepted = 0;
  if (pass.length > 0) {
    const done = await ctx.db.execute(
      `UPDATE ${NAMESPACE}.candidates SET status = 'accepted', updated_at = now() WHERE company_id = $1 AND id = ANY(${textArrayParam(2)}) AND status = 'scored'`,
      [companyId, JSON.stringify(pass)],
    );
    accepted = done.rowCount ?? 0;
  }
  for (const [reason, group] of out) {
    held.push(...group.map((id) => ({ id, reason })));
    // A read that failed is a retry, not a verdict: leave the row scored so a person can try again.
    if (/_unavailable$/.test(reason)) continue;
    await ctx.db.execute(
      `UPDATE ${NAMESPACE}.candidates SET status = 'excluded', excluded_reason = $3, basis_proposed = 'none', updated_at = now() WHERE company_id = $1 AND id = ANY(${textArrayParam(2)}) AND status = 'scored'`,
      [companyId, JSON.stringify(group), reason],
    );
  }
  return { accepted, held };
}
