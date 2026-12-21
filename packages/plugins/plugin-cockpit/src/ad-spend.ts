/**
 * Ad spend per Paid-ads scope per day (PAR-21483 T6), copied from plugin-ads' `ads.spend.daily` event into `client_ad_spend`.
 * Same pattern as Billing's `invoice.paid` (`client-cost.ts` `recordPayment`): a plugin cannot read another plugin's tables.
 *
 * Each event carries the full spend of one scope, day and currency, so the upsert replaces the stored value (a restated day). `asOf` orders
 * two events for the same day: a late, older one never overwrites a newer value. Client ad spend is never written to `finance_events`: it is
 * the client's money (plan Q12). How the report shows it is in `cost-report-model.ts` (plan Q15).
 */
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { NAMESPACE } from "./namespace.js";

/** plugin-ads' event name (`plugin-ads/src/spend-event.ts`). */
export const ADS_SPEND_DAILY_EVENT = "ads.spend.daily";

const T = `${NAMESPACE}.client_ad_spend`;
const SCOPE = /^(own|(company|contact):[A-Za-z0-9_.:-]{1,120})$/;

export interface AdSpendDay {
  scopeKey: string;
  day: string;
  currency: string;
  spendMinor: number;
  asOf: string;
}

/** The event payload, checked; null when anything is missing or malformed (nothing is stored). */
export function parseAdSpend(payload: unknown, now: Date): AdSpendDay | null {
  const p = (payload ?? {}) as Record<string, unknown>;
  const scopeKey = typeof p.scopeKey === "string" ? p.scopeKey.trim() : "";
  const day = typeof p.day === "string" ? p.day.trim() : "";
  const currency = typeof p.currency === "string" ? p.currency.trim().toUpperCase() : "";
  const spendMinor = p.spendMinor;
  if (!SCOPE.test(scopeKey)) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) return null;
  if (!/^[A-Z]{3}$/.test(currency)) return null;
  if (typeof spendMinor !== "number" || !Number.isSafeInteger(spendMinor) || spendMinor < 0) return null;
  const at = typeof p.asOf === "string" ? Date.parse(p.asOf) : Number.NaN;
  return { scopeKey, day, currency, spendMinor, asOf: new Date(Number.isFinite(at) ? at : now.getTime()).toISOString() };
}

/** Stores one day's value (replacing an older read of the same day). True when a row was written. */
export async function recordAdSpend(ctx: PluginContext, companyId: string, row: AdSpendDay): Promise<boolean> {
  const result = await ctx.db.execute(
    `INSERT INTO ${T} AS s (company_id, scope_key, day, currency, spend_minor, as_of, updated_at) VALUES ($1, $2, $3::date, $4, $5, $6::timestamptz, now())
     ON CONFLICT (company_id, scope_key, day, currency) DO UPDATE SET spend_minor = EXCLUDED.spend_minor, as_of = EXCLUDED.as_of, updated_at = now()
     WHERE s.as_of <= EXCLUDED.as_of`,
    [companyId, row.scopeKey, row.day, row.currency, row.spendMinor, row.asOf],
  );
  return (result.rowCount ?? 0) > 0;
}

/** The `ads.spend.daily` handler. False when the event was refused or an older read was ignored. */
export async function onAdSpendDaily(ctx: PluginContext, event: Pick<PluginEvent, "companyId" | "payload">, now: Date): Promise<boolean> {
  if (!event.companyId) return false;
  const row = parseAdSpend(event.payload, now);
  if (!row) return false;
  return recordAdSpend(ctx, event.companyId, row);
}

export interface AdSpendByScope {
  scopeKey: string;
  currency: string;
  spendMinor: number;
}

/** Spend per scope and currency over `[fromDay, toDay)` (days, `YYYY-MM-DD`). */
export async function readAdSpend(ctx: PluginContext, companyId: string, fromDay: string, toDay: string): Promise<AdSpendByScope[]> {
  const rows = await ctx.db.query<Record<string, unknown>>(
    `SELECT scope_key, currency, sum(spend_minor)::text AS spend_minor FROM ${T} WHERE company_id = $1 AND day >= $2::date AND day < $3::date GROUP BY scope_key, currency LIMIT 5000`,
    [companyId, fromDay, toDay],
  );
  return rows.map((r) => ({ scopeKey: String(r.scope_key), currency: String(r.currency), spendMinor: Number(r.spend_minor) || 0 }));
}
