/**
 * `prospecting.prepare-rollback` (W2-05, PAR-21470 17.12 item 4): the executor of the migration 003 rollback. 0.11.x reads
 * `email.toLowerCase()` and hashes every purged email, so it breaks on a candidate with no email. Before any reinstall
 * of 0.11.x, a signed-in person runs this for each company until it answers `more: false`.
 *
 * - **Person only.** An agent key or a run token (actor type `agent`) is refused before any read.
 * - **Export first, then delete (soft-delete rule).** A call without `confirmKey` changes nothing: it hands the caller the
 *   next batch of null-email candidates and `native:*` runs, with a `confirmKey` (sha256 over their ids). A call with that
 *   key reads the same batch again and deletes exactly those rows, and only when the batch is unchanged; otherwise it is
 *   refused and nothing is deleted. So no row is deleted that the caller was not first given.
 * - Company scoped: one company's rows per call (the host-set company). The rows are unpromoted pool rows (a `promoting`
 *   or `promoted` row always has an email), so there is nothing to tombstone. Candidates with an email that came from a
 *   native run stay; the run delete sets their `run_id` to null (FK `ON DELETE SET NULL`).
 * - Nothing is sent or bought. Person tombstones, `org_prospects` and the other 003 tables stay: 0.11.x never reads them.
 */
import { createHash } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { textArrayParam } from "@partnersinbiz/pib-plugin-kit";
import { NAMESPACE } from "./namespace.js";

export const ROLLBACK_BATCH = 500;
export const ROLLBACK_PERSON_ONLY = "Only a signed-in person can prepare a rollback. An agent cannot.";

export class RollbackError extends Error {}

export interface RollbackBatch {
  candidates: Array<Record<string, unknown>>;
  runs: Array<Record<string, unknown>>;
}

export interface RollbackAnswer extends RollbackBatch {
  /** Pass back to delete exactly this batch. Null when there is nothing left. */
  confirmKey: string | null;
  deleted: { candidates: number; runs: number } | null;
  /** True when rows are left after this batch: export and confirm again. */
  more: boolean;
}

/** sha256 over the sorted ids of a batch. Pure. */
export function rollbackKey(batch: { candidates: Array<{ id?: unknown }>; runs: Array<{ id?: unknown }> }): string {
  const ids = [...batch.candidates.map((r) => `c\t${String(r.id)}`), ...batch.runs.map((r) => `r\t${String(r.id)}`)].sort();
  return createHash("sha256").update(ids.join("\n")).digest("hex");
}

async function readBatch(ctx: PluginContext, companyId: string): Promise<RollbackBatch & { moreCandidates: boolean; moreRuns: boolean }> {
  const candidates = await ctx.db.query<Record<string, unknown>>(
    `SELECT * FROM ${NAMESPACE}.candidates WHERE company_id = $1 AND email IS NULL ORDER BY id LIMIT ${ROLLBACK_BATCH + 1}`,
    [companyId],
  );
  const runs = await ctx.db.query<Record<string, unknown>>(
    `SELECT * FROM ${NAMESPACE}.source_runs WHERE company_id = $1 AND adapter LIKE 'native:%' ORDER BY id LIMIT ${ROLLBACK_BATCH + 1}`,
    [companyId],
  );
  return { candidates: candidates.slice(0, ROLLBACK_BATCH), runs: runs.slice(0, ROLLBACK_BATCH), moreCandidates: candidates.length > ROLLBACK_BATCH, moreRuns: runs.length > ROLLBACK_BATCH };
}

export async function prepareRollback(ctx: PluginContext, companyId: string, actorUserId: string, input: { confirmKey?: unknown }): Promise<RollbackAnswer> {
  const batch = await readBatch(ctx, companyId);
  const empty = batch.candidates.length === 0 && batch.runs.length === 0;
  const key = empty ? null : rollbackKey(batch);
  const confirm = typeof input.confirmKey === "string" && input.confirmKey ? input.confirmKey : null;
  if (!confirm) return { candidates: batch.candidates, runs: batch.runs, confirmKey: key, deleted: null, more: batch.moreCandidates || batch.moreRuns };
  if (confirm !== key) throw new RollbackError("The rows changed since your export (or there is nothing left). Export again without confirmKey, keep the rows, then confirm.");
  const candidateIds = batch.candidates.map((r) => String(r.id));
  const runIds = batch.runs.map((r) => String(r.id));
  const candidates = candidateIds.length === 0 ? 0 : (await ctx.db.execute(
    `DELETE FROM ${NAMESPACE}.candidates WHERE company_id = $1 AND email IS NULL AND id = ANY(${textArrayParam(2)})`,
    [companyId, JSON.stringify(candidateIds)],
  )).rowCount;
  const runs = runIds.length === 0 ? 0 : (await ctx.db.execute(
    `DELETE FROM ${NAMESPACE}.source_runs WHERE company_id = $1 AND adapter LIKE 'native:%' AND id = ANY(${textArrayParam(2)})`,
    [companyId, JSON.stringify(runIds)],
  )).rowCount;
  ctx.logger.info("Prospecting prepare-rollback deleted an exported batch", { companyId, userId: actorUserId, candidates, runs });
  return { candidates: [], runs: [], confirmKey: null, deleted: { candidates, runs }, more: batch.moreCandidates || batch.moreRuns };
}
