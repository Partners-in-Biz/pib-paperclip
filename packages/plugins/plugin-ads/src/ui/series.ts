/** Pure helpers for the page: chart data, tones and wording. Kept out of the component so they are tested without a browser. */
import type { ToneInput } from "@partnersinbiz/pib-plugin-ui";
import type { BudgetInfo, Summary } from "./types.js";

/** Daily spend of one currency (the first one present) as labelled points for a trend chart; days with no row are zero. */
export function spendSeries(daily: Summary | null | undefined, days = 30): { currency: string | null; labels: string[]; values: number[]; others: number } {
  if (!daily || daily.groups.length === 0) return { currency: null, labels: [], values: [], others: 0 };
  const currency = daily.groups[0]!.currency;
  const byDay = new Map<string, number>();
  let others = 0;
  for (const g of daily.groups) {
    if (g.currency !== currency) {
      others += 1;
      continue;
    }
    byDay.set(g.key, (byDay.get(g.key) ?? 0) + g.spendMinor);
  }
  const labels: string[] = [];
  const values: number[] = [];
  const until = Date.parse(`${daily.period.until}T00:00:00Z`);
  for (let i = days - 1; i >= 0; i -= 1) {
    const day = new Date(until - i * 86_400_000).toISOString().slice(0, 10);
    labels.push(day.slice(5));
    values.push((byDay.get(day) ?? 0) / 100);
  }
  return { currency, labels, values, others };
}

export function budgetToneOf(b: Pick<BudgetInfo, "state">): ToneInput {
  return b.state === "over" ? "bad" : b.state === "alert" ? "warn" : b.state === "watch" ? "warn" : b.state === "no_cap" ? "neutral" : "ok";
}

export const BUDGET_STATE_TEXT: Record<BudgetInfo["state"], string> = {
  no_cap: "No cap set",
  ok: "On track",
  watch: "Spending ahead of the month",
  alert: "Budget nearly used",
  over: "Budget used up",
};

export function statusTone(status: string): ToneInput {
  if (status === "executed" || status === "cleared" || status === "approved") return "ok";
  if (status === "failed" || status === "rejected") return "bad";
  if (status === "needs_changes" || status === "in_review" || status === "executing") return "warn";
  return "neutral";
}

export function connectionTone(status: string): ToneInput {
  return status === "connected" ? "ok" : status === "expiring" ? "warn" : status === "needs_reconnect" ? "bad" : "neutral";
}

export const CONNECTION_TEXT: Record<string, string> = { connected: "Connected", expiring: "Expiring soon", needs_reconnect: "Sign in again", disabled: "Removed" };

/** `12.5` from `1250` minor units for an input box, and back: money fields take major units like a person writes them. */
export function minorFromInput(text: string, exponent = 2): number | null {
  const t = text.trim().replace(/\s/g, "").replace(",", ".");
  if (!/^\d+(\.\d{1,3})?$/.test(t)) return null;
  const [whole, frac = ""] = t.split(".");
  return Number(whole) * 10 ** exponent + Number(frac.padEnd(exponent, "0").slice(0, exponent));
}

export function inputFromMinor(minor: number | null, exponent = 2): string {
  if (minor === null) return "";
  const scale = 10 ** exponent;
  return `${Math.floor(minor / scale)}${exponent ? `.${String(minor % scale).padStart(exponent, "0")}` : ""}`;
}

/** Largest cap the server accepts, in minor units (campaign-caps.ts). */
export const CAP_MAX_MINOR = 100_000_000_000;

/** Strict major -> minor for a campaign cap. Never rounds or truncates: more decimals than the currency has, zero, negatives and junk give null. */
export function capMinorFromInput(text: string, exponent = 2): number | null {
  const t = text.trim().replace(/\s/g, "").replace(",", ".");
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const [whole, frac = ""] = t.split(".");
  if (frac.length > exponent) return null;
  const minor = Number(whole + frac.padEnd(exponent, "0"));
  if (!Number.isSafeInteger(minor) || minor <= 0 || minor > CAP_MAX_MINOR) return null;
  return minor;
}

/** The second-step line shown before a cap is sent: both the major amount and the minor units. */
export function capConfirmText(name: string, currency: string, exponent: number, capMinor: number): string {
  return `You are setting ${currency} ${inputFromMinor(capMinor, exponent)} (${capMinor} minor units) on ${name}`;
}

export const ACTION_TEXT: Record<string, string> = {
  "write.executed": "Ran an approved change",
  "write.failed": "A change did not complete",
  "write.refused": "Refused to run a change",
  "proposal.created": "Proposed a change",
  "proposal.approved": "Approved a change",
  "proposal.rejected": "Refused a change",
  "proposal.cancelled": "Cancelled a change",
  "proposal.expired": "A change expired",
  "proposal.done_manually": "Marked a change done by hand",
  "writes.enabled": "Switched changes on",
  "writes.disabled": "Switched changes off",
  "budget.cap_set": "Set the monthly cap",
  "budget.month_cap_set": "Set one month's cap",
  "signoffs.set": "Changed who must sign",
  "connection.created": "Connected a platform",
  "connection.removed": "Removed a connection",
  "connection.needs_reconnect": "A connection needs signing in again",
  "account.registered": "Registered an ad account",
  "account.removed": "Removed an ad account",
  pause_requested: "Asked to pause ads",
  "alert.raised": "Raised an alert",
};

/** One press of the cap button: first press asks to confirm, second press writes. Returns what the modal should do next. */
export async function capSubmitStep(
  campaign: { accountId: string; campaignExternalId: string },
  minor: number | null,
  confirming: boolean,
  run: (key: "ads.set-campaign-cap", params: Record<string, unknown>, success: string) => Promise<unknown>,
): Promise<"invalid" | "confirm" | "done"> {
  if (minor === null) return "invalid";
  if (!confirming) return "confirm";
  await run("ads.set-campaign-cap", { accountId: campaign.accountId, campaignExternalId: campaign.campaignExternalId, capMinor: minor }, "Cap set");
  return "done";
}

/** Meta's public Ad Library, searched for a name. A person looks there; nothing is read from it by the plugin. */
export function adLibraryUrl(search: string, country: string | undefined): string {
  const q = new URLSearchParams({ active_status: "active", ad_type: "all", country: country ?? "ALL", q: search.trim(), search_type: "keyword_unordered" });
  return `https://www.facebook.com/ads/library/?${q.toString()}`;
}

/** Every key the worker's `missingOf` can return, in words. */
const MISSING_WORDS: Record<string, string> = {
  accountId: "ad account",
  totalBudgetMinor: "total budget",
  startDate: "start date",
  endDate: "end date",
  pageId: "Facebook Page",
  pixelId: "pixel",
  event: "what counts as a result",
  landingUrl: "landing page",
  countries: "countries",
  ageMin: "youngest age",
  ageMax: "oldest age",
  specialAdCategories: "special ad categories",
  "a checked source": "a checked source",
  draftAds: "draft ads",
};
export const missingWords = (key: string): string => MISSING_WORDS[key] ?? codeWords(key);

/** `SUBMIT_APPLICATION` as `Submit application`: the pixel events and button types of Meta. */
export function codeWords(code: string): string {
  const text = code.replace(/_/g, " ").toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}
