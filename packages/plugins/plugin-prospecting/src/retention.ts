/**
 * Retention and privacy (W1-24, plan PAR-20807 rev 3, N2 and S10).
 *
 * - **Purge.** A candidate nobody promoted into the CRM is kept `RETENTION_DAYS` (30) days from the day it was sourced, then
 *   deleted. Only its sha256 email hash stays (a `tombstones` row, reason `purged`), so the person is not sourced again.
 *   `accepted` (a person chose it for a tranche, promotion pending), `promoting` and `promoted` rows are not purged, so an approved tranche never changes under its hash: the CRM holds the person and has its own retention. The tombstone is
 *   written before the delete, so a run killed half way loses nothing and the next run finishes the batch.
 * - **Export of tombstones.** The hashes only, for the owner to keep before a hard delete of this plugin's data (N2): without
 *   them rejected, erased and purged people become re-sourceable.
 * - **Export of one person's data.** What the candidate pool holds about one address (the erasure receiver is `erase.ts`).
 *
 * Nothing here sends, buys or writes the CRM.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { suppressionEmail, textArrayParam } from "@partnersinbiz/pib-plugin-kit";
import { tombstoneHash } from "./erase.js";
import { NAMESPACE } from "./namespace.js";

export const RETENTION_DAYS = 30;
export const PURGE_BATCH = 500;
/** At most this many batches per call, so one run stays short; the next daily run takes the rest. */
export const PURGE_MAX_BATCHES = 20;
export const EXPORT_TOMBSTONES_PAGE = 5000;

export class RetentionError extends Error {}

export interface PurgeResult { companyId: string | null; purged: number; tombstoned: number; olderThan: string; dryRun: boolean; more: boolean }

/** The cut-off: rows sourced before this are purged. Pure. */
export function purgeCutoff(now: Date, days = RETENTION_DAYS): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}

/**
 * Purges unpromoted candidates older than `RETENTION_DAYS`. With a `companyId` only that company's rows, otherwise every
 * company (the daily job). `dryRun` counts and changes nothing.
 */
export async function purgeCandidates(ctx: PluginContext, input: { companyId?: string | null; now?: Date; dryRun?: boolean } = {}): Promise<PurgeResult> {
  const companyId = input.companyId ?? null;
  const dryRun = input.dryRun === true;
  const cutoff = purgeCutoff(input.now ?? new Date()).toISOString();
  const where = `($1::text IS NULL OR company_id = $1) AND created_at < $2::timestamptz AND status NOT IN ('accepted', 'promoting', 'promoted')`;
  if (dryRun) {
    const rows = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${NAMESPACE}.candidates WHERE ${where}`, [companyId, cutoff]);
    return { companyId, purged: rows[0]?.n ?? 0, tombstoned: 0, olderThan: cutoff, dryRun, more: false };
  }
  let purged = 0;
  let tombstoned = 0;
  let more = false;
  for (let batch = 0; batch < PURGE_MAX_BATCHES; batch += 1) {
    const rows = await ctx.db.query<{ id: string; company_id: string; email: string }>(
      `SELECT id, company_id, email FROM ${NAMESPACE}.candidates WHERE ${where} ORDER BY created_at, id LIMIT ${PURGE_BATCH}`,
      [companyId, cutoff],
    );
    if (rows.length === 0) break;
    for (const r of rows) {
      const done = await ctx.db.execute(
        `INSERT INTO ${NAMESPACE}.tombstones (company_id, kind, hash, reason) VALUES ($1, 'email', $2, 'purged') ON CONFLICT (company_id, kind, hash) DO NOTHING`,
        [r.company_id, tombstoneHash(r.email)],
      );
      tombstoned += done.rowCount;
    }
    // A row bound to a promotion between the read and the delete keeps its (harmless) `purged` tombstone: it only keeps the person out of sourcing.
    // The row is still unpromoted at the moment of the delete: one that was bound to a promotion since the read stays.
    const gone = await ctx.db.execute(
      `DELETE FROM ${NAMESPACE}.candidates WHERE id = ANY(${textArrayParam(1)}) AND created_at < $2::timestamptz AND status NOT IN ('accepted', 'promoting', 'promoted')`,
      [JSON.stringify(rows.map((r) => r.id)), cutoff],
    );
    purged += gone.rowCount;
    if (rows.length < PURGE_BATCH) break;
    if (batch === PURGE_MAX_BATCHES - 1) more = true;
  }
  return { companyId, purged, tombstoned, olderThan: cutoff, dryRun, more };
}

export interface TombstoneExport {
  tombstones: Array<{ kind: string; hash: string; reason: string; createdAt: string }>;
  total: number;
  /** Pass as `after` to read the next page; null at the end. */
  nextAfter: string | null;
}

/** The company's tombstone hashes (never an address), in a stable order, one page at a time. */
export async function exportTombstones(ctx: PluginContext, companyId: string, input: { after?: unknown; limit?: unknown } = {}): Promise<TombstoneExport> {
  const after = input.after === undefined || input.after === null || input.after === "" ? null : String(input.after);
  if (after !== null && !/^(email|domain):[0-9a-f]{64}$/.test(after)) throw new RetentionError("after is a cursor from an earlier call");
  const limit = Math.min(EXPORT_TOMBSTONES_PAGE, Math.max(1, Number.parseInt(String(input.limit ?? EXPORT_TOMBSTONES_PAGE), 10) || EXPORT_TOMBSTONES_PAGE));
  const rows = await ctx.db.query<{ kind: string; hash: string; reason: string; created_at: string }>(
    `SELECT kind, hash, reason, created_at FROM ${NAMESPACE}.tombstones WHERE company_id = $1 AND ($2::text IS NULL OR (kind || ':' || hash) > $2) ORDER BY kind, hash LIMIT ${limit + 1}`,
    [companyId, after],
  );
  const total = (await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${NAMESPACE}.tombstones WHERE company_id = $1`, [companyId]))[0]?.n ?? 0;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    tombstones: page.map((r) => ({ kind: r.kind, hash: r.hash, reason: r.reason, createdAt: r.created_at })),
    total,
    nextAfter: rows.length > limit && last ? `${last.kind}:${last.hash}` : null,
  };
}

/** Everything the candidate pool holds about one email address: for a data subject access request. */
export async function exportPersonData(ctx: PluginContext, companyId: string, input: { email?: unknown }) {
  const email = typeof input.email === "string" ? suppressionEmail(input.email) : "";
  if (!email) throw new RetentionError("Give the person's email address.");
  const candidates = await ctx.db.query<Record<string, unknown>>(
    `SELECT c.id, c.icp_id, i.name AS icp_name, c.person_name, c.title, c.email, c.email_status, c.org_name, c.org_domain, c.org_size, c.industry, c.country, c.entity_type,
            c.basis_proposed, c.provenance, c.scores, c.fit, c.status, c.excluded_reason, c.crm_contact_id, c.created_at
       FROM ${NAMESPACE}.candidates c JOIN ${NAMESPACE}.icps i ON i.id = c.icp_id
      WHERE c.company_id = $1 AND lower(c.email) = $2 ORDER BY c.created_at, c.id LIMIT 50`,
    [companyId, email],
  );
  const hash = tombstoneHash(email);
  const tombstone = await ctx.db.query<{ reason: string; created_at: string }>(`SELECT reason, created_at FROM ${NAMESPACE}.tombstones WHERE company_id = $1 AND kind = 'email' AND hash = $2`, [companyId, hash]);
  const suppressed = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${NAMESPACE}.suppressed_addresses WHERE company_id = $1 AND email = $2`, [companyId, email]);
  return {
    counts: { candidates: candidates.length },
    data: {
      candidates,
      tombstone: tombstone[0] ? { hash, reason: tombstone[0].reason, since: tombstone[0].created_at, note: "A hash only: the address itself is not kept. It stops the person being sourced again." } : null,
      onDoNotContactList: (suppressed[0]?.n ?? 0) > 0,
    },
    next: [
      "Check the requester is the person before you share anything.",
      "The CRM and Campaigns hold their own data about this person: use their export-person-data tools too.",
      "To give them a copy, draft a Mailbox email to the address on file for a person to approve. Never send it to a different address.",
    ],
  };
}
