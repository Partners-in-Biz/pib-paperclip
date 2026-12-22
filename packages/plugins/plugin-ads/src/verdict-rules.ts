/** The seven-day verdict's rules (PAR-22254, spec PAR-22197 section 4): which seven days, and what each ad gets. Pure. */
import { addDays } from "./dates.js";
import { formatMoney } from "./money.js";
import { computeFatigue, computeWinner, DEFAULT_VARIANT_CONFIG, type AdDailyRow, type VariantConfig } from "./variants.js";

export const WINDOW_DAYS = 7;
export const MIN_SPEND_DAYS = 5;
/** Without a lead, an ad is given this many times the campaign's cost per lead before it is paused. */
const NO_LEAD_FACTOR = 2;
/** An ad up to this much dearer than the winner is kept. */
const NEAR_WINNER = 1.3;

const CONFIG: VariantConfig = { ...DEFAULT_VARIANT_CONFIG, windowDays: WINDOW_DAYS };

export type Verdict = "too_little_data" | "remake" | "pause" | "keep";

export interface Window {
  start: string;
  end: string;
}

export type WindowState =
  /** Seven finished days with enough spend. */
  | { state: "full"; window: Window }
  /** A window that has not finished. */
  | { state: "waiting" }
  /** Every window had too few days with spend (`best` is the one with the most, the first of equals), or there was no spend at all. */
  | { state: "none"; best: Window | null };

/**
 * The first window of seven full days that had spend on at least five. It starts on a day with spend; after a dropped one the next starts on the next
 * day with spend, also inside the dropped week, so a test switch-on just before the launch costs nothing. `spendDays` is sorted, oldest first.
 */
export function pickWindow(spendDays: string[], today: string): WindowState {
  let best: Window | null = null;
  let most = 0;
  for (const start of spendDays) {
    const window: Window = { start, end: addDays(start, WINDOW_DAYS - 1) };
    if (window.end >= today) return { state: "waiting" };
    const days = spendDays.filter((d) => d >= window.start && d <= window.end).length;
    if (days >= MIN_SPEND_DAYS) return { state: "full", window };
    if (days > most) [best, most] = [window, days];
  }
  return { state: "none", best };
}

/** One ad over the window. In `days`, `conversions` is the campaign's own event only. */
export interface AdWindow {
  adExternalId: string;
  days: AdDailyRow[];
  /** Over the whole window: Meta's own total, never a sum or a mean of days. */
  frequency: number;
}

export interface JudgedAd {
  adExternalId: string;
  verdict: Verdict;
  winner: boolean;
  reason: string;
  spendMinor: number;
  impressions: number;
  clicks: number;
  leads: number | null;
  costPerLeadMinor: number | null;
  frequency: number;
}

/**
 * Every ad of one campaign, judged together on one window. `countable` is false when Meta's answer has no mapping for the campaign's event: then
 * nobody can say how many leads an ad had, which is not the same as none. `complete` is false when the campaign ended without a full window.
 */
export function judgeAds(ads: AdWindow[], input: { window: Window; currency: string; countable: boolean; complete: boolean }): JudgedAd[] {
  const { window, currency } = input;
  const seen = ads.map((ad) => {
    const sum = (key: "spend_minor" | "impressions" | "clicks" | "conversions") => ad.days.reduce((n, d) => n + d[key], 0);
    const spend = sum("spend_minor");
    const leads = sum("conversions");
    const impressions = sum("impressions");
    const tired = computeFatigue(ad.days.map((d) => ({ ...d, frequency: ad.frequency })), CONFIG, window.end);
    return { ad, spend, leads, impressions, clicks: sum("clicks"), cpl: leads > 0 ? spend / leads : null, tired };
  });
  type Seen = (typeof seen)[number];
  const compared = seen.filter((s) => input.countable && !s.tired && s.impressions >= CONFIG.minImpressions && s.leads >= CONFIG.minConversions);
  const comparedDays = compared.flatMap((s) => s.ad.days);
  const best = compared.find((s) => computeWinner(s.ad.days, comparedDays, CONFIG, window.end));
  const allLeads = seen.reduce((n, s) => n + s.leads, 0);
  const campaignCpl = allLeads > 0 ? seen.reduce((n, s) => n + s.spend, 0) / allLeads : null;
  const money = (minor: number) => formatMoney(minor, currency);

  const verdictOf = (s: Seen): [Verdict, string] => {
    if (!input.complete) return ["too_little_data", `The campaign ended without seven days that had spend on at least ${MIN_SPEND_DAYS}.`];
    if (s.impressions < CONFIG.minImpressions) return ["too_little_data", `Under ${CONFIG.minImpressions} impressions.`];
    if (s.tired) return ["remake", `Tired: the click rate fell ${CONFIG.consecutiveDays} days in a row, and people saw it ${s.ad.frequency.toFixed(1)} times on average.`];
    if (!input.countable) return ["too_little_data", "The results for this campaign's event cannot be counted from Meta's numbers."];
    if (s.leads === 0 && campaignCpl !== null && s.spend >= NO_LEAD_FACTOR * campaignCpl) return ["pause", `No leads for ${money(s.spend)}. The campaign's cost per lead is ${money(campaignCpl)}.`];
    if (s.leads < CONFIG.minConversions) return ["too_little_data", `Under ${CONFIG.minConversions} leads.`];
    if (!best) return ["keep", "No other ad had enough data to compare it with, so it is not a winner."];
    if (s === best) return ["keep", `Winner: the lowest cost per lead of the ${compared.length} ads compared.`];
    const pct = best.cpl! > 0 ? `${Math.round((s.cpl! / best.cpl! - 1) * 100)}% dearer` : "dearer";
    if (s.cpl! <= NEAR_WINNER * best.cpl!) return ["keep", `Close to the winner (${pct} per lead).`];
    return ["pause", `${pct[0]!.toUpperCase()}${pct.slice(1)} per lead than the winner.`];
  };

  return seen.map((s) => {
    const [verdict, reason] = verdictOf(s);
    return {
      adExternalId: s.ad.adExternalId,
      verdict,
      winner: input.complete && s === best,
      reason,
      spendMinor: s.spend,
      impressions: s.impressions,
      clicks: s.clicks,
      leads: input.countable ? s.leads : null,
      costPerLeadMinor: input.countable && s.cpl !== null ? Math.round(s.cpl) : null,
      frequency: s.ad.frequency,
    };
  });
}
