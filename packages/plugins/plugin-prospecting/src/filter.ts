/**
 * The filter chain (W1-18, plan PAR-20807 rev 3, section 5.2 step 2 and section 7; B3, B4, B6, S6). Only lawful,
 * non-client, non-suppressed candidates reach scoring: a candidate with status `new` has passed this chain.
 *
 * Order (the first step that fails gives the reason):
 * 1. `tombstoned`: the address, its domain or the company domain is tombstoned (rejected, erased, deleted, purged). The
 *    name and title are dropped from the row. A row with no email (migration 003) is checked by its `person` hash and its
 *    org domain, and is deleted when tombstoned: it holds nothing but the name.
 * 2. `suppressed` / `domain_suppressed`: the address is suppressed under ANY sender key, or a domain row covers the email
 *    or company domain (B3). The local copy of `contact.suppressed` (`suppressions.ts`).
 * 3. `client`: a client or at a client company, by the W1-23 rule on the local CRM projection (`client-match.ts`, B6).
 * 4. The kit verdict (`outreachVerdict`, W1-06) with the ZA-signal override (B4): `unknown_country`, `country_blocked`;
 *    then the ICP's own country lists: `country_excluded`, `country_not_targeted` (they only narrow, never widen).
 * 5. `entity_type`: a corporate-only country (GB) and the candidate is not a company (sole trader, unknown).
 * 6. `duplicate`: the same address is already live in another ICP's pool (scored or further, or an older `new` row).
 *    With no email the key is the person (name and org domain), and steps 2 and 3 run on the org domain only.
 *
 * A survivor gets the basis the rules point to: `consent_request` where consent is required (ZA: one consent-request
 * message only, plan section 7), else `legitimate_interest`. Never `consent`: that only comes from a Campaigns
 * `channel_consents` row, and the gate re-runs the verdict at launch and at every step.
 *
 * Fail closed (S6): a failed read excludes the whole batch with `client_check_unavailable` (projection) or
 * `suppression_check_unavailable` / `dedupe_check_unavailable`; those rows, and rows a source run stored as
 * `unfiltered`, are picked up again by the next filter run. The country rules are the code defaults: Prospecting does
 * not read Campaigns' `outreach_rules` overrides; Campaigns applies them at launch.
 *
 * Race: two runs on different ICPs at the same moment can both keep one address (each dedupe read sees the other row
 * still `unfiltered`). The next filter run on either ICP drops the newer row; promotion is idempotent (W1-22).
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { outreachVerdict, regimeFor, textArrayParam } from "@partnersinbiz/pib-plugin-kit";
import { companyHosts, domainCovers, emailHost, hostOf, matchClient, readClientFacts, type ClientFacts } from "./client-match.js";
import { personHash, tombstoneHash } from "./erase.js";
import { NAMESPACE } from "./namespace.js";

export const FILTER_REASONS = [
  "tombstoned",
  "suppressed",
  "domain_suppressed",
  "client",
  "unknown_country",
  "country_blocked",
  "needs_consent",
  "no_basis",
  "country_excluded",
  "country_not_targeted",
  "entity_type",
  "duplicate",
  // Set by the email finder's terminal outcome only (G2); `judgeCandidate` never gives it.
  "email_not_sendable",
  "client_check_unavailable",
  "suppression_check_unavailable",
  "dedupe_check_unavailable",
] as const;
export type FilterReason = (typeof FILTER_REASONS)[number];

/** Excluded rows with one of these reasons were never really judged: the next filter run takes them again. */
export const RETRY_REASONS = ["unfiltered", "client_check_unavailable", "suppression_check_unavailable", "dedupe_check_unavailable"] as const;

export const MAX_FILTER_ROWS = 2000;

export type ProposedBasis = "consent_request" | "legitimate_interest";

export interface FilterCandidate {
  id: string;
  icpId: string;
  /** Null for a native row with no email yet (migration 003): then the steps run on the org domain and the person key. */
  email: string | null;
  personName?: string | null;
  orgDomain: string | null;
  country: string | null;
  entityType: string | null;
  createdAt: string;
}

export interface FilterIcp {
  markets: readonly string[];
  excludedCountries: readonly string[];
}

/** Everything the chain reads, for one batch. A `null` part means its read failed (fail closed). */
export interface FilterFacts {
  tombstones: ReadonlySet<string> | null;
  suppressedEmails: ReadonlySet<string> | null;
  suppressedDomains: readonly string[] | null;
  clients: ClientFacts | null;
  /** Other ICPs' live rows by address (or `person:<hash>` for a row with no email): their status and age, for dedupe. */
  others: ReadonlyMap<string, ReadonlyArray<{ id: string; status: string; createdAt: string }>> | null;
}

export type FilterOutcome = { keep: true; basis: ProposedBasis } | { keep: false; reason: FilterReason };

const older = (a: { createdAt: string; id: string }, b: { createdAt: string; id: string }): boolean => {
  const ta = Date.parse(a.createdAt);
  const tb = Date.parse(b.createdAt);
  return ta !== tb ? ta < tb : a.id < b.id;
};

/** The dedupe key of a candidate: its lower-case address, or `person:<hash>` with no email. Null when it has neither. */
export function dedupeKey(c: { email: string | null; personName?: string | null; orgDomain: string | null }): string | null {
  if (c.email) return c.email.trim().toLowerCase();
  const person = personHash(c.personName, hostOf(c.orgDomain));
  return person ? `person:${person}` : null;
}

/** Pure: one candidate through the chain. */
export function judgeCandidate(c: FilterCandidate, icp: FilterIcp, facts: FilterFacts): FilterOutcome {
  const email = c.email ? c.email.trim().toLowerCase() : null;
  const hosts = [...new Set([emailHost(email), hostOf(c.orgDomain)].filter((h): h is string => Boolean(h)))];
  const person = email ? null : personHash(c.personName, hostOf(c.orgDomain));
  const key = dedupeKey(c);

  // 1-2. Tombstones, then suppressions (any sender key) and domain rows.
  if (!facts.tombstones || !facts.suppressedEmails || !facts.suppressedDomains) return { keep: false, reason: "suppression_check_unavailable" };
  // A row with neither an email nor a person key cannot be checked, so it never passes (the CHECK makes it impossible anyway).
  if (!key) return { keep: false, reason: "suppression_check_unavailable" };
  if ((email && facts.tombstones.has(tombstoneHash(email))) || (person && facts.tombstones.has(person)) || hosts.some((h) => facts.tombstones!.has(tombstoneHash(h)))) return { keep: false, reason: "tombstoned" };
  if (email && facts.suppressedEmails.has(email)) return { keep: false, reason: "suppressed" };
  if (facts.suppressedDomains.some((d) => hosts.some((h) => domainCovers(d, h)))) return { keep: false, reason: "domain_suppressed" };

  // 3. Clients (B6).
  if (!facts.clients) return { keep: false, reason: "client_check_unavailable" };
  const match = matchClient({ email, orgDomain: c.orgDomain }, facts.clients);
  if (match.client) return { keep: false, reason: "client" };

  // 4. The verdict, with the ZA-signal override (B4). A cold candidate claims legitimate interest; consent is never read here.
  const verdict = outreachVerdict({
    country: c.country,
    entityType: c.entityType,
    claimedBasis: "legitimate_interest",
    emails: email ? [email] : [],
    phones: match.contacts.flatMap((contact) => contact.phones),
    companyDomain: companyHosts(email, c.orgDomain)[0] ?? null,
    companyCountry: null,
    consent: null,
    existingCustomer: false,
  });
  if (verdict.reason === "unknown_country" || verdict.reason === "country_blocked") return { keep: false, reason: verdict.reason };
  const country = verdict.country!;
  if (icp.excludedCountries.some((x) => x.toUpperCase() === country)) return { keep: false, reason: "country_excluded" };
  if (icp.markets.length > 0 && !icp.markets.some((x) => x.toUpperCase() === country)) return { keep: false, reason: "country_not_targeted" };

  // 5. Entity type: corporate-only countries reach companies only.
  const regime = regimeFor(country);
  if (regime === "corporate_only" && (c.entityType ?? "").toLowerCase() !== "company") return { keep: false, reason: "entity_type" };
  let basis: ProposedBasis;
  if (regime === "consent_required") basis = "consent_request";
  else if (verdict.allowed && verdict.basis === "legitimate_interest") basis = "legitimate_interest";
  else return { keep: false, reason: (verdict.reason as FilterReason | null) ?? "no_basis" };

  // 6. Dedupe across the company's other ICPs.
  if (!facts.others) return { keep: false, reason: "dedupe_check_unavailable" };
  const live = facts.others.get(key) ?? [];
  if (live.some((o) => o.id !== c.id && (o.status !== "new" || older(o, c)))) return { keep: false, reason: "duplicate" };
  return { keep: true, basis };
}

async function attempt<T>(ctx: PluginContext, step: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    ctx.logger.warn("Prospecting filter: a read failed, so the batch is held out (fail closed)", { step, error: error instanceof Error ? error.message.slice(0, 300) : "unknown" });
    return null;
  }
}

/** Reads every fact the chain needs for these candidates. Never throws: a failed part is `null`. */
export async function readFilterFacts(ctx: PluginContext, companyId: string, icpId: string, candidates: readonly FilterCandidate[]): Promise<FilterFacts> {
  const emails = [...new Set(candidates.flatMap((c) => (c.email ? [c.email.trim().toLowerCase()] : [])))];
  const hosts = new Set<string>();
  for (const c of candidates) for (const h of [emailHost(c.email), hostOf(c.orgDomain)]) if (h) hosts.add(h);
  // Domains of the rows with no email: the dedupe read finds other ICPs' rows for the same person there.
  const personDomains = [...new Set(candidates.flatMap((c) => (c.email ? [] : [hostOf(c.orgDomain)]).filter((h): h is string => Boolean(h))))];
  const persons = candidates.flatMap((c) => (c.email ? [] : [personHash(c.personName, hostOf(c.orgDomain))]).filter((h): h is string => Boolean(h)));
  const hashes = [...[...emails, ...hosts].map(tombstoneHash), ...persons];

  const tombstones = await attempt(ctx, "tombstones", async () =>
    new Set((await ctx.db.query<{ hash: string }>(`SELECT hash FROM ${NAMESPACE}.tombstones WHERE company_id = $1 AND hash = ANY(${textArrayParam(2)})`, [companyId, JSON.stringify(hashes)])).map((r) => r.hash)),
  );
  const suppressedEmails = await attempt(ctx, "suppressed_addresses", async () =>
    // Any sender key and either scope: one opt-out anywhere keeps a cold candidate out (B3).
    new Set((await ctx.db.query<{ email: string }>(`SELECT DISTINCT email FROM ${NAMESPACE}.suppressed_addresses WHERE company_id = $1 AND email = ANY(${textArrayParam(2)})`, [companyId, JSON.stringify(emails)])).map((r) => r.email)),
  );
  const suppressedDomains = await attempt(ctx, "suppressed_domains", async () =>
    [...new Set((await ctx.db.query<{ domain: string }>(`SELECT DISTINCT domain FROM ${NAMESPACE}.suppressed_domains WHERE company_id = $1`, [companyId])).map((r) => r.domain))],
  );
  const clients = await attempt(ctx, "crm_projection", () => readClientFacts(ctx, companyId, emails));
  const others = await attempt(ctx, "candidates", async () => {
    const rows = await ctx.db.query<{ id: string; email: string | null; person_name: string | null; org_domain: string | null; status: string; created_at: string }>(
      `SELECT id, lower(email) AS email, person_name, org_domain, status, created_at FROM ${NAMESPACE}.candidates
        WHERE company_id = $1 AND icp_id <> $2 AND status NOT IN ('excluded', 'rejected')
          AND (lower(email) = ANY(${textArrayParam(3)}) OR (email IS NULL AND org_domain = ANY(${textArrayParam(4)})))`,
      [companyId, icpId, JSON.stringify(emails), JSON.stringify(personDomains)],
    );
    const map = new Map<string, Array<{ id: string; status: string; createdAt: string }>>();
    for (const r of rows) {
      const key = dedupeKey({ email: r.email, personName: r.person_name, orgDomain: r.org_domain });
      if (key) map.set(key, [...(map.get(key) ?? []), { id: r.id, status: r.status, createdAt: r.created_at }]);
    }
    return map;
  });
  return { tombstones, suppressedEmails, suppressedDomains, clients, others };
}

export interface FilterSummary {
  checked: number;
  kept: number;
  excluded: Partial<Record<FilterReason, number>>;
}

/**
 * Runs the chain over one ICP's `new` candidates and those held out for a retry (`RETRY_REASONS`), oldest first, at most
 * `MAX_FILTER_ROWS`; `ids` narrows it to those rows (a source run passes the rows it stored). Writes the outcome back.
 * A row someone moved on meanwhile (scored, accepted, rejected) is left alone.
 */
export async function filterCandidates(ctx: PluginContext, companyId: string, icp: FilterIcp & { id: string }, ids?: readonly string[]): Promise<FilterSummary> {
  if (ids && ids.length === 0) return { checked: 0, kept: 0, excluded: {} };
  const params: unknown[] = [companyId, icp.id, JSON.stringify(RETRY_REASONS)];
  if (ids) params.push(JSON.stringify(ids));
  const rows = await ctx.db.query<{ id: string; icp_id: string; email: string | null; person_name: string | null; org_domain: string | null; country: string | null; entity_type: string | null; created_at: string }>(
    `SELECT id, icp_id, email, person_name, org_domain, country, entity_type, created_at FROM ${NAMESPACE}.candidates
      WHERE company_id = $1 AND icp_id = $2 AND (status = 'new' OR (status = 'excluded' AND excluded_reason = ANY(${textArrayParam(3)})))
      ${ids ? `AND id = ANY(${textArrayParam(4)})` : ""}
      ORDER BY created_at, id LIMIT ${MAX_FILTER_ROWS}`,
    params,
  );
  const candidates: FilterCandidate[] = rows.map((r) => ({ id: r.id, icpId: r.icp_id, email: r.email, personName: r.person_name, orgDomain: r.org_domain, country: r.country, entityType: r.entity_type, createdAt: r.created_at }));
  if (candidates.length === 0) return { checked: 0, kept: 0, excluded: {} };
  const facts = await readFilterFacts(ctx, companyId, icp.id, candidates);

  const kept = new Map<ProposedBasis, string[]>();
  const out = new Map<FilterReason, string[]>();
  for (const c of candidates) {
    const outcome = judgeCandidate(c, icp, facts);
    if (outcome.keep) kept.set(outcome.basis, [...(kept.get(outcome.basis) ?? []), c.id]);
    else out.set(outcome.reason, [...(out.get(outcome.reason) ?? []), c.id]);
  }

  const movable = `company_id = $1 AND id = ANY(${textArrayParam(2)}) AND status IN ('new', 'excluded')`;
  for (const [basis, list] of kept) {
    await ctx.db.execute(`UPDATE ${NAMESPACE}.candidates SET status = 'new', excluded_reason = NULL, basis_proposed = $3, updated_at = now() WHERE ${movable}`, [companyId, JSON.stringify(list), basis]);
  }
  for (const [reason, list] of out) {
    // A tombstoned person with no email has nothing but the name to keep: the row goes (the tombstone keeps them out).
    if (reason === "tombstoned") await ctx.db.execute(`DELETE FROM ${NAMESPACE}.candidates WHERE ${movable} AND email IS NULL`, [companyId, JSON.stringify(list)]);
    // A tombstoned person is not kept by name: the address stays only so the row keeps them out of this ICP.
    const scrub = reason === "tombstoned" ? ", person_name = NULL, title = NULL" : "";
    await ctx.db.execute(`UPDATE ${NAMESPACE}.candidates SET status = 'excluded', excluded_reason = $3, basis_proposed = 'none'${scrub}, updated_at = now() WHERE ${movable}`, [companyId, JSON.stringify(list), reason]);
  }
  const excluded: FilterSummary["excluded"] = {};
  for (const [reason, list] of out) excluded[reason] = list.length;
  return { checked: candidates.length, kept: [...kept.values()].reduce((n, l) => n + l.length, 0), excluded };
}

/** The exclusion reason of a finder terminal outcome (W2-13, 17.12 item 2): no address could be verified. */
export const EMAIL_NOT_SENDABLE = "email_not_sendable" satisfies FilterReason;

export type RejudgeWrite = "kept" | FilterReason | "moved";

const ACCEPTED_AT = `company_id = $1 AND id = $2 AND status = 'accepted' AND email_attempts = $3`;
const isEmailConflict = (error: unknown) => /candidates_icp_email/.test(error instanceof Error ? error.message : String(error));

/**
 * The re-judge write for an `accepted` row whose address the finder just verified (W2-13, 17.12 item 7). `outcome` is
 * the whole chain (`judgeCandidate`) run on the found address. One conditional statement per outcome, guarded by
 * `status = 'accepted' AND email_attempts = $n`: a row someone moved meanwhile, or another finder run counted, is left
 * alone (`moved`). The attempt is counted in the same statement.
 *
 * - kept: the address is written with `email_status` and `email_outcome` `verified`, and the basis the chain gave. A
 *   `candidates_icp_email` conflict (the same address already in this ICP) excludes the row as `duplicate`; it never throws.
 * - excluded: the reason is written and the found address is not kept. A tombstoned row loses its name and title; one with
 *   no email holds nothing else, so it is deleted (as the filter does). `check` is null when the chain excluded the row
 *   before any verify call: then no attempt is counted.
 */
export async function writeRejudged(ctx: PluginContext, companyId: string, row: { id: string; email: string | null }, attempts: number, found: string, outcome: FilterOutcome, check: Record<string, unknown> | null): Promise<RejudgeWrite> {
  const prov = JSON.stringify(check ? { email_check: check } : {});
  const base = [companyId, row.id, attempts];
  const exclude = async (reason: FilterReason, scrub = "") => {
    const { rowCount } = await ctx.db.execute(
      `UPDATE ${NAMESPACE}.candidates SET status = 'excluded', excluded_reason = $4, basis_proposed = 'none'${scrub}${check ? ", email_attempts = $3::int + 1, email_checked_at = now()" : ""}, provenance = provenance || $5::jsonb, updated_at = now() WHERE ${ACCEPTED_AT}`,
      [...base, reason, prov],
    );
    return rowCount === 1 ? reason : "moved";
  };
  if (!outcome.keep) {
    if (outcome.reason === "tombstoned" && !row.email) {
      const { rowCount } = await ctx.db.execute(`DELETE FROM ${NAMESPACE}.candidates WHERE ${ACCEPTED_AT} AND email IS NULL`, base);
      return rowCount === 1 ? "tombstoned" : "moved";
    }
    return exclude(outcome.reason, outcome.reason === "tombstoned" ? ", person_name = NULL, title = NULL" : "");
  }
  try {
    const { rowCount } = await ctx.db.execute(
      `UPDATE ${NAMESPACE}.candidates SET email = $4, email_status = 'verified', email_outcome = 'verified', basis_proposed = $5, email_attempts = $3::int + 1, email_checked_at = now(), provenance = provenance || $6::jsonb, updated_at = now() WHERE ${ACCEPTED_AT}`,
      [...base, found.trim().toLowerCase(), outcome.basis, prov],
    );
    return rowCount === 1 ? "kept" : "moved";
  } catch (error) {
    if (!isEmailConflict(error)) throw error;
    return exclude("duplicate");
  }
}
