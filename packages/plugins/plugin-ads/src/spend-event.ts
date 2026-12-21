/**
 * Ad spend per scope per day for the Cockpit cost report (PAR-21483 T6).
 *
 * A plugin cannot read another plugin's tables, so the Cockpit keeps its own copy, fed by `ads.spend.daily`: one event per scope, day and
 * currency with the FULL spend of that day (never a delta), so a restated day simply replaces the Cockpit's value. `asOf` is when the value
 * was read here; the Cockpit keeps the newest read when two events for the same day arrive out of order.
 *
 * Sent after each sync (the days that sync read) and again by the daily `resend-ad-spend` job for the last 35 days, which heals any event
 * the Cockpit missed (it was off, a deploy, a dropped delivery) and fills a month once the Cockpit side is first installed.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { table } from "./db.js";
import { addDays, todayIn } from "./dates.js";
import type { AdsRuntime } from "./runtime.js";

/** The event name; the host delivers it as `plugin.partnersinbiz.ads.ads.spend.daily`. Cockpit holds the same constant. */
export const ADS_SPEND_DAILY_EVENT = "ads.spend.daily";
/** How far back the daily resend reaches: a whole month plus a few days, so a closed month stays healable early in the next one. */
export const RESEND_DAYS = 35;

export interface AdSpendDaily {
  /** `own`, `company:<crm id>` or `contact:<crm id>`. */
  scopeKey: string;
  /** `YYYY-MM-DD`, the ad account's own day. */
  day: string;
  currency: string;
  /** The whole day's spend in minor units of `currency` (all campaigns of all accounts in the scope). */
  spendMinor: number;
  /** When this value was read (ISO). */
  asOf: string;
}

/** The stored spend per scope, day and currency between two days (inclusive). Scoped by `company_id` on both tables. */
export async function scopeDailySpend(ctx: PluginContext, companyId: string, since: string, until: string): Promise<Array<Omit<AdSpendDaily, "asOf">>> {
  const rows = await ctx.db.query<Record<string, unknown>>(
    `SELECT a.scope_key, d.day::text AS day, upper(d.currency) AS currency, sum(d.spend_minor)::text AS spend_minor
       FROM ${table(ctx, "daily")} d JOIN ${table(ctx, "ad_accounts")} a ON a.id = d.account_id AND a.company_id = $1
      WHERE d.company_id = $1 AND d.day >= $2::date AND d.day <= $3::date
      GROUP BY a.scope_key, d.day, upper(d.currency)
      ORDER BY 2, 1, 3
      LIMIT 20000`,
    [companyId, since, until],
  );
  return rows.map((r) => ({ scopeKey: String(r.scope_key), day: String(r.day), currency: String(r.currency), spendMinor: Math.round(Number(r.spend_minor) || 0) }));
}

/**
 * Sends one `ads.spend.daily` per scope, day and currency held for the last `days` days (today included, in the company's timezone, plus one
 * day ahead because an account in another timezone may already be on tomorrow). A failed send is logged and counted, never thrown: the
 * resend job heals it.
 */
export async function emitAdSpend(rt: AdsRuntime, days: number): Promise<{ sent: number; failed: number }> {
  const today = todayIn(rt.config.timezone, rt.now());
  const since = addDays(today, -(Math.max(1, Math.floor(days)) - 1) - 1);
  const until = addDays(today, 1);
  const asOf = rt.now().toISOString();
  const out = { sent: 0, failed: 0 };
  for (const row of await scopeDailySpend(rt.ctx, rt.companyId, since, until)) {
    try {
      await rt.ctx.events.emit(ADS_SPEND_DAILY_EVENT, rt.companyId, { ...row, asOf } satisfies AdSpendDaily);
      out.sent += 1;
    } catch (error) {
      out.failed += 1;
      if (out.failed === 1) rt.ctx.logger.info("Ad spend event not sent", { companyId: rt.companyId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return out;
}
