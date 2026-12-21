/**
 * The lead-data spend ledger and the one pilot counter (W2-16, PAR-21563; plan PAR-20807 17.4 and 17.7, PAR-21470 17.12
 * items 10 and 15). Migration 005. Monthly caps are cut: one counter per company, cap key `pilot`.
 *
 * - Money is gross ZAR cents. A USD price is converted at the day's rate, plus `USD_UPLIFT_PCT` (card and VAT), rounded up.
 * - **Reserve** before every paid call, two statements in this order: (a) INSERT a ledger row `reserved`; (b) one conditional
 *   UPDATE of the counter `WHERE spent_cents + $r <= cap_cents`, which also adds the ledger id to `open_ids`. Accepted on
 *   `rowCount = 1`, else the row is marked `refused`. No counter row is a cap of 0: refused. Two workers cannot both pass the
 *   last cents: Postgres serialises the UPDATE on the row and re-checks the condition.
 * - A run with `source_runs.cap_cents` is checked first (one read; a run is worked by one lease holder at a time). A read that
 *   fails throws `SpendError`: nothing is reserved and the call is not made.
 * - **Settle** at most the reserve (`LEAST`, and a CHECK). **Release** gives a reservation back when nothing was charged.
 * - **Sweep** (job, every 5 minutes): a `reserved` row older than 15 minutes is released. The counter gives the cents back only
 *   when it holds the id in `open_ids`, so a process that died between (a) and (b) never lowers the counter.
 * - Every crash window errs towards over-counting (refuse more, never spend more).
 * - A person's manual entry (a CIPC purchase already paid) counts at once, also above the cap: counter first, then the row.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { NAMESPACE } from "./namespace.js";

export const PILOT_CAP_KEY = "pilot";
/** Card and VAT uplift on a USD price (17.12 item 10). */
export const USD_UPLIFT_PCT = 10;
/** A reservation older than this is swept. */
export const SWEEP_AFTER_MINUTES = 15;
/** R100,000: a cap above it is a typing error. */
export const MAX_CAP_CENTS = 10_000_000;
/** One manual entry or one call above R50,000 is a typing error. */
export const MAX_ENTRY_CENTS = 5_000_000;
export const SPEND_SWEEP_JOB_KEY = "sweep-spend-reservations";
export const SPEND_SWEEP_JOB_SCHEDULE = "*/5 * * * *";
export const SPEND_CAP_OWNER_ONLY = "Only the company owner can set the spend cap. An agent cannot.";
export const SPEND_RECORD_PERSON_ONLY = "Only a signed-in person can record a purchase. An agent cannot.";

/** A read failed or an input was refused. Nothing was spent and nothing was written. */
export class SpendError extends Error {}

export type Price = { currency: "ZAR"; amountMinor: number } | { currency: "USD"; amountMinor: number; zarPerUsd: number; fxDate: string };

const isWhole = (n: unknown, max = MAX_ENTRY_CENTS): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= max;
const SOURCE_KEY = /^[a-z0-9_:-]{1,80}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Gross ZAR cents for one price. ZAR is taken as gross; USD cents x rate x (1 + uplift), rounded up. Pure. */
export function grossZarCents(price: Price): number {
  if (!isWhole(price.amountMinor)) throw new SpendError("The price must be whole cents, 0 or more.");
  if (price.currency === "ZAR") return price.amountMinor;
  if (price.currency !== "USD") throw new SpendError("The currency must be ZAR or USD.");
  if (typeof price.zarPerUsd !== "number" || !Number.isFinite(price.zarPerUsd) || price.zarPerUsd <= 0 || price.zarPerUsd > 1000) throw new SpendError("A USD price needs the rate of the day (ZAR per USD).");
  if (typeof price.fxDate !== "string" || !DATE.test(price.fxDate)) throw new SpendError("A USD price needs the date of the rate (YYYY-MM-DD).");
  // Rounded to 6 places first, so 0.1-style float noise never adds a cent.
  const cents = Math.ceil(Number((price.amountMinor * price.zarPerUsd * (100 + USD_UPLIFT_PCT) / 100).toFixed(6)));
  if (cents > MAX_ENTRY_CENTS) throw new SpendError("The amount is too large for one entry.");
  return cents;
}

export interface PilotCap {
  capCents: number;
  spentCents: number;
  setBy: string | null;
  setAt: string | null;
}

/** The company's pilot counter. No row is cap 0, spent 0. Throws `SpendError` when the read fails. */
export async function readPilotCap(ctx: PluginContext, companyId: string): Promise<PilotCap> {
  let rows: Array<{ cap_cents: number; spent_cents: number; set_by: string | null; set_at: string | null }>;
  try {
    rows = await ctx.db.query(`SELECT cap_cents, spent_cents, set_by, set_at FROM ${NAMESPACE}.spend_caps WHERE company_id = $1 AND cap_key = $2`, [companyId, PILOT_CAP_KEY]);
  } catch (error) {
    throw new SpendError(`The spend cap could not be read, so nothing is spent: ${error instanceof Error ? error.message : String(error)}`);
  }
  const r = rows[0];
  return { capCents: r?.cap_cents ?? 0, spentCents: r?.spent_cents ?? 0, setBy: r?.set_by ?? null, setAt: r?.set_at ?? null };
}

export interface ReserveInput {
  sourceKey: string;
  price: Price;
  /** Calls priced together (default 1); the reserve is units x the gross unit price. */
  units?: number;
  runId?: string | null;
  actor: string;
}
export type ReserveResult = { ok: true; ledgerId: string; reservedCents: number } | { ok: false; ledgerId: string; reason: "pilot_cap" | "run_cap"; reservedCents: number };

/** One ledger row. */
async function insertLedger(ctx: PluginContext, row: { id: string; companyId: string; kind: "call" | "manual"; sourceKey: string; runId: string | null; units: number; cents: number; status: "reserved" | "refused" | "settled"; reason: string | null; price: Price; note: string | null; actor: string }) {
  const usd = row.price.currency === "USD" ? row.price : null;
  await ctx.db.execute(
    `INSERT INTO ${NAMESPACE}.spend_ledger (id, company_id, cap_key, kind, source_key, run_id, units, reserved_cents, settled_cents, status, reason, price_currency, price_minor, fx_rate, fx_date, note, actor)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::numeric, $15::date, $16, $17)`,
    [row.id, row.companyId, PILOT_CAP_KEY, row.kind, row.sourceKey, row.runId, row.units, row.cents, row.status === "settled" ? row.cents : null, row.status, row.reason, row.price.currency, row.price.amountMinor, usd ? String(usd.zarPerUsd) : null, usd ? usd.fxDate : null, row.note, row.actor],
  );
}

/** Spend of a run so far: settled plus still reserved. Throws `SpendError` when the read fails. */
async function runHeadroom(ctx: PluginContext, companyId: string, runId: string): Promise<{ capCents: number | null; usedCents: number }> {
  let rows: Array<{ cap_cents: number | null; used: number }>;
  try {
    rows = await ctx.db.query(
      `SELECT r.cap_cents, (SELECT coalesce(sum(coalesce(l.settled_cents, l.reserved_cents)), 0)::int FROM ${NAMESPACE}.spend_ledger l WHERE l.run_id = r.id AND l.status IN ('reserved', 'settled')) AS used
         FROM ${NAMESPACE}.source_runs r WHERE r.company_id = $1 AND r.id = $2`,
      [companyId, runId],
    );
  } catch (error) {
    throw new SpendError(`The run cap could not be read, so nothing is spent: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!rows[0]) throw new SpendError("The run was not found in this company, so nothing is spent.");
  return { capCents: rows[0].cap_cents, usedCents: Number(rows[0].used) };
}

/** Reserve before a paid call. Call nothing unless `ok`. */
export async function reserveSpend(ctx: PluginContext, companyId: string, input: ReserveInput): Promise<ReserveResult> {
  if (!SOURCE_KEY.test(input.sourceKey)) throw new SpendError("sourceKey must be a source key (a-z, 0-9, _ : -).");
  const units = input.units ?? 1;
  if (!Number.isInteger(units) || units < 1 || units > 10_000) throw new SpendError("units must be a whole number from 1.");
  const cents = grossZarCents(input.price) * units;
  if (cents > MAX_ENTRY_CENTS) throw new SpendError("The amount is too large for one reservation.");
  const runId = input.runId ?? null;
  const id = randomUUID();
  const row = { id, companyId, kind: "call" as const, sourceKey: input.sourceKey, runId, units, cents, price: input.price, note: null, actor: input.actor };
  if (runId) {
    const run = await runHeadroom(ctx, companyId, runId);
    if (run.capCents !== null && run.usedCents + cents > run.capCents) {
      await insertLedger(ctx, { ...row, status: "refused", reason: "run_cap" });
      return { ok: false, ledgerId: id, reason: "run_cap", reservedCents: cents };
    }
  }
  // (a) The row first: a crash after it leaves a reservation the sweeper releases without touching the counter.
  await insertLedger(ctx, { ...row, status: "reserved", reason: null });
  // (b) The one authoritative counter.
  const { rowCount } = await ctx.db.execute(
    `UPDATE ${NAMESPACE}.spend_caps SET spent_cents = spent_cents + $3, open_ids = array_append(open_ids, $4), updated_at = now()
      WHERE company_id = $1 AND cap_key = $2 AND spent_cents + $3 <= cap_cents`,
    [companyId, PILOT_CAP_KEY, cents, id],
  );
  if (rowCount === 1) return { ok: true, ledgerId: id, reservedCents: cents };
  await ctx.db.execute(`UPDATE ${NAMESPACE}.spend_ledger SET status = 'refused', reason = 'pilot_cap', updated_at = now() WHERE id = $1 AND status = 'reserved'`, [id]);
  return { ok: false, ledgerId: id, reason: "pilot_cap", reservedCents: cents };
}

/**
 * Brings the counter in line with one ledger row that is no longer `reserved`: gives back the unused cents (all of a
 * released or refused row, the reserve minus the settled amount of a settled row) and drops the id from `open_ids`. Runs
 * only while the counter holds the id, so a second run changes nothing.
 */
async function applyToCounter(ctx: PluginContext, ledgerId: string): Promise<number> {
  const { rowCount } = await ctx.db.execute(
    `UPDATE ${NAMESPACE}.spend_caps AS c
        SET spent_cents = GREATEST(c.spent_cents - (l.reserved_cents - coalesce(l.settled_cents, 0)), 0), open_ids = array_remove(c.open_ids, l.id), updated_at = now()
       FROM ${NAMESPACE}.spend_ledger AS l
      WHERE l.id = $1 AND l.status <> 'reserved' AND c.company_id = l.company_id AND c.cap_key = l.cap_key AND l.id = ANY(c.open_ids)`,
    [ledgerId],
  );
  return rowCount ?? 0;
}

/** Settles a reservation at the real cost, at most the reserve. Returns the settled cents (clipped to the reserve). */
export async function settleSpend(ctx: PluginContext, companyId: string, ledgerId: string, actualCents: number): Promise<{ settled: true; clipped: boolean }> {
  if (!isWhole(actualCents)) throw new SpendError("The cost must be whole cents, 0 or more.");
  const { rowCount } = await ctx.db.execute(
    `UPDATE ${NAMESPACE}.spend_ledger SET status = 'settled', settled_cents = LEAST($3, reserved_cents), reason = CASE WHEN $3 > reserved_cents THEN 'clipped_to_reserve' END, updated_at = now()
      WHERE id = $1 AND company_id = $2 AND status = 'reserved'`,
    [ledgerId, companyId, actualCents],
  );
  if (rowCount !== 1) throw new SpendError("That reservation is not open (settled, released, refused or swept).");
  await applyToCounter(ctx, ledgerId);
  await ctx.db.execute(
    `UPDATE ${NAMESPACE}.source_runs AS r SET cost_cents = r.cost_cents + l.settled_cents FROM ${NAMESPACE}.spend_ledger AS l WHERE l.id = $1 AND r.id = l.run_id AND r.company_id = l.company_id`,
    [ledgerId],
  );
  const rows = await ctx.db.query<{ clipped: boolean }>(`SELECT reason IS NOT NULL AS clipped FROM ${NAMESPACE}.spend_ledger WHERE id = $1`, [ledgerId]);
  return { settled: true, clipped: rows[0]?.clipped === true };
}

/** Gives a reservation back: the call was not made or not charged. */
export async function releaseSpend(ctx: PluginContext, companyId: string, ledgerId: string): Promise<{ released: boolean }> {
  const { rowCount } = await ctx.db.execute(`UPDATE ${NAMESPACE}.spend_ledger SET status = 'released', reason = 'not_charged', updated_at = now() WHERE id = $1 AND company_id = $2 AND status = 'reserved'`, [ledgerId, companyId]);
  if (rowCount !== 1) return { released: false };
  await applyToCounter(ctx, ledgerId);
  return { released: true };
}

/**
 * Releases every `reserved` row older than 15 minutes, then brings the counter in line with every id it still holds whose
 * row is no longer reserved (also a settle or release that died between its two statements). A failed read throws: nothing
 * more is released in that tick.
 */
export async function sweepSpend(ctx: PluginContext, limit = 500): Promise<{ swept: number; counted: number }> {
  const { rowCount } = await ctx.db.execute(
    `UPDATE ${NAMESPACE}.spend_ledger SET status = 'released', reason = 'swept', updated_at = now() WHERE status = 'reserved' AND kind = 'call' AND created_at < now() - ($1::int * interval '1 minute')`,
    [SWEEP_AFTER_MINUTES],
  );
  let open: Array<{ id: string }>;
  try {
    open = await ctx.db.query<{ id: string }>(
      `SELECT l.id FROM ${NAMESPACE}.spend_caps AS c JOIN ${NAMESPACE}.spend_ledger AS l ON l.id = ANY(c.open_ids) AND l.company_id = c.company_id AND l.status <> 'reserved' LIMIT $1`,
      [limit],
    );
  } catch (error) {
    throw new SpendError(`The open reservations could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  let counted = 0;
  for (const { id } of open) counted += await applyToCounter(ctx, id);
  return { swept: rowCount ?? 0, counted };
}

/** Sets the pilot cap (the caller checked the owner). May be below what is spent: every later reserve is then refused. */
export async function setSpendCap(ctx: PluginContext, companyId: string, actor: string, input: { capCents?: unknown }): Promise<PilotCap> {
  if (!isWhole(input.capCents, MAX_CAP_CENTS)) throw new SpendError(`capCents must be whole ZAR cents from 0 to ${MAX_CAP_CENTS}.`);
  await ctx.db.execute(
    `INSERT INTO ${NAMESPACE}.spend_caps (company_id, cap_key, cap_cents, set_by, set_at) VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (company_id, cap_key) DO UPDATE SET cap_cents = EXCLUDED.cap_cents, set_by = EXCLUDED.set_by, set_at = now(), updated_at = now()`,
    [companyId, PILOT_CAP_KEY, input.capCents, actor],
  );
  return readPilotCap(ctx, companyId);
}

/**
 * A person records a purchase already paid (a CIPC extract): it counts on the pilot counter at once, also above the cap.
 * Counter first, then the row: a crash between them over-counts, never under-counts.
 */
export async function recordManualSpend(ctx: PluginContext, companyId: string, actor: string, input: Record<string, unknown>): Promise<{ ledgerId: string; cents: number; pilot: PilotCap }> {
  const sourceKey = typeof input.sourceKey === "string" ? input.sourceKey.trim() : "";
  if (!SOURCE_KEY.test(sourceKey)) throw new SpendError("sourceKey must be a source key, for example native:cipc.");
  const note = typeof input.note === "string" ? input.note.trim().slice(0, 500) : "";
  if (!note) throw new SpendError("note is required: what was bought, and where.");
  const units = input.units === undefined ? 1 : input.units;
  if (typeof units !== "number" || !Number.isInteger(units) || units < 1 || units > 10_000) throw new SpendError("units must be a whole number from 1.");
  const price = (input.currency === "USD"
    ? { currency: "USD", amountMinor: input.amountMinor, zarPerUsd: input.zarPerUsd, fxDate: input.fxDate }
    : input.currency === undefined || input.currency === "ZAR" ? { currency: "ZAR", amountMinor: input.amountMinor } : { currency: input.currency, amountMinor: input.amountMinor }) as Price;
  const cents = grossZarCents(price);
  if (cents < 1) throw new SpendError("The amount must be at least 1 cent.");
  const id = randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${NAMESPACE}.spend_caps AS c (company_id, cap_key, spent_cents, open_ids) VALUES ($1, $2, $3, ARRAY[$4]::text[])
     ON CONFLICT (company_id, cap_key) DO UPDATE SET spent_cents = c.spent_cents + EXCLUDED.spent_cents, open_ids = array_append(c.open_ids, $4), updated_at = now()`,
    [companyId, PILOT_CAP_KEY, cents, id],
  );
  await insertLedger(ctx, { id, companyId, kind: "manual", sourceKey, runId: null, units, cents, status: "settled", reason: null, price, note, actor });
  await applyToCounter(ctx, id);
  return { ledgerId: id, cents, pilot: await readPilotCap(ctx, companyId) };
}
