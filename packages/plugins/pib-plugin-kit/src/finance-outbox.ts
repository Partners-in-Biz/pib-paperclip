/**
 * Finance emitter outbox (PAR-16278 Stage 4, plan PAR-16281 D2).
 *
 * A plugin that keeps its own spend rows (Studio's credit ledger, Telephony's calls) reports each row to the company's
 * finance ledger through `ctx.finance.recordEvent`. The rows carry a nullable `finance_synced_at` column; this helper
 * is the job tick that drains them:
 *
 * - it selects rows where `finance_synced_at IS NULL` and `created_at >= cutover`, oldest first, at most 50 per tick
 *   (history from before the emitter went live is never sent);
 * - it sends them one at a time (each host write takes the company lock);
 * - it sets `finance_synced_at` on success and on HTTP 409 (the key was used with a different payload: final, warned,
 *   never retried with a changed payload) and leaves it null on any other error, so the next tick sends it again;
 * - two overlapping ticks in one worker do not both run: the second returns `{ skipped: true }`. The idempotency key
 *   covers two workers, since the host answers `created: false` for a replay.
 *
 * The caller builds each payload only from stored columns that never change (`occurredAt` from the row's timestamp,
 * never `now()`), so a replay always carries the same bytes. Nothing here may make the work that wrote the row wait or
 * fail: call `runFinanceOutbox` from a job and catch what it throws.
 *
 * `from`, `select`, `extraWhere` and `table` are SQL fragments written by the plugin, never user input. `$1` in the
 * generated SQL is the cutover; `extraWhere` may use `$2` and up for `extraParams`.
 */
import type { PluginContext, PluginFinanceEventInput } from "@paperclipai/plugin-sdk";

/** The most rows one tick sends. */
export const FINANCE_OUTBOX_LIMIT = 50;

export interface FinanceOutboxOptions<Row extends Record<string, unknown>> {
  /** Names the outbox; two overlapping ticks of the same name in one worker do not both run. */
  name: string;
  /** Rows before this ISO timestamp are never sent. */
  cutover: string;
  /** Unaliased, namespace-qualified table that holds `finance_synced_at` (the UPDATE target). */
  table: string;
  /** Primary key columns of `table`; each must appear in the row under the same name. */
  keys: string[];
  /** Everything after FROM, e.g. `ns.credit_ledger l JOIN ns.generations g ON g.id = l.generation_id`. */
  from: string;
  /** Alias of `table` inside `from`, when `from` uses one. Default: no alias. */
  alias?: string;
  /** The SELECT list. It must include the key columns. */
  select: string;
  /** Extra AND-ed condition, with `$2`.. placeholders for `extraParams`. */
  extraWhere?: string;
  extraParams?: unknown[];
  /** Maps one stored row to the finance event. Must be deterministic: same row, same payload. */
  toEvent: (row: Row) => PluginFinanceEventInput;
  /** Defaults to 50; never more. */
  limit?: number;
  /** The nullable timestamptz column that marks a row sent. Default `finance_synced_at`; a second one lets one row emit two events. */
  syncedColumn?: string;
}

export interface FinanceOutboxResult {
  /** Rows the host recorded or already had with the same payload (`created: false`). */
  sent: number;
  /** Rows answered 409: marked sent, warned. */
  conflicts: number;
  /** Rows left unsynced after another error; the next tick sends them again. */
  failed: number;
  /** True when another tick of this outbox was still running. */
  skipped: boolean;
}

const running = new Set<string>();

/** The HTTP status the host attached to a failed host call, or null. */
export function financeErrorStatus(error: unknown): number | null {
  const e = error as { data?: { httpStatus?: unknown }; httpStatus?: unknown; status?: unknown } | null;
  const status = e?.data?.httpStatus ?? e?.httpStatus ?? e?.status;
  return typeof status === "number" ? status : null;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 300);

/** One tick of a finance outbox. Throws only when reading the rows fails. */
export async function runFinanceOutbox<Row extends Record<string, unknown>>(ctx: PluginContext, options: FinanceOutboxOptions<Row>): Promise<FinanceOutboxResult> {
  const result: FinanceOutboxResult = { sent: 0, conflicts: 0, failed: 0, skipped: false };
  if (running.has(options.name)) return { ...result, skipped: true };
  running.add(options.name);
  try {
    const a = options.alias ? `${options.alias}.` : "";
    const col = options.syncedColumn ?? "finance_synced_at";
    const limit = Math.max(1, Math.min(options.limit ?? FINANCE_OUTBOX_LIMIT, FINANCE_OUTBOX_LIMIT));
    const order = [`${a}created_at`, ...options.keys.map((k) => `${a}${k}`)].join(", ");
    const rows = await ctx.db.query<Row>(
      `SELECT ${options.select} FROM ${options.from} WHERE ${a}${col} IS NULL AND ${a}created_at >= $1::timestamptz${options.extraWhere ? ` AND ${options.extraWhere}` : ""} ORDER BY ${order} LIMIT ${limit}`,
      [options.cutover, ...(options.extraParams ?? [])],
    );
    const mark = (row: Row) =>
      ctx.db.execute(
        `UPDATE ${options.table} SET ${col} = now() WHERE ${options.keys.map((k, i) => `${k} = $${i + 1}`).join(" AND ")} AND ${col} IS NULL`,
        options.keys.map((k) => row[k]),
      );
    for (const row of rows.slice(0, limit)) {
      let key = "";
      try {
        const event = options.toEvent(row);
        key = event.idempotencyKey;
        await ctx.finance.recordEvent(event);
        await mark(row);
        result.sent += 1;
      } catch (error) {
        if (financeErrorStatus(error) === 409) {
          // Same key, other payload: final. Never retry with a changed payload.
          ctx.logger.warn("Finance event key already used with a different payload; marked sent", { outbox: options.name, key });
          try {
            await mark(row);
            result.conflicts += 1;
          } catch (markError) {
            result.failed += 1;
            ctx.logger.warn("Finance outbox could not mark a conflicting row", { outbox: options.name, key, error: errorText(markError) });
          }
          continue;
        }
        result.failed += 1;
        ctx.logger.warn("Finance event not sent; it stays queued for the next tick", { outbox: options.name, key, error: errorText(error) });
      }
    }
    return result;
  } finally {
    running.delete(options.name);
  }
}
