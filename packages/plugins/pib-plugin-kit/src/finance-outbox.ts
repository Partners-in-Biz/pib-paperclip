/**
 * Finance emitter outbox (PAR-16278 Stage 4, plan PAR-16281 D2; parking PAR-16727).
 *
 * A plugin that keeps its own spend rows (Studio's credit ledger, Telephony's calls) reports each row to the company's
 * finance ledger through `ctx.finance.recordEvent`. The rows carry a nullable `finance_synced_at` column plus a
 * `finance_attempts` counter and a `finance_error` text; this helper is the job tick that drains them:
 *
 * - it selects rows where `finance_synced_at IS NULL`, the cutover expression (default `created_at`) is on or after
 *   the cutover, and `finance_attempts < 5`, oldest first, at most 50 per tick (history from before the emitter went
 *   live is never sent);
 * - it sends them one at a time (each host write takes the company lock);
 * - it sets `finance_synced_at` on success and on HTTP 409 (the key was used with a different payload: final, warned,
 *   never retried with a changed payload);
 * - on any other error it adds 1 to `finance_attempts` and stores the error. After 5 failed attempts the row is parked:
 *   no longer selected, so it cannot hold back newer rows. Each tick warns with the number of parked rows. An operator
 *   un-parks a row by setting its attempts back to 0;
 * - an error that may say more about the host than about the row (no HTTP status, 429 or 5xx) is only counted
 *   against the row when the host answered another row in the same tick (sent, 409 or a 4xx): then the host is up and
 *   the row is at fault. After such an error the next row is tried as a probe; when the probe fails the same way the
 *   host looks down and the tick stops without counting anything. While it stays down, only the oldest row is counted,
 *   once every 60 such ticks (about an hour), so a host outage does not park the queue and a row that always fails
 *   that way still parks in the end instead of holding back newer rows forever;
 * - a host with no finance client is skipped without counting an attempt;
 * - two overlapping ticks in one worker do not both run: the second returns `{ skipped: true }`. The idempotency key
 *   covers two workers, since the host answers `created: false` for a replay.
 *
 * The caller builds each payload only from stored columns that never change (`occurredAt` from the row's timestamp,
 * never `now()`), so a replay always carries the same bytes. Nothing here may make the work that wrote the row wait or
 * fail: call `runFinanceOutbox` from a job and catch what it throws.
 *
 * `from`, `select`, `extraWhere`, `cutoverExpr` and `table` are SQL fragments written by the plugin, never user input.
 * `$1` in the generated SQL is the cutover; `extraWhere` may use `$2` and up for `extraParams`.
 */
import type { PluginContext, PluginFinanceEventInput } from "@paperclipai/plugin-sdk";

/** The most rows one tick sends. */
export const FINANCE_OUTBOX_LIMIT = 50;
/** Failed attempts after which a row is parked (no longer selected). */
export const FINANCE_OUTBOX_MAX_ATTEMPTS = 5;
/** Ticks in a row in which the host looked down after which the oldest row is counted one attempt. */
export const FINANCE_OUTBOX_DOWN_TICKS = 60;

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
  /** The SQL expression compared with the cutover. Default: the table's `created_at`. */
  cutoverExpr?: string;
  /** Maps one stored row to the finance event. Must be deterministic: same row, same payload. */
  toEvent: (row: Row) => PluginFinanceEventInput;
  /** Defaults to 50; never more. */
  limit?: number;
  /** The nullable timestamptz column that marks a row sent. Default `finance_synced_at`; a second one lets one row emit two events. */
  syncedColumn?: string;
  /** The int NOT NULL DEFAULT 0 failed-attempt counter that goes with `syncedColumn`. Default `finance_attempts`. */
  attemptsColumn?: string;
  /** The nullable text column that keeps the last error. Default `finance_error`. */
  errorColumn?: string;
}

export interface FinanceOutboxResult {
  /** Rows the host recorded or already had with the same payload (`created: false`). */
  sent: number;
  /** Rows answered 409: marked sent, warned. */
  conflicts: number;
  /** Rows left unsynced after another error; the next tick sends them again unless they are now parked. */
  failed: number;
  /** Rows parked after too many failed attempts, counted after this tick; null when the count could not be read. */
  parked: number | null;
  /** True when another tick of this outbox was still running, or the host has no finance client. */
  skipped: boolean;
  /** True when the host gave no answer to any row this tick (no status, 429 or 5xx only). */
  hostDown: boolean;
}

const running = new Set<string>();
/** Ticks in a row, per outbox, in which the host looked down. In memory: a worker restart starts again at 0. */
const downTicks = new Map<string, number>();

/** The HTTP status the host attached to a failed host call, or null. */
export function financeErrorStatus(error: unknown): number | null {
  const e = error as { data?: { httpStatus?: unknown }; httpStatus?: unknown; status?: unknown } | null;
  const status = e?.data?.httpStatus ?? e?.httpStatus ?? e?.status;
  return typeof status === "number" ? status : null;
}

/** True when a failed host call says more about the host than about the row: no status, 429 or 5xx. */
export function financeErrorIsTransient(error: unknown): boolean {
  const status = financeErrorStatus(error);
  return status === null || status === 429 || status >= 500;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 300);

/** One tick of a finance outbox. Throws only when reading the rows fails. */
export async function runFinanceOutbox<Row extends Record<string, unknown>>(ctx: PluginContext, options: FinanceOutboxOptions<Row>): Promise<FinanceOutboxResult> {
  const result: FinanceOutboxResult = { sent: 0, conflicts: 0, failed: 0, parked: 0, skipped: false, hostDown: false };
  if (running.has(options.name)) return { ...result, skipped: true };
  if (typeof ctx.finance?.recordEvent !== "function") {
    // An older host: nothing can be sent and no row is at fault, so no attempt is counted.
    ctx.logger.warn("Finance outbox skipped: this host has no finance client", { outbox: options.name });
    return { ...result, skipped: true };
  }
  running.add(options.name);
  try {
    const a = options.alias ? `${options.alias}.` : "";
    const col = options.syncedColumn ?? "finance_synced_at";
    const attempts = options.attemptsColumn ?? "finance_attempts";
    const errorCol = options.errorColumn ?? "finance_error";
    const limit = Math.max(1, Math.min(options.limit ?? FINANCE_OUTBOX_LIMIT, FINANCE_OUTBOX_LIMIT));
    const order = [`${a}created_at`, ...options.keys.map((k) => `${a}${k}`)].join(", ");
    const pending = `${a}${col} IS NULL AND ${options.cutoverExpr ?? `${a}created_at`} >= $1::timestamptz${options.extraWhere ? ` AND ${options.extraWhere}` : ""}`;
    const params = [options.cutover, ...(options.extraParams ?? [])];
    const rows = await ctx.db.query<Row>(
      `SELECT ${options.select} FROM ${options.from} WHERE ${pending} AND ${a}${attempts} < ${FINANCE_OUTBOX_MAX_ATTEMPTS} ORDER BY ${order} LIMIT ${limit}`,
      params,
    );
    const where = `${options.keys.map((k, i) => `${k} = $${i + 1}`).join(" AND ")} AND ${col} IS NULL`;
    const keyValues = (row: Row) => options.keys.map((k) => row[k]);
    const mark = (row: Row) => ctx.db.execute(`UPDATE ${options.table} SET ${col} = now() WHERE ${where}`, keyValues(row));
    /** Stores the error; adds 1 to the attempts only when `count`. */
    const recordFailure = async (row: Row, key: string, error: unknown, count = true) => {
      const status = financeErrorStatus(error);
      const text = (status === null ? errorText(error) : `${status}: ${errorText(error)}`).slice(0, 300);
      try {
        await ctx.db.execute(
          `UPDATE ${options.table} SET ${count ? `${attempts} = ${attempts} + 1, ` : ""}${errorCol} = $${options.keys.length + 1} WHERE ${where}`,
          [...keyValues(row), text],
        );
      } catch (writeError) {
        ctx.logger.warn("Finance outbox could not record a failed attempt", { outbox: options.name, key, error: errorText(writeError) });
      }
    };
    // Rows that failed with no status, 429 or 5xx. They count only once the host has answered another row.
    const unclear: { row: Row; key: string; error: unknown }[] = [];
    let hostAnswered = false;
    let unclearInARow = 0;
    let stoppedForHost = false;
    for (const row of rows.slice(0, limit)) {
      let key = "";
      let event: PluginFinanceEventInput;
      try {
        event = options.toEvent(row);
        key = event.idempotencyKey;
      } catch (error) {
        // A row that cannot be mapped fails the same way every time: count it and go on.
        result.failed += 1;
        await recordFailure(row, key, error);
        ctx.logger.warn("Finance event could not be built from its row", { outbox: options.name, error: errorText(error) });
        continue;
      }
      try {
        await ctx.finance.recordEvent(event);
      } catch (error) {
        if (financeErrorStatus(error) === 409) {
          // Same key, other payload: final. Never retry with a changed payload.
          hostAnswered = true;
          unclearInARow = 0;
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
        if (financeErrorIsTransient(error)) {
          unclear.push({ row, key, error });
          unclearInARow += 1;
          ctx.logger.warn("Finance event not sent; the host may be unwell", { outbox: options.name, key, error: errorText(error) });
          if (unclearInARow >= 2) {
            stoppedForHost = true;
            break;
          }
          continue; // the next row is the probe
        }
        hostAnswered = true;
        unclearInARow = 0;
        await recordFailure(row, key, error);
        ctx.logger.warn("Finance event not sent; it is retried until it is parked", { outbox: options.name, key, error: errorText(error) });
        continue;
      }
      hostAnswered = true;
      unclearInARow = 0;
      try {
        await mark(row);
        result.sent += 1;
      } catch (markError) {
        // Sent but not marked: the next tick re-sends it and the host answers created: false. The database is in
        // trouble, so stop here.
        result.failed += 1;
        ctx.logger.warn("Finance outbox could not mark a sent row; it is re-sent next tick", { outbox: options.name, key, error: errorText(markError) });
        break;
      }
    }
    if (hostAnswered) {
      // The host is up: the unclear failures belong to their rows.
      downTicks.delete(options.name);
      for (const u of unclear) await recordFailure(u.row, u.key, u.error);
    } else if (unclear.length > 0) {
      result.hostDown = true;
      const ticks = (downTicks.get(options.name) ?? 0) + 1;
      downTicks.set(options.name, ticks);
      // While the host looks down, count only the oldest row, once every 60 ticks; the rest keep their error only.
      const countOldest = ticks % FINANCE_OUTBOX_DOWN_TICKS === 0;
      for (const [i, u] of unclear.entries()) await recordFailure(u.row, u.key, u.error, countOldest && i === 0);
      ctx.logger.warn("Finance outbox: the host gave no answer this tick", { outbox: options.name, ticksDown: ticks, stoppedEarly: stoppedForHost, countedOldest: countOldest });
    }
    try {
      const parked = await ctx.db.query<{ n: unknown }>(
        `SELECT count(*)::int AS n FROM ${options.from} WHERE ${pending} AND ${a}${attempts} >= ${FINANCE_OUTBOX_MAX_ATTEMPTS}`,
        params,
      );
      result.parked = Number(parked[0]?.n ?? 0);
      if (result.parked > 0) {
        ctx.logger.warn("Finance outbox has parked rows that are no longer sent", { outbox: options.name, parked: result.parked, maxAttempts: FINANCE_OUTBOX_MAX_ATTEMPTS });
      }
    } catch (error) {
      result.parked = null;
      ctx.logger.warn("Finance outbox could not count parked rows", { outbox: options.name, error: errorText(error) });
    }
    return result;
  } finally {
    running.delete(options.name);
  }
}

/** Companies one page of the company loop reads. */
export const FINANCE_COMPANY_PAGE = 100;
/** Default time one tick may spend on the company loop; the schedule is every minute. */
export const FINANCE_COMPANY_BUDGET_MS = 40_000;

export interface FinanceCompanyLoopOptions {
  /** Names the loop; its resume point is kept per name in this worker. */
  name: string;
  /** Company ids greater than `after`, ascending, at most `limit` (SQL: `company_id > $n ORDER BY company_id LIMIT n`). */
  page: (after: string, limit: number) => Promise<string[]>;
  /** Works one company. It should catch its own errors; one that escapes ends the tick and the loop resumes after it. */
  visit: (companyId: string) => Promise<void>;
  /** Time budget for one tick. Default 40 s. */
  budgetMs?: number;
  /** Default 100. */
  pageSize?: number;
  /** Clock, for tests. */
  now?: () => number;
}

export interface FinanceCompanyLoopResult {
  visited: number;
  /** False when the budget ran out; the next tick resumes after the last company visited. */
  complete: boolean;
}

const companyCursors = new Map<string, string>();

/**
 * Visits every company with pending outbox rows in a fixed order (ascending id), page by page, until there are none
 * left or the time budget runs out. A tick that runs out of time keeps its place, and the next tick resumes after the
 * last company it visited, so no company is skipped forever. Every tick visits at least one company. The place is
 * kept in memory: a worker restart starts again at the first company.
 */
export async function forEachFinanceCompany(options: FinanceCompanyLoopOptions): Promise<FinanceCompanyLoopResult> {
  const now = options.now ?? Date.now;
  const started = now();
  const budget = options.budgetMs ?? FINANCE_COMPANY_BUDGET_MS;
  const size = Math.max(1, options.pageSize ?? FINANCE_COMPANY_PAGE);
  let after = companyCursors.get(options.name) ?? "";
  let visited = 0;
  for (;;) {
    const ids = await options.page(after, size);
    for (const id of ids) {
      if (visited > 0 && now() - started >= budget) {
        companyCursors.set(options.name, after);
        return { visited, complete: false };
      }
      after = id;
      companyCursors.set(options.name, after);
      await options.visit(id);
      visited += 1;
    }
    if (ids.length < size) break;
  }
  companyCursors.delete(options.name);
  return { visited, complete: true };
}
