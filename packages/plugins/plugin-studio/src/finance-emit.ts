/**
 * Studio spend in the company's finance ledger (PAR-16292, plan PAR-16281 Stage 4).
 *
 * Every `credit_ledger` row is sent once through `ctx.finance.recordEvent` by the kit's finance outbox, from its own job
 * (`sync-finance`): generating never waits on the host call and never fails with it. The payload is built only from
 * stored columns (the ledger row and its generation row), so a re-send carries the same bytes; the key
 * `studio:<generationId>:<kind>` makes it idempotent.
 *
 * The cutover is applied per generation (PAR-16727): a ledger row is sent only when its generation's `reserve` row was
 * written on or after the cutover. A refund or adjust of a generation reserved before the cutover is never sent alone,
 * so it cannot show up as a lone credit. Companies are visited in id order, page by page, within a time budget
 * (`forEachFinanceCompany`).
 */
import type { PluginContext, PluginFinanceEventInput } from "@paperclipai/plugin-sdk";
import { forEachFinanceCompany, runFinanceOutbox } from "@partnersinbiz/pib-plugin-kit";
import { StudioConfig } from "./config.js";
import { table } from "./db.js";
import { USD_PER_CREDIT } from "./seedance-price.js";

export interface LedgerFinanceRow extends Record<string, unknown> {
  generation_id: string;
  kind: string;
  company_id: string;
  credits: unknown;
  created_at: unknown;
  provider: string;
  model: string | null;
  params: unknown;
  user_id: string | null;
  acting_user_id: string | null;
  agent_id: string | null;
  run_id: string | null;
  project_id: string | null;
  issue_id: string | null;
}

const nonEmpty = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Writing with Gemini is text; every other Studio output (image, video, audio) is media. */
function categoryOf(params: unknown): "studio_media" | "studio_text" {
  const p = typeof params === "string" ? safeJson(params) : params;
  return p && typeof p === "object" && (p as Record<string, unknown>).kind === "write" ? "studio_text" : "studio_media";
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** One ledger row as a finance event. Pure: same row in, same event out. */
export function financeEventOf(row: LedgerFinanceRow): PluginFinanceEventInput {
  const credits = Number(row.credits);
  if (!Number.isFinite(credits)) throw new Error(`Ledger row ${row.generation_id}:${row.kind} has no credit amount`);
  // reserve is a debit, refund a credit, adjust follows its sign (a price difference: more spend is a debit).
  const direction = row.kind === "reserve" ? "debit" : row.kind === "refund" ? "credit" : credits < 0 ? "credit" : "debit";
  const userId = nonEmpty(row.user_id) ?? nonEmpty(row.acting_user_id);
  const runId = nonEmpty(row.run_id);
  const event: PluginFinanceEventInput = {
    companyId: row.company_id,
    idempotencyKey: `studio:${row.generation_id}:${row.kind}`,
    eventKind: "inference_charge",
    direction,
    biller: row.provider,
    amountCents: Number((Math.abs(credits) * USD_PER_CREDIT * 100).toFixed(4)),
    currency: "USD",
    estimated: true,
    occurredAt: new Date(row.created_at as string | number | Date).toISOString(),
    responsibleUserId: userId,
    // Without a person, the run lets the host fall back to the run's person on read.
    ...(userId ? {} : { heartbeatRunId: runId }),
    agentId: nonEmpty(row.agent_id),
    projectId: nonEmpty(row.project_id),
    issueId: nonEmpty(row.issue_id),
    model: nonEmpty(row.model),
    metadataJson: { category: categoryOf(row.params), generationId: row.generation_id, ledgerKind: row.kind },
  };
  return event;
}

const SELECT = "l.generation_id, l.kind, l.company_id, l.credits, l.created_at, g.provider, g.model, g.params, g.user_id, g.acting_user_id, g.agent_id, g.run_id, g.project_id, g.issue_id";

/** One tick of the finance job: never throws. Returns how many rows were sent. */
export async function syncFinance(ctx: PluginContext): Promise<{ sent: number }> {
  let sent = 0;
  try {
    const state = await ctx.db.query<{ cutover: unknown }>(`SELECT cutover FROM ${table(ctx, "finance_emit_state")} WHERE id = 1`);
    const cutover = state[0]?.cutover;
    if (!cutover) return { sent }; // no cutover, no emitting: never send history
    const cutoverIso = new Date(cutover as string | number | Date).toISOString();
    const ledger = table(ctx, "credit_ledger");
    // The generation's reserve row decides whether its ledger rows are sent: cutover per generation, not per row.
    const from = `${ledger} l JOIN ${ledger} r ON r.generation_id = l.generation_id AND r.kind = 'reserve' JOIN ${table(ctx, "generations")} g ON g.id = l.generation_id`;
    await forEachFinanceCompany({
      name: "studio",
      page: async (after, limit) =>
        (
          await ctx.db.query<{ company_id: string }>(
            `SELECT DISTINCT l.company_id FROM ${ledger} l JOIN ${ledger} r ON r.generation_id = l.generation_id AND r.kind = 'reserve'
             WHERE l.finance_synced_at IS NULL AND r.created_at >= $1::timestamptz AND l.credits <> 0 AND l.company_id > $2
             ORDER BY l.company_id LIMIT ${limit}`,
            [cutoverIso, after],
          )
        ).map((c) => c.company_id),
      visit: async (companyId) => {
        try {
          if (!(await new StudioConfig(ctx, companyId).financeEmitOn())) return;
          const result = await runFinanceOutbox<LedgerFinanceRow>(ctx, {
            name: `studio:${companyId}`,
            cutover: cutoverIso,
            cutoverExpr: "r.created_at",
            table: ledger,
            keys: ["generation_id", "kind"],
            from,
            alias: "l",
            select: SELECT,
            extraWhere: "l.company_id = $2 AND l.credits <> 0",
            extraParams: [companyId],
            toEvent: financeEventOf,
          });
          sent += result.sent;
        } catch (error) {
          ctx.logger.warn("Studio finance sync failed for a company", { companyId, error: error instanceof Error ? error.message : String(error) });
        }
      },
    });
  } catch (error) {
    ctx.logger.warn("Studio finance sync failed", { error: error instanceof Error ? error.message : String(error) });
  }
  return { sent };
}
