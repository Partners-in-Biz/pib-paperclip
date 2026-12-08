/**
 * Bing Webmaster Tools: inbound link counts (GetLinkCounts), organic query stats
 * (GetQueryStats), organic page stats (GetPageStats), and site verification/submissions.
 * Bing's index directly powers Microsoft Copilot and heavily feeds ChatGPT Search.
 */
import type { FetchLike } from "./google.js";

const BASE = "https://ssl.bing.com/webmaster/api.svc/json";

export interface BingLinkCounts {
  totalInboundLinks: number;
  pages: Array<{ url: string; count: number }>;
  totalPages: number | null;
}

export function parseBingLinkCounts(json: unknown): BingLinkCounts {
  const root = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  const d = root.d;
  const container = (d && typeof d === "object" && !Array.isArray(d) ? d : {}) as Record<string, unknown>;
  const list = Array.isArray(container.Links) ? container.Links : Array.isArray(d) ? d : null;
  if (!list) throw new Error("Unexpected Bing GetLinkCounts response");
  const pages = list
    .map((item) => item as Record<string, unknown>)
    .map((item) => ({ url: String(item.Url ?? item.url ?? ""), count: Number(item.Count ?? item.count ?? 0) }))
    .filter((p) => p.url && Number.isFinite(p.count));
  return {
    totalInboundLinks: pages.reduce((sum, p) => sum + p.count, 0),
    pages: pages.sort((a, b) => b.count - a.count),
    totalPages: typeof container.TotalPages === "number" ? container.TotalPages : null,
  };
}

export async function fetchBingLinkCounts(fetchImpl: FetchLike, input: { apiKey: string; siteUrl: string; page?: number }): Promise<BingLinkCounts> {
  const params = new URLSearchParams({ siteUrl: input.siteUrl, page: String(input.page ?? 0), apikey: input.apiKey });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetchImpl(`${BASE}/GetLinkCounts?${params.toString()}`, { signal: controller.signal, headers: { Accept: "application/json" } });
    const text = await res.text();
    if (!res.ok) throw new Error(`Bing Webmaster API returned HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`);
    return parseBingLinkCounts(text ? JSON.parse(text) : {});
  } finally {
    clearTimeout(timer);
  }
}

export interface BingQueryStat {
  query: string;
  impressions: number;
  clicks: number;
  avgImpressionPosition: number | null;
  avgClickPosition: number | null;
}

export interface BingPageStat {
  url: string;
  impressions: number;
  clicks: number;
  avgImpressionPosition: number | null;
  avgClickPosition: number | null;
}

function bingPos(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 10) / 10 : null;
}

/** Aggregate Bing GetQueryStats rows (daily rows per query) into per-query totals. */
export function parseBingQueryStats(json: unknown): BingQueryStat[] {
  const root = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  const list = Array.isArray(root.d) ? root.d : Array.isArray(json) ? json : [];
  const byQuery = new Map<string, { query: string; impressions: number; clicks: number; posWeighted: number; clickPosWeighted: number }>();
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const query = String(item.Query ?? item.query ?? "").trim();
    if (!query) continue;
    const imp = Math.max(0, Number(item.Impressions ?? item.impressions ?? 0) || 0);
    const clicks = Math.max(0, Number(item.Clicks ?? item.clicks ?? 0) || 0);
    const impPos = Number(item.AvgImpressionPosition ?? item.avgImpressionPosition ?? 0) || 0;
    const clickPos = Number(item.AvgClickPosition ?? item.avgClickPosition ?? 0) || 0;
    const key = query.toLowerCase();
    const cur = byQuery.get(key) ?? { query, impressions: 0, clicks: 0, posWeighted: 0, clickPosWeighted: 0 };
    cur.impressions += imp;
    cur.clicks += clicks;
    if (impPos > 0) cur.posWeighted += impPos * Math.max(imp, 1);
    if (clickPos > 0) cur.clickPosWeighted += clickPos * Math.max(clicks, 1);
    byQuery.set(key, cur);
  }
  return [...byQuery.values()]
    .map((q) => ({
      query: q.query,
      impressions: q.impressions,
      clicks: q.clicks,
      avgImpressionPosition: q.impressions > 0 && q.posWeighted > 0 ? bingPos(q.posWeighted / q.impressions) : null,
      avgClickPosition: q.clicks > 0 && q.clickPosWeighted > 0 ? bingPos(q.clickPosWeighted / q.clicks) : null,
    }))
    .sort((a, b) => b.impressions - a.impressions || b.clicks - a.clicks);
}

/** Aggregate Bing GetPageStats rows into per-URL totals. */
export function parseBingPageStats(json: unknown): BingPageStat[] {
  const root = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  const list = Array.isArray(root.d) ? root.d : Array.isArray(json) ? json : [];
  const byUrl = new Map<string, { url: string; impressions: number; clicks: number; posWeighted: number; clickPosWeighted: number }>();
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const url = String(item.Query ?? item.Url ?? item.url ?? "").trim();
    if (!url || !/^https?:\/\//i.test(url)) continue;
    const imp = Math.max(0, Number(item.Impressions ?? item.impressions ?? 0) || 0);
    const clicks = Math.max(0, Number(item.Clicks ?? item.clicks ?? 0) || 0);
    const impPos = Number(item.AvgImpressionPosition ?? item.avgImpressionPosition ?? 0) || 0;
    const clickPos = Number(item.AvgClickPosition ?? item.avgClickPosition ?? 0) || 0;
    const cur = byUrl.get(url) ?? { url, impressions: 0, clicks: 0, posWeighted: 0, clickPosWeighted: 0 };
    cur.impressions += imp;
    cur.clicks += clicks;
    if (impPos > 0) cur.posWeighted += impPos * Math.max(imp, 1);
    if (clickPos > 0) cur.clickPosWeighted += clickPos * Math.max(clicks, 1);
    byUrl.set(url, cur);
  }
  return [...byUrl.values()]
    .map((p) => ({
      url: p.url,
      impressions: p.impressions,
      clicks: p.clicks,
      avgImpressionPosition: p.impressions > 0 && p.posWeighted > 0 ? bingPos(p.posWeighted / p.impressions) : null,
      avgClickPosition: p.clicks > 0 && p.clickPosWeighted > 0 ? bingPos(p.clickPosWeighted / p.clicks) : null,
    }))
    .sort((a, b) => b.impressions - a.impressions || b.clicks - a.clicks);
}

export async function fetchBingQueryStats(fetchImpl: FetchLike, input: { apiKey: string; siteUrl: string }): Promise<BingQueryStat[]> {
  const params = new URLSearchParams({ siteUrl: input.siteUrl, apikey: input.apiKey });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetchImpl(`${BASE}/GetQueryStats?${params.toString()}`, { signal: controller.signal, headers: { Accept: "application/json" } });
    const text = await res.text();
    if (!res.ok) throw new Error(`Bing GetQueryStats returned HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`);
    return parseBingQueryStats(text ? JSON.parse(text) : {});
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchBingPageStats(fetchImpl: FetchLike, input: { apiKey: string; siteUrl: string }): Promise<BingPageStat[]> {
  const params = new URLSearchParams({ siteUrl: input.siteUrl, apikey: input.apiKey });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetchImpl(`${BASE}/GetPageStats?${params.toString()}`, { signal: controller.signal, headers: { Accept: "application/json" } });
    const text = await res.text();
    if (!res.ok) throw new Error(`Bing GetPageStats returned HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`);
    return parseBingPageStats(text ? JSON.parse(text) : {});
  } finally {
    clearTimeout(timer);
  }
}

/** Direct deep link to the Bing Webmaster Tools AI Performance Report for `siteUrl`. */
export function bingAiPerformanceUrl(siteUrl: string): string {
  return `https://www.bing.com/webmasters/aiperformance?siteUrl=${encodeURIComponent(siteUrl)}`;
}

// ---------------------------------------------------------------------------
// Site setup through the Bing Webmaster API (AddSite, verification, submissions)
// ---------------------------------------------------------------------------

export interface BingUserSite {
  url: string;
  isVerified: boolean;
  authenticationCode: string | null;
  dnsVerificationCode: string | null;
}

// PAR-9853: Bing VerifySite can take well over 10 s. The tool declares a 60 s budget (the gateway
// maximum); the VerifySite call itself aborts at 40 s so the follow-up GetUserSites still fits.
export const BING_VERIFY_SITE_TOOL_TIMEOUT_MS = 60_000;
export const BING_VERIFY_SITE_CALL_TIMEOUT_MS = 40_000;

async function bingCall(fetchImpl: FetchLike, apiKey: string, method: string, body?: Record<string, unknown>, timeoutMs = 20_000): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${BASE}/${method}?apikey=${encodeURIComponent(apiKey)}`, {
      method: body ? "POST" : "GET",
      headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json; charset=utf-8" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const message = json && typeof json === "object" && typeof (json as { Message?: unknown }).Message === "string" ? (json as { Message: string }).Message : text.slice(0, 500);
      throw new Error(`Bing Webmaster API ${method} returned HTTP ${res.status}${message ? `: ${message}` : ""}`);
    }
    return json && typeof json === "object" && "d" in (json as object) ? (json as { d: unknown }).d : json;
  } finally {
    clearTimeout(timer);
  }
}

function sameSite(a: string, b: string): boolean {
  const norm = (u: string) => u.trim().toLowerCase().replace(/\/+$/, "");
  return norm(a) === norm(b);
}

export async function bingGetUserSites(fetchImpl: FetchLike, apiKey: string): Promise<BingUserSite[]> {
  const d = await bingCall(fetchImpl, apiKey, "GetUserSites");
  const list = Array.isArray(d) ? d : [];
  return list.map((item) => {
    const s = item as Record<string, unknown>;
    return {
      url: String(s.Url ?? ""),
      isVerified: Boolean(s.IsVerified),
      authenticationCode: typeof s.AuthenticationCode === "string" ? s.AuthenticationCode : null,
      dnsVerificationCode: typeof s.DnsVerificationCode === "string" ? s.DnsVerificationCode : null,
    };
  });
}

/** Add the site (no-op when it exists) and return its verification codes. */
export async function bingAddSite(fetchImpl: FetchLike, apiKey: string, siteUrl: string): Promise<BingUserSite> {
  const existing = (await bingGetUserSites(fetchImpl, apiKey)).find((s) => sameSite(s.url, siteUrl));
  if (!existing) await bingCall(fetchImpl, apiKey, "AddSite", { siteUrl });
  const site = existing ?? (await bingGetUserSites(fetchImpl, apiKey)).find((s) => sameSite(s.url, siteUrl));
  if (!site) throw new Error(`Bing did not list ${siteUrl} after AddSite`);
  return site;
}

export async function bingVerifySite(fetchImpl: FetchLike, apiKey: string, siteUrl: string): Promise<boolean> {
  const result = await bingCall(fetchImpl, apiKey, "VerifySite", { siteUrl }, BING_VERIFY_SITE_CALL_TIMEOUT_MS);
  if (result === true) return true;
  const site = (await bingGetUserSites(fetchImpl, apiKey)).find((s) => sameSite(s.url, siteUrl));
  return Boolean(site?.isVerified);
}

export async function bingSubmitSitemap(fetchImpl: FetchLike, apiKey: string, siteUrl: string, feedUrl: string): Promise<void> {
  // Bing has no "SubmitSitemap" method (it answers 404); sitemaps go through SubmitFeed.
  await bingCall(fetchImpl, apiKey, "SubmitFeed", { siteUrl, feedUrl });
}

export async function bingSubmitUrlBatch(fetchImpl: FetchLike, apiKey: string, siteUrl: string, urlList: string[]): Promise<number> {
  const list = [...new Set(urlList)].slice(0, 500);
  if (list.length === 0) return 0;
  await bingCall(fetchImpl, apiKey, "SubmitUrlBatch", { siteUrl, urlList: list });
  return list.length;
}

/** BingSiteAuth.xml and the equivalent meta tag for an authentication code. */
export function bingVerificationFiles(code: string): { file: { path: string; content: string }; meta: string } {
  return {
    file: { path: "/BingSiteAuth.xml", content: `<?xml version="1.0"?>\n<users>\n\t<user>${code}</user>\n</users>\n` },
    meta: `<meta name="msvalidate.01" content="${code}" />`,
  };
}
