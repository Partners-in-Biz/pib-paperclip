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
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { createAgentAdapter } from "./adapters/agent.js";
import { CsvError, createCsvAdapter } from "./adapters/csv.js";
import { createMockAdapter } from "./adapters/mock.js";
import { cleanText, normalizeCandidate, type SkipReason } from "./adapters/normalize.js";
import type { SourceAdapter } from "./adapters/types.js";
import { filterCandidates, type FilterSummary } from "./filter.js";
import { getIcp, IcpError } from "./icps.js";
import { NAMESPACE } from "./namespace.js";
import { noticeDueBy, NoticeWindowError, readNoticeWindowDays } from "./notice-window.js";

export const MAX_RUN_ROWS = 500;
export const RUN_ADAPTERS = ["csv", "agent", "mock"] as const;
export type RunAdapter = (typeof RUN_ADAPTERS)[number];

export class RunSourceError extends Error {}

export interface RunSummary {
  runId: string;
  adapter: RunAdapter;
  status: "done" | "failed" | "refused";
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
  now?: () => Date;
}

function buildAdapter(adapter: RunAdapter, input: Record<string, unknown>, now: () => Date): SourceAdapter {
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

export async function runSource(ctx: PluginContext, companyId: string, actor: string, input: Record<string, unknown>, deps: RunDeps = {}): Promise<RunSummary> {
  const now = deps.now ?? (() => new Date());
  const adapter = input.adapter;
  if (typeof adapter !== "string" || !(RUN_ADAPTERS as readonly string[]).includes(adapter)) throw new RunSourceError(`adapter is one of ${RUN_ADAPTERS.join(", ")}`);
  if (typeof input.icpId !== "string" || !input.icpId) throw new RunSourceError("icpId is required");
  const icp = await getIcp(ctx, companyId, input.icpId);
  if (!icp) throw new RunSourceError("ICP not found");
  if (icp.status === "retired") throw new RunSourceError("the ICP is retired: set it to draft or active first");
  const limit = input.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit)) throw new RunSourceError("limit is required: a whole number of rows");

  const runId = randomUUID();
  const query = { limit, keywords: icp.keywords, markets: icp.markets };
  const refuse = limit < 1 || limit > MAX_RUN_ROWS;
  await ctx.db.execute(
    `INSERT INTO ${NAMESPACE}.source_runs (id, company_id, icp_id, adapter, query, status, requested, error, created_by, started_at, finished_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, now(), $10)`,
    [runId, companyId, icp.id, adapter, JSON.stringify(query), refuse ? "refused" : "running", Math.max(0, limit), refuse ? `limit must be between 1 and ${MAX_RUN_ROWS} rows; nothing was requested` : null, actor, refuse ? new Date().toISOString() : null],
  );
  const base = { runId, adapter: adapter as RunAdapter, requested: Math.max(0, limit) };
  if (refuse) return { ...base, status: "refused", found: 0, skipped: {}, filter: null, error: `limit must be between 1 and ${MAX_RUN_ROWS} rows; nothing was requested` };

  const skipped: RunSummary["skipped"] = {};
  const skip = (reason: SkipReason) => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
  let found = 0;
  let filter: FilterSummary | null = null;
  const stored: string[] = [];
  try {
    const source = deps.adapter ?? buildAdapter(adapter as RunAdapter, input, now);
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
      const res = await ctx.db.execute(
        `INSERT INTO ${NAMESPACE}.candidates (id, company_id, icp_id, run_id, person_name, title, email, email_status, org_name, org_domain, org_size, industry, country, entity_type, basis_proposed, provenance, status, excluded_reason, notice_due_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, 'excluded', 'unfiltered', $17::timestamptz)
         ON CONFLICT DO NOTHING`,
        [id, companyId, icp.id, runId, c.personName, c.title, c.email, c.emailStatus, c.orgName, c.orgDomain, c.orgSize, c.industry, c.country, c.entityType, c.basisProposed, JSON.stringify(c.provenance), c.email ? null : noticeDueBy(now(), noticeDays ??= await readNoticeWindowDays(ctx, companyId)).toISOString()],
      );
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
    const message = error instanceof RunSourceError || error instanceof CsvError || error instanceof IcpError || error instanceof NoticeWindowError ? (cleanText(error.message, 300) ?? "run failed") : "the source failed";
    if (message === "the source failed") ctx.logger.error("Source run failed", { runId, adapter, error: error instanceof Error ? error.message.slice(0, 300) : "unknown" });
    await finish(ctx, runId, "failed", found, skipped, filter, message);
    return { ...base, status: "failed", found, skipped, filter, error: message };
  }
}
