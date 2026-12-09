/**
 * Amazon Advertising API (LWA OAuth2 + Reporting v1) & KDP Ad Optimization Engine.
 * Supports:
 * - Official LWA token refresh + NA/EU/FE Amazon Ads API campaign reads
 * - Day-1 Amazon Ads Campaign CSV importer (works even before LWA OAuth approval)
 * - Governed KDP Ad Proposal generator (Real ACoS vs Breakeven ACoS; human approves every change!)
 */
import type { BookRecord, RoyaltyRowRecord } from "./domain.js";
import { estimateKdpRoyalties, summarizePnl } from "./kdp-math.js";

export type AmazonAdsRegion = "NA" | "EU" | "FE";

export const AMAZON_ADS_ENDPOINTS: Record<AmazonAdsRegion, string> = {
  NA: "https://advertising-api.amazon.com",
  EU: "https://advertising-api-eu.amazon.com",
  FE: "https://advertising-api-fe.amazon.com",
};

export interface AmazonAdCampaignRecord {
  id: string;
  companyId: string;
  bookId: string | null;
  asin: string;
  profileId: string;
  externalCampaignId: string;
  name: string;
  adType: "sponsored_products" | "sponsored_brands" | "lockscreen";
  targetingType: "auto" | "manual";
  state: "enabled" | "paused" | "archived";
  dailyBudgetCents: number;
  impressions: number;
  clicks: number;
  spendCents: number;
  salesCents: number;
  orders: number;
  kenpRead: number;
  currency: string;
  source: string;
  lastSyncedAt: string;
  createdAt: string;
}

export interface AmazonAdProposalRecord {
  id: string;
  companyId: string;
  bookId: string | null;
  campaignId: string | null;
  kind: "launch_sp_campaign" | "pause_bleeder" | "scale_winner" | "harvest_keyword" | "negate_keyword";
  title: string;
  rationale: string;
  payload: Record<string, unknown>;
  status: "in_review" | "approved" | "rejected" | "executed";
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
}

export interface ParsedAdRow {
  externalCampaignId: string;
  name: string;
  asin: string;
  adType: AmazonAdCampaignRecord["adType"];
  targetingType: AmazonAdCampaignRecord["targetingType"];
  state: AmazonAdCampaignRecord["state"];
  dailyBudgetCents: number;
  impressions: number;
  clicks: number;
  spendCents: number;
  salesCents: number;
  orders: number;
  kenpRead: number;
  currency: string;
}

function splitCsv(line: string, delim: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (q) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        q = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      q = true;
    } else if (ch === delim) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

const toCents = (s?: string): number => {
  if (!s) return 0;
  const n = Number.parseFloat(s.replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};
const toInt = (s?: string): number => {
  if (!s) return 0;
  const n = Number.parseInt(s.replace(/[^0-9-]/g, ""), 10);
  return Number.isFinite(n) ? n : 0;
};

/** Parses Amazon Ads Campaign Manager CSV/TSV exports into normalized KDP ad rows. */
export function parseAmazonAdsCsv(rawText: string): ParsedAdRow[] {
  const lines = rawText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return [];
  const delim = lines[0]!.includes("\t") ? "\t" : ",";
  const hdr = splitCsv(lines[0]!, delim).map((h) => h.toLowerCase());
  const col = (...names: string[]) => hdr.findIndex((h) => names.some((n) => h.includes(n)));

  const iId = col("campaign id", "id");
  const iName = col("campaign name", "campaign", "name");
  const iAsin = col("asin", "sku", "product");
  const iType = col("ad type", "type");
  const iTarget = col("targeting");
  const iState = col("state", "status");
  const iBudget = col("budget");
  const iImpr = col("impressions");
  const iClicks = col("clicks");
  const iSpend = col("spend");
  const iSales = col("sales");
  const iOrders = col("orders");
  const iKenp = col("kenp");
  const iCur = col("currency");

  const rows: ParsedAdRow[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const c = splitCsv(lines[i]!, delim);
    const name = (iName >= 0 ? c[iName] : "")?.trim() ?? "";
    if (!name) continue;
    const rawState = (iState >= 0 ? c[iState] : "enabled")?.toLowerCase() ?? "enabled";
    const state: ParsedAdRow["state"] = rawState.includes("pause") ? "paused" : rawState.includes("archiv") ? "archived" : "enabled";
    const rawType = (iType >= 0 ? c[iType] : "")?.toLowerCase() ?? "";
    const adType: ParsedAdRow["adType"] = rawType.includes("brand") ? "sponsored_brands" : rawType.includes("lock") ? "lockscreen" : "sponsored_products";
    const rawTgt = (iTarget >= 0 ? c[iTarget] : "")?.toLowerCase() ?? "";
    const targetingType: ParsedAdRow["targetingType"] = rawTgt.includes("manual") ? "manual" : "auto";
    rows.push({
      externalCampaignId: (iId >= 0 ? c[iId] : "") || `csv-${i}`,
      name,
      asin: (iAsin >= 0 ? c[iAsin] : "") ?? "",
      adType,
      targetingType,
      state,
      dailyBudgetCents: iBudget >= 0 ? toCents(c[iBudget]) || 500 : 500,
      impressions: iImpr >= 0 ? toInt(c[iImpr]) : 0,
      clicks: iClicks >= 0 ? toInt(c[iClicks]) : 0,
      spendCents: iSpend >= 0 ? toCents(c[iSpend]) : 0,
      salesCents: iSales >= 0 ? toCents(c[iSales]) : 0,
      orders: iOrders >= 0 ? toInt(c[iOrders]) : 0,
      kenpRead: iKenp >= 0 ? toInt(c[iKenp]) : 0,
      currency: ((iCur >= 0 && c[iCur]) ? c[iCur]! : "USD").toUpperCase().slice(0, 3),
    });
  }
  return rows;
}

/** Refreshes an Amazon LWA access token for Amazon Advertising API calls. */
export async function refreshAmazonLwaToken(input: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const doFetch = input.fetchImpl ?? fetch;
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: input.refreshToken,
    client_id: input.clientId,
    client_secret: input.clientSecret,
  });
  const res = await doFetch("https://api.amazon.com/auth/o2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Amazon LWA token refresh failed (HTTP ${res.status})`);
  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) throw new Error("Amazon LWA returned no access_token.");
  return data.access_token;
}

/** Pulls Sponsored Products campaigns from Amazon Advertising API v3/v1. */
export async function fetchAmazonSpCampaigns(input: {
  region: AmazonAdsRegion;
  profileId: string;
  clientId: string;
  accessToken: string;
  fetchImpl?: typeof fetch;
}): Promise<ParsedAdRow[]> {
  const base = AMAZON_ADS_ENDPOINTS[input.region] ?? AMAZON_ADS_ENDPOINTS.NA;
  const doFetch = input.fetchImpl ?? fetch;
  const res = await doFetch(`${base}/sp/campaigns/list`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.accessToken}`,
      "Amazon-Advertising-API-ClientId": input.clientId,
      "Amazon-Advertising-API-Scope": input.profileId,
      "Content-Type": "application/vnd.spCampaign.v3+json",
      Accept: "application/vnd.spCampaign.v3+json",
    },
    body: JSON.stringify({ maxResults: 100 }),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`Amazon Ads SP campaigns list failed (HTTP ${res.status})`);
  const data = (await res.json()) as {
    campaigns?: Array<{
      campaignId?: string;
      name?: string;
      state?: string;
      targetingType?: string;
      budget?: { budget?: number };
    }>;
  };
  return (data.campaigns ?? []).map((c) => ({
    externalCampaignId: String(c.campaignId ?? ""),
    name: String(c.name ?? "Campaign"),
    asin: "",
    adType: "sponsored_products",
    targetingType: String(c.targetingType ?? "AUTO").toLowerCase() === "manual" ? "manual" : "auto",
    state: String(c.state ?? "PAUSED").toLowerCase() === "enabled" ? "enabled" : String(c.state ?? "").toLowerCase() === "archived" ? "archived" : "paused",
    dailyBudgetCents: typeof c.budget?.budget === "number" ? Math.round(c.budget.budget * 100) : 500,
    impressions: 0,
    clicks: 0,
    spendCents: 0,
    salesCents: 0,
    orders: 0,
    kenpRead: 0,
    currency: "USD",
  }));
}

export interface GeneratedAdProposal {
  bookId: string | null;
  campaignId: string | null;
  kind: AmazonAdProposalRecord["kind"];
  title: string;
  rationale: string;
  payload: Record<string, unknown>;
}

/**
 * Evaluates KDP book royalties + KENP against Amazon Ad campaigns and generates
 * governed optimization proposals (human approves before anything changes on Amazon!).
 */
export function evaluateKdpAdProposals(input: {
  books: readonly BookRecord[];
  campaigns: readonly AmazonAdCampaignRecord[];
  royalties: readonly RoyaltyRowRecord[];
}): GeneratedAdProposal[] {
  const proposals: GeneratedAdProposal[] = [];
  const bookById = new Map(input.books.map((b) => [b.id, b]));
  const campaignsByBook = new Map<string, AmazonAdCampaignRecord[]>();
  for (const c of input.campaigns) {
    if (c.bookId) {
      const list = campaignsByBook.get(c.bookId) ?? [];
      list.push(c);
      campaignsByBook.set(c.bookId, list);
    }
  }

  for (const c of input.campaigns) {
    if (c.state !== "enabled") continue;
    const book = c.bookId ? bookById.get(c.bookId) : null;
    const royalty = book
      ? estimateKdpRoyalties({
          ebookPriceCents: book.ebookPriceCents,
          listPriceCents: book.listPriceCents,
          pageCount: book.targetPages,
          paperStock: book.paperStock,
        })
      : null;
    const breakevenAcosPct = book && royalty && book.ebookPriceCents > 0
      ? Math.round((royalty.ebookNetCents / book.ebookPriceCents) * 100)
      : 55;
    const totalSalesCents = c.salesCents + Math.round(c.kenpRead * 0.45);
    const acosPct = totalSalesCents > 0 ? Math.round((c.spendCents / totalSalesCents) * 1000) / 10 : null;

    if (c.spendCents >= 1500 && c.orders === 0 && c.kenpRead < 200) {
      proposals.push({
        bookId: c.bookId,
        campaignId: c.id,
        kind: "pause_bleeder",
        title: `Pause bleeding campaign "${c.name}" ($${(c.spendCents / 100).toFixed(2)} spent, 0 orders)`,
        rationale: `Spent $${(c.spendCents / 100).toFixed(2)} across ${c.clicks} clicks with 0 attributed orders and <200 KENP reads. Pausing protects book margin.`,
        payload: { externalCampaignId: c.externalCampaignId, targetState: "paused", spendCents: c.spendCents },
      });
    } else if (acosPct !== null && acosPct <= breakevenAcosPct * 0.65 && c.orders >= 3) {
      const nextBudget = Math.min(c.dailyBudgetCents * 2, Math.round(c.dailyBudgetCents * 1.35));
      proposals.push({
        bookId: c.bookId,
        campaignId: c.id,
        kind: "scale_winner",
        title: `Scale winning campaign "${c.name}" (Real ACoS ${acosPct}% vs ${breakevenAcosPct}% breakeven)`,
        rationale: `Strong profitable velocity (${c.orders} orders, ${c.kenpRead} KENP, Real ACoS ${acosPct}%). Recommend raising daily budget from $${(c.dailyBudgetCents / 100).toFixed(2)} to $${(nextBudget / 100).toFixed(2)}.`,
        payload: { externalCampaignId: c.externalCampaignId, currentBudgetCents: c.dailyBudgetCents, nextBudgetCents: nextBudget },
      });
    }
  }

  for (const b of input.books) {
    if (b.status !== "live" || !b.asin) continue;
    const active = (campaignsByBook.get(b.id) ?? []).filter((c) => c.state === "enabled");
    if (active.length === 0) {
      const pnl = summarizePnl(input.royalties.filter((r) => r.bookId === b.id));
      proposals.push({
        bookId: b.id,
        campaignId: null,
        kind: "launch_sp_campaign",
        title: `Launch $5/day Sponsored Products Auto Discovery for "${b.title}" (${b.asin})`,
        rationale: `Live title with ASIN ${b.asin} has no active Amazon Ads campaign (historical revenue $${(pnl.totalRevenueCents / 100).toFixed(2)}). Recommend a low-bid ($0.28) auto campaign to harvest converting buyer keywords.`,
        payload: { asin: b.asin, dailyBudgetCents: 500, defaultBidCents: 28, targetingType: "auto", keywords: b.keywords.slice(0, 7) },
      });
    }
  }

  return proposals;
}
