/**
 * `run-source` and `add-candidates` (W1-16, plan PAR-20807 5.2 step 2). A run asks one free adapter (csv, agent, mock) for
 * up to `limit` rows on one ICP and stores the survivors in the pool as `new` candidates.
 *
 * - A `source_runs` row is written for every call, refused ones too. A `limit` over `MAX_RUN_ROWS` (or under 1) is refused
 *   before the adapter is built or called.
 * - Every row goes through `normalizeCandidate` (S7, B4): text is inert data, a row without a provenance URL is skipped,
 *   `basis_proposed` is `none`. A person already in the pool for this ICP (same address, any case; or, with no address,
 *   the same name at the same org domain) is skipped: the insert has no conflict target, so every unique index counts.
 * - A stored row starts as `excluded` with reason `unfiltered`; the filter chain (W1-18, `filter.ts`) then makes it `new`
 *   (passed, with a proposed basis) or gives it its reason. So `new` always means "passed the filter", even when the
 *   run stops half-way; the next `filter-candidates` takes the `unfiltered` rows. The scorer is W1-19. Nothing here
 *   sends, buys, or writes the CRM.
 * - A `provider:*` run (a vendor, G3, W2-18) runs only when the vendor is registered, the company's `adapter_settings` row is
 *   enabled with a cap above 0 and `nativeDiscovery` is `live`; it reserves through `spend.ts` before the call and settles
 *   after it (`vendors/run.ts`). Every other case is written `refused` and nothing is called. The default stays native/free.
 * - A `native:*` run (W2-08, plan PAR-21470 17.11 V5b) is only written `queued` here, with its query, and returned: a native
 *   source is too slow for the 30 s tool call. The job in `native-runs.ts` claims it under a lease and runs it.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { createAgentAdapter } from "./adapters/agent.js";
import { CsvError, createCsvAdapter } from "./adapters/csv.js";
import { createMockAdapter } from "./adapters/mock.js";
import { cleanText, normalizeCandidate, type NormalizedCandidate, type SkipReason } from "./adapters/normalize.js";
import type { SourceAdapter } from "./adapters/types.js";
import { filterCandidates, type FilterSummary } from "./filter.js";
import { getIcp, IcpError } from "./icps.js";
import { NAMESPACE } from "./namespace.js";
import { noticeDueBy, NoticeWindowError, readNoticeWindowDays } from "./notice-window.js";
import { chQuery, CompaniesHouseError, CH_SOURCE_KEY } from "./adapters/native/companies-house.js";
import { isVendorKey, VendorError, type VendorTransport } from "./vendors/registry.js";
import { NO_TRANSPORT, preflightVendor, reserveVendorRun, vendorSource } from "./vendors/run.js";
import { edgarSic, edgarTerms, EdgarError, EDGAR_SOURCE_KEY } from "./adapters/native/edgar.js";

export const MAX_RUN_ROWS = 500;
export const RUN_ADAPTERS = ["csv", "agent", "mock"] as const;
/** Our own connectors: queued, then run by the job (`native-runs.ts`). */
export const NATIVE_RUN_ADAPTERS = [CH_SOURCE_KEY, EDGAR_SOURCE_KEY] as const;
export type RunAdapter = (typeof RUN_ADAPTERS)[number] | (typeof NATIVE_RUN_ADAPTERS)[number] | `provider:${string}`;
const ALL_ADAPTERS: readonly string[] = [...RUN_ADAPTERS, ...NATIVE_RUN_ADAPTERS];

export class RunSourceError extends Error {}

export interface RunSummary {
  runId: string;
  adapter: RunAdapter;
  status: "queued" | "done" | "failed" | "refused";
  requested: number;
  found: number;
  skipped: Partial<Record<SkipReason, number>>;
  /** What the filter chain did with the stored rows; null when the run stored nothing or failed before it. */
  filter: FilterSummary | null;
  error: string | null;
}

export interface RunDeps {
  /** Tests only: replaces the adapter the input would build. */
  adapter?: SourceAdapter;
  /** The vendors' only way to the network. Default: none (no vendor ships in this release). */
  vendorTransport?: VendorTransport;
  now?: () => Date;
}

function buildAdapter(adapter: (typeof RUN_ADAPTERS)[number], input: Record<string, unknown>, now: () => Date): SourceAdapter {
  if (adapter === "csv") return createCsvAdapter(input.csv, now);
  if (adapter === "agent") return createAgentAdapter(input.candidates, now);
  return createMockAdapter(now);
}

async function finish(ctx: PluginContext, runId: string, status: RunSummary["status"], found: number, skipped: RunSummary["skipped"], filter: FilterSummary | null, error: string | null): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${NAMESPACE}.source_runs SET status = $2, found = $3, error = $4, finished_at = now(), query = query || $5::jsonb WHERE id = $1`,
    [runId, status, found, error, JSON.stringify({ skipped, ...(filter ? { kept: filter.kept, excluded: filter.excluded } : {}) })],
  );
}

/** The one insert of a candidate: `excluded` with reason `unfiltered` until the filter chain has judged it. A row already in the pool (any unique index) is a no-op (rowCount 0). */
export async function insertCandidate(ctx: PluginContext, companyId: string, icpId: string, runId: string, id: string, c: NormalizedCandidate, noticeDue: Date | null): Promise<{ rowCount: number }> {
  return ctx.db.execute(
    `INSERT INTO ${NAMESPACE}.candidates (id, company_id, icp_id, run_id, person_name, title, email, email_status, org_name, org_domain, org_size, industry, country, entity_type, basis_proposed, provenance, status, excluded_reason, notice_due_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, 'excluded', 'unfiltered', $17::timestamptz)
     ON CONFLICT DO NOTHING`,
    [id, companyId, icpId, runId, c.personName, c.title, c.email, c.emailStatus, c.orgName, c.orgDomain, c.orgSize, c.industry, c.country, c.entityType, c.basisProposed, JSON.stringify(c.provenance), noticeDue ? noticeDue.toISOString() : null],
  );
}

export async function runSource(ctx: PluginContext, companyId: string, actor: string, input: Record<string, unknown>, deps: RunDeps = {}): Promise<RunSummary> {
  const now = deps.now ?? (() => new Date());
  const adapter = input.adapter;
  if (typeof adapter !== "string" || !(ALL_ADAPTERS.includes(adapter) || isVendorKey(adapter))) throw new RunSourceError(`adapter is one of ${ALL_ADAPTERS.join(", ")}`);
  if (typeof input.icpId !== "string" || !input.icpId) throw new RunSourceError("icpId is required");
  const icp = await getIcp(ctx, companyId, input.icpId);
  if (!icp) throw new RunSourceError("ICP not found");
  if (icp.status === "retired") throw new RunSourceError("the ICP is retired: set it to draft or active first");
  const limit = input.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit)) throw new RunSourceError("limit is required: a whole number of rows");

  const runId = randomUUID();
  if (adapter === CH_SOURCE_KEY || adapter === EDGAR_SOURCE_KEY) return queueNativeRun(ctx, companyId, actor, runId, icp, adapter, limit, input);
  const query = { limit, keywords: icp.keywords, markets: icp.markets };
  const limitRefusal = limit < 1 || limit > MAX_RUN_ROWS ? `limit must be between 1 and ${MAX_RUN_ROWS} rows; nothing was requested` : null;
  // A vendor is checked (registered, enabled, cap above 0, live) before the run row is written, so its row carries the cap.
  const vendor = isVendorKey(adapter) && !limitRefusal ? await preflightVendor(ctx, companyId, adapter) : null;
  const refusal = limitRefusal ?? (vendor && !vendor.ok ? vendor.refusal : null);
  const refuse = refusal !== null;
  await ctx.db.execute(
    `INSERT INTO ${NAMESPACE}.source_runs (id, company_id, icp_id, adapter, query, status, requested, error, created_by, started_at, finished_at, cap_cents)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, now(), $10, $11)`,
    [runId, companyId, icp.id, adapter, JSON.stringify(query), refuse ? "refused" : "running", Math.max(0, limit), refusal, actor, refuse ? new Date().toISOString() : null, vendor?.ok ? vendor.capCents : null],
  );
  const base = { runId, adapter: adapter as RunAdapter, requested: Math.max(0, limit) };
  if (refusal) return { ...base, status: "refused", found: 0, skipped: {}, filter: null, error: refusal };

  const skipped: RunSummary["skipped"] = {};
  const skip = (reason: SkipReason) => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
  let found = 0;
  let filter: FilterSummary | null = null;
  const stored: string[] = [];
  try {
    let source: SourceAdapter;
    if (vendor?.ok) {
      // Reserve first; a refusal or a failed read ends the run before the vendor is called. deps.adapter never replaces a vendor.
      const reservation = await reserveVendorRun(ctx, companyId, actor, runId, vendor.vendor, limit);
      if (!reservation.ok) {
        await finish(ctx, runId, "refused", 0, skipped, null, reservation.refusal);
        return { ...base, status: "refused", found: 0, skipped, filter: null, error: reservation.refusal };
      }
      source = vendorSource(ctx, companyId, vendor.vendor, reservation, deps.vendorTransport ?? NO_TRANSPORT);
    } else source = deps.adapter ?? buildAdapter(adapter as (typeof RUN_ADAPTERS)[number], input, now);
    const rows = (await source.find({ icpId: icp.id, keywords: icp.keywords, markets: icp.markets }, limit)) as unknown[];
    if (!Array.isArray(rows)) throw new RunSourceError("the adapter returned no list");
    const retrievedAt = now().toISOString();
    // Read once, and only when a row with no email needs it (s18, W2-15). A failed read stops the run before that row is stored.
    let noticeDays: number | undefined;
    for (const row of rows.slice(0, limit)) {
      const n = normalizeCandidate(row, adapter as RunAdapter, retrievedAt);
      if ("skip" in n) { skip(n.skip); continue; }
      const c = n.candidate;
      const id = randomUUID();
      const res = await insertCandidate(ctx, companyId, icp.id, runId, id, c, c.email ? null : noticeDueBy(now(), noticeDays ??= await readNoticeWindowDays(ctx, companyId)));
      if (res.rowCount) {
        found++;
        stored.push(id);
      } else skip("duplicate");
    }
    filter = await filterCandidates(ctx, companyId, icp, stored);
    await finish(ctx, runId, "done", found, skipped, filter, null);
    return { ...base, status: "done", found, skipped, filter, error: null };
  } catch (error) {
    // An adapter's own message can echo its input, so only our own error classes are passed on; the rest is generic.
    const message = error instanceof RunSourceError || error instanceof VendorError || error instanceof CsvError || error instanceof IcpError || error instanceof NoticeWindowError ? (cleanText(error.message, 300) ?? "run failed") : "the source failed";
    if (message === "the source failed") ctx.logger.error("Source run failed", { runId, adapter, error: error instanceof Error ? error.message.slice(0, 300) : "unknown" });
    await finish(ctx, runId, "failed", found, skipped, filter, message);
    return { ...base, status: "failed", found, skipped, filter, error: message };
  }
}

/**
 * Writes a native run `queued` (or `refused`, with the reason) and returns. Nothing is fetched here: the gate, the source
 * policy and the key are checked by the job, every time it runs a slice. Companies House is UK only and EDGAR US only, so an
 * ICP whose markets leave out that country is refused.
 */
async function queueNativeRun(ctx: PluginContext, companyId: string, actor: string, runId: string, icp: { id: string; keywords: string[]; markets: string[] }, adapter: RunAdapter, limit: number, input: Record<string, unknown>): Promise<RunSummary> {
  let refusal: string | null = null;
  let search: { terms: string[]; sicCodes: string[] } = { terms: [], sicCodes: [] };
  const edgar = adapter === EDGAR_SOURCE_KEY;
  const market = edgar ? "US" : "GB";
  if (limit < 1 || limit > MAX_RUN_ROWS) refusal = `limit must be between 1 and ${MAX_RUN_ROWS} rows; nothing was requested`;
  else if (icp.markets.length > 0 && !icp.markets.includes(market)) refusal = `${edgar ? "SEC EDGAR is the US filer register" : "Companies House is the UK register"} and this ICP's markets leave out ${market}; nothing was requested`;
  else {
    try {
      search = edgar ? { terms: edgarTerms(input, icp.keywords), sicCodes: edgarSic(input) } : chQuery(input, icp.keywords);
    } catch (error) {
      if (!(error instanceof CompaniesHouseError) && !(error instanceof EdgarError)) throw error;
      refusal = `${error.message}; nothing was requested`;
    }
  }
  const query = { limit, keywords: icp.keywords, markets: icp.markets, ...search };
  await ctx.db.execute(
    `INSERT INTO ${NAMESPACE}.source_runs (id, company_id, icp_id, adapter, query, status, requested, error, created_by, finished_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10)`,
    [runId, companyId, icp.id, adapter, JSON.stringify(query), refusal ? "refused" : "queued", Math.max(0, limit), refusal, actor, refusal ? new Date().toISOString() : null],
  );
  return { runId, adapter, requested: Math.max(0, limit), status: refusal ? "refused" : "queued", found: 0, skipped: {}, filter: null, error: refusal };
}

export interface SourceRunView {
  runId: string;
  adapter: string;
  status: string;
  requested: number;
  found: number;
  error: string | null;
  progress: unknown;
  createdAt: string;
  finishedAt: string | null;
}

/** One run of this company, or null. */
export async function getSourceRun(ctx: PluginContext, companyId: string, runId: string): Promise<SourceRunView | null> {
  if (!runId) return null;
  const rows = await ctx.db.query<{ id: string; adapter: string; status: string; requested: number; found: number; error: string | null; progress: unknown; created_at: string; finished_at: string | null }>(
    `SELECT id, adapter, status, requested, found, error, progress, created_at, finished_at FROM ${NAMESPACE}.source_runs WHERE company_id = $1 AND id = $2`,
    [companyId, runId],
  );
  const r = rows[0];
  return r ? { runId: r.id, adapter: r.adapter, status: r.status, requested: r.requested, found: r.found, error: r.error, progress: r.progress, createdAt: r.created_at, finishedAt: r.finished_at } : null;
}
