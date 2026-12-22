/**
 * The email finder (W2-13, PAR-21567; plan PAR-21470 17.11 and 17.12 items 2, 5, 6 and 7; D12). It runs only on
 * `accepted` candidates whose address is not verified yet, after a person chose them, so nobody is probed before that.
 *
 * - **Finding.** The address listed beside the person (the row's own email) first; with none, at most 3 patterns at the
 *   organisation's domain (`first.last`, `first`, `flast`), one per attempt. Each check is written to the row's provenance
 *   (`email_check`): method, page (listed) or pattern, verifier, probe time and the verifier's fields.
 * - **Attempts.** Every answer that counts (verified, catch_all, unknown, invalid) adds 1 to `email_attempts` and sets
 *   `email_checked_at`; a verifier `error` sets only `email_checked_at`. After 3 attempts, a `catch_all`, or an invalid
 *   listed address (an invalid pattern moves to the next one), the outcome is `not_sendable` and the row is excluded
 *   `email_not_sendable`. A row with no address left to try is the same. A row waits `RETRY_MINUTES` between checks.
 * - **Freeze.** Campaigns says which ICPs have a tranche approval asked for and not refused (kit
 *   `CAMPAIGNS_ROUTE_EVENTS.approvalsRequested`). An ICP is frozen until promotion has bound rows to that approval: a
 *   found address would change the tranche hash under the approver. No answer, or a failed read, skips the company.
 *   Race: an approval asked for during a batch can still see a changed tranche; Campaigns then refuses it
 *   (`tranche_changed`) and it is asked for again. Nothing wrong is promoted.
 * - **Re-judge.** Before the paid call the whole filter chain is run on the address (`readFilterFacts`), and for a row
 *   with no email the person's tombstone is checked first. A failed read skips the row. An address or person the chain
 *   excludes is never sent to the verifier: the exclusion is written at once and is not an attempt. Every write is
 *   `writeRejudged` (`filter.ts`), one conditional UPDATE `WHERE status = 'accepted' AND email_attempts = $n`.
 * - **Fixtures** work only on reserved `.test` addresses. Every other row is left untouched: a fixture says nothing about it.
 * - **Spend and gates** are the verify client's (`verify-client.ts`): G5 `off` calls nothing, G4 refuses without a key or
 *   credits, and each live call reserves one credit first. A refusal stops the company's batch.
 * Two runs at once: the conditional writes keep the row right; both may pay for one check (over-count, never wrong data).
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { CAMPAIGNS_ROUTE_EVENTS, textArrayParam } from "@partnersinbiz/pib-plugin-kit";
import { campaignsClient } from "../campaigns-client.js";
import { hostOf } from "../client-match.js";
import { EMAIL_NOT_SENDABLE, judgeCandidate, readFilterFacts, writeRejudged, type FilterCandidate, type RejudgeWrite } from "../filter.js";
import { getIcp } from "../icps.js";
import { NAMESPACE } from "../namespace.js";
import { readNativeDiscovery, type NativeDiscoveryMode } from "../native-discovery.js";
import { openVerifier, VerifyRefusedError, type Verifier, type VerifierDeps } from "./verify-client.js";

export const MAX_EMAIL_ATTEMPTS = 3;
export const FINDER_BATCH = 25;
export const FINDER_COMPANIES = 20;
export const RETRY_MINUTES = 60;
export const FINDER_ACTOR = "job:find-emails";
export const PATTERNS = ["first.last", "first", "flast"] as const;
export type Pattern = (typeof PATTERNS)[number];

const HONORIFICS = new Set(["mr", "mrs", "ms", "miss", "dr", "prof", "sir", "dame", "adv"]);

/** The name parts a pattern uses: ASCII letters only, honorifics dropped. Pure. */
export function nameParts(name: string | null | undefined): string[] {
  return (name ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[\s,]+/)
    .map((t) => t.replace(/[^a-z]/g, ""))
    .filter((t) => t && !HONORIFICS.has(t));
}

/** The pattern addresses for a person at a domain, in order, at most 3 and no repeats. Pure. */
export function emailPatterns(name: string | null | undefined, domain: string | null | undefined): Array<{ pattern: Pattern; address: string }> {
  const host = hostOf(domain);
  const parts = nameParts(name);
  if (!host || parts.length === 0) return [];
  const first = parts[0]!;
  const last = parts.length > 1 ? parts[parts.length - 1]! : null;
  const local: Record<Pattern, string | null> = { "first.last": last ? `${first}.${last}` : null, first, flast: last ? `${first[0]}${last}` : null };
  const seen = new Set<string>();
  return PATTERNS.flatMap((pattern) => {
    const l = local[pattern];
    if (!l || seen.has(l)) return [];
    seen.add(l);
    return [{ pattern, address: `${l}@${host}` }];
  });
}

export interface FinderRow {
  id: string;
  icp_id: string;
  email: string | null;
  person_name: string | null;
  org_domain: string | null;
  country: string | null;
  entity_type: string | null;
  created_at: string;
  email_attempts: number;
  page: string | null;
}

export type NextAddress = { method: "listed"; address: string; page: string | null } | { method: "pattern"; address: string; pattern: Pattern };

/** The address attempt `email_attempts + 1` checks: the listed one every time, else the pattern of that attempt. Pure. */
export function nextAddress(row: Pick<FinderRow, "email" | "person_name" | "org_domain" | "email_attempts" | "page">): NextAddress | null {
  if (row.email) return { method: "listed", address: row.email.trim().toLowerCase(), page: row.page };
  const p = emailPatterns(row.person_name, row.org_domain)[row.email_attempts];
  return p ? { method: "pattern", address: p.address, pattern: p.pattern } : null;
}

export type ApprovalsRead = { ok: true; approvals: Array<{ icpId: string; approvalId: string }> } | { ok: false; reason: string };

/** Campaigns' answer over the route; anything else is a failure (the company is skipped). */
export async function askTrancheApprovals(companyId: string): Promise<ApprovalsRead> {
  const client = campaignsClient();
  if (!client) return { ok: false, reason: "not_registered" };
  const reply = await client.ask(CAMPAIGNS_ROUTE_EVENTS.approvalsRequested, companyId, {});
  if (!reply.ok) return { ok: false, reason: typeof reply.payload.reason === "string" ? reply.payload.reason.slice(0, 100) : "failed" };
  const list = reply.payload.approvals;
  if (!Array.isArray(list)) return { ok: false, reason: "bad_reply" };
  const approvals: Array<{ icpId: string; approvalId: string }> = [];
  for (const a of list) {
    const o = (a ?? {}) as Record<string, unknown>;
    if (typeof o.icpId !== "string" || typeof o.approvalId !== "string" || !o.icpId || !o.approvalId) return { ok: false, reason: "bad_reply" };
    approvals.push({ icpId: o.icpId.slice(0, 64), approvalId: o.approvalId.slice(0, 100) });
  }
  return { ok: true, approvals };
}

/** The frozen ICPs: an approval asked for that promotion has not bound yet. Throws when the bound read fails. */
export async function frozenIcps(ctx: PluginContext, companyId: string, approvals: ReadonlyArray<{ icpId: string; approvalId: string }>): Promise<Set<string>> {
  if (approvals.length === 0) return new Set();
  const bound = new Set(
    (await ctx.db.query<{ promotion_approval: string }>(
      `SELECT DISTINCT promotion_approval FROM ${NAMESPACE}.candidates WHERE company_id = $1 AND promotion_approval = ANY(${textArrayParam(2)})`,
      [companyId, JSON.stringify(approvals.map((a) => a.approvalId))],
    )).map((r) => r.promotion_approval),
  );
  return new Set(approvals.filter((a) => !bound.has(a.approvalId)).map((a) => a.icpId));
}

export interface FinderDeps extends VerifierDeps {
  approvals?: (companyId: string) => Promise<ApprovalsRead>;
  batch?: number;
}

export interface FinderSummary {
  /** Set when nothing was checked for the company, and why. */
  refused?: string;
  frozen: number;
  checked: number;
  verified: number;
  notSendable: number;
  excluded: Partial<Record<string, number>>;
  /** Rows left for a later run: a fact read failed, or a verifier error. */
  later: number;
}

const bump = (s: FinderSummary, key: string) => void (s.excluded[key] = (s.excluded[key] ?? 0) + 1);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

/** Counts one attempt that did not verify; terminal excludes the row `email_not_sendable`. Conditional on `$n`. */
async function recordAttempt(ctx: PluginContext, companyId: string, row: FinderRow, terminal: boolean, check: Record<string, unknown> | null): Promise<boolean> {
  const { rowCount } = await ctx.db.execute(
    `UPDATE ${NAMESPACE}.candidates SET email_attempts = $3::int + 1, email_checked_at = now(), email_outcome = $4,
        status = CASE WHEN $5::boolean THEN 'excluded' ELSE status END,
        excluded_reason = CASE WHEN $5::boolean THEN $6 ELSE excluded_reason END,
        basis_proposed = CASE WHEN $5::boolean THEN 'none' ELSE basis_proposed END,
        provenance = provenance || $7::jsonb, updated_at = now()
      WHERE company_id = $1 AND id = $2 AND status = 'accepted' AND email_attempts = $3`,
    [companyId, row.id, row.email_attempts, terminal ? "not_sendable" : "pending", terminal, EMAIL_NOT_SENDABLE, JSON.stringify(check ? { email_check: check } : {})],
  );
  return rowCount === 1;
}

/** In `fixtures` mode only these rows are read, so real rows do not fill the batch: the address to check is under `.test`. */
const FIXTURE_ROWS = `AND (lower(trim(email)) LIKE '%@%.test' OR (email IS NULL AND lower(org_domain) ~ '^([a-z]+://)?[^/?#:@]+[.]test[.]*([/?#:]|$)'))`;
const isFixtureAddress = (address: string) => address.endsWith(".test");

/** One company's batch. Never throws for a refusal: the summary says why nothing was checked. */
export async function findEmails(ctx: PluginContext, companyId: string, deps: FinderDeps = {}): Promise<FinderSummary> {
  const summary: FinderSummary = { frozen: 0, checked: 0, verified: 0, notSendable: 0, excluded: {}, later: 0 };
  const read = await (deps.approvals ?? askTrancheApprovals)(companyId).catch((error): ApprovalsRead => ({ ok: false, reason: message(error) }));
  if (!read.ok) return { ...summary, refused: `The tranche approvals could not be read from Campaigns (${read.reason}), so no address was checked.` };
  let frozen: Set<string>;
  try {
    frozen = await frozenIcps(ctx, companyId, read.approvals);
  } catch (error) {
    return { ...summary, refused: `The promotion read failed (${message(error)}), so no address was checked.` };
  }
  summary.frozen = frozen.size;
  let mode: NativeDiscoveryMode;
  try {
    mode = await readNativeDiscovery(ctx, companyId);
  } catch (error) {
    return { ...summary, refused: message(error) };
  }
  let rows: FinderRow[];
  try {
    rows = await ctx.db.query<FinderRow>(
      `SELECT id, icp_id, email, person_name, org_domain, country, entity_type, created_at, email_attempts, provenance->>'url' AS page FROM ${NAMESPACE}.candidates
        WHERE company_id = $1 AND status = 'accepted' AND email_status <> 'verified' AND (email_outcome IS NULL OR email_outcome = 'pending')
          AND NOT (icp_id = ANY(${textArrayParam(2)}))
          AND (email_checked_at IS NULL OR email_checked_at < now() - ($3::int * interval '1 minute'))
          ${mode === "fixtures" ? FIXTURE_ROWS : ""}
        ORDER BY email_checked_at NULLS FIRST, created_at, id LIMIT $4`,
      [companyId, JSON.stringify([...frozen]), RETRY_MINUTES, deps.batch ?? FINDER_BATCH],
    );
  } catch (error) {
    return { ...summary, refused: `The accepted rows could not be read (${message(error)}), so no address was checked.` };
  }
  if (rows.length === 0) return summary;
  let verifier: Verifier;
  try {
    verifier = await openVerifier(ctx, companyId, FINDER_ACTOR, deps);
  } catch (error) {
    if (error instanceof VerifyRefusedError) return { ...summary, refused: error.message };
    throw error;
  }
  const icps = new Map<string, Awaited<ReturnType<typeof getIcp>>>();
  for (const row of rows) {
    const next = nextAddress(row);
    // The mode can change after the rows were read: a fixture never answers for a real address.
    if (verifier.mode === "fixtures" && !isFixtureAddress(next?.address ?? `@${hostOf(row.org_domain) ?? ""}`)) continue;
    if (!next || row.email_attempts >= MAX_EMAIL_ATTEMPTS) {
      if (await recordAttempt(ctx, companyId, row, true, null)) summary.notSendable++;
      continue;
    }
    // The chain on the address first: a failed read calls nothing and leaves the row for a later run.
    let icp;
    try {
      if (!icps.has(row.icp_id)) icps.set(row.icp_id, await getIcp(ctx, companyId, row.icp_id));
      icp = icps.get(row.icp_id);
    } catch {
      icp = null;
    }
    const candidate: FilterCandidate = { id: row.id, icpId: row.icp_id, email: next.address, personName: row.person_name, orgDomain: row.org_domain, country: row.country, entityType: row.entity_type, createdAt: row.created_at };
    // A row with no email is also checked for a tombstone on the person: that hash is not the guessed address's.
    const person: FilterCandidate | null = row.email ? null : { ...candidate, email: null };
    const facts = icp ? await readFilterFacts(ctx, companyId, row.icp_id, person ? [person, candidate] : [candidate]) : null;
    if (!icp || !facts || !facts.tombstones || !facts.suppressedEmails || !facts.suppressedDomains || !facts.clients || !facts.others) {
      summary.later++;
      continue;
    }
    const asPerson = person ? judgeCandidate(person, icp, facts) : null;
    const outcome = asPerson && !asPerson.keep && asPerson.reason === "tombstoned" ? asPerson : judgeCandidate(candidate, icp, facts);
    if (!outcome.keep) {
      const write = await writeRejudged(ctx, companyId, row, row.email_attempts, next.address, outcome, null);
      if (write !== "moved") bump(summary, write);
      continue;
    }
    let answer;
    try {
      answer = await verifier.verify(next.address);
    } catch (error) {
      if (error instanceof VerifyRefusedError) return { ...summary, refused: error.message };
      throw error;
    }
    const check = {
      method: next.method,
      ...(next.method === "listed" ? { page: next.page } : { pattern: next.pattern }),
      verifier: answer.verifier,
      probed_at: answer.probedAt,
      status: answer.status,
      attempt: row.email_attempts + 1,
      ...(answer.result ? { result: answer.result } : {}),
      ...(answer.subresult ? { subresult: answer.subresult } : {}),
      ...(answer.quality ? { quality: answer.quality } : {}),
      ...(answer.role !== undefined ? { role: answer.role } : {}),
      ...(answer.free !== undefined ? { free: answer.free } : {}),
    };
    if (answer.status === "error") {
      // Not an attempt: only the time, so the row waits before it is tried again.
      await ctx.db.execute(
        `UPDATE ${NAMESPACE}.candidates SET email_checked_at = now(), updated_at = now() WHERE company_id = $1 AND id = $2 AND status = 'accepted' AND email_attempts = $3`,
        [companyId, row.id, row.email_attempts],
      );
      summary.later++;
      continue;
    }
    summary.checked++;
    if (answer.status === "verified") {
      const write: RejudgeWrite = await writeRejudged(ctx, companyId, row, row.email_attempts, next.address, outcome, check);
      if (write === "kept") summary.verified++;
      else if (write !== "moved") bump(summary, write);
      continue;
    }
    const terminal = answer.status === "catch_all" || (answer.status === "invalid" && next.method === "listed") || row.email_attempts + 1 >= MAX_EMAIL_ATTEMPTS
      || (next.method === "pattern" && !emailPatterns(row.person_name, row.org_domain)[row.email_attempts + 1]);
    if ((await recordAttempt(ctx, companyId, row, terminal, check)) && terminal) summary.notSendable++;
  }
  return summary;
}

/** The job: every company with accepted rows still to check, one batch each. */
export async function runFinderTick(ctx: PluginContext, deps: FinderDeps = {}): Promise<{ companies: number; checked: number; verified: number; notSendable: number; refused: number }> {
  const companies = await ctx.db.query<{ company_id: string }>(
    `SELECT DISTINCT company_id FROM ${NAMESPACE}.candidates WHERE status = 'accepted' AND email_status <> 'verified' AND (email_outcome IS NULL OR email_outcome = 'pending') ORDER BY company_id LIMIT $1`,
    [FINDER_COMPANIES],
  );
  const total = { companies: companies.length, checked: 0, verified: 0, notSendable: 0, refused: 0 };
  for (const { company_id } of companies) {
    let s: FinderSummary;
    try {
      s = await findEmails(ctx, company_id, deps);
    } catch (error) {
      // One company's failed write never stops the companies after it.
      total.refused++;
      ctx.logger.warn("Prospecting finder: a company failed", { companyId: company_id, error: message(error) });
      continue;
    }
    total.checked += s.checked;
    total.verified += s.verified;
    total.notSendable += s.notSendable;
    if (s.refused) {
      total.refused++;
      ctx.logger.info("Prospecting finder: a company was skipped", { companyId: company_id, reason: s.refused });
    }
  }
  return total;
}
