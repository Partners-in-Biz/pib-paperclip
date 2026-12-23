/**
 * The test platform. It serves accounts, campaigns and day-by-day numbers from memory, records every write it is asked for, and can be told
 * to fail, so the whole path (sync, rollups, ledger, caps, alerts, approvals, guarded writes) is tested and rehearsed on a canary client without
 * touching an ad platform. In production it is switched on by `platforms.mock.enabled`; it never opens a network connection, and what it serves
 * is made up (a demo account with three campaigns), so a rehearsal can never be mistaken for real spend.
 */
import { AdsError } from "../domain.js";
import { ProviderError } from "./http.js";
import type { StoredPlatform } from "../platforms.js";
import type { AccountCaps, AccountRef, ChildActivation, AddKeywordsRequest, AdInsightRange, AdInsightRow, AdPolicyRow, AdsProvider, CampaignHealth, CampaignInfo, CampaignSetState, CreateAdCreativeRequest, CreateAdGroupRequest, CreateAdRequest, CreateCampaignRequest, CreateResponsiveSearchAdRequest, InsightRow, ProviderAdAccount, TokenBundle } from "./types.js";

export interface MockWrite {
  op: "create" | "status" | "budget" | "upload_image" | "upload_video" | "create_adset" | "create_ad_creative" | "create_ad" | "adGroup" | "keywords" | "responsive_search_ad" | "activate_children";
  accountExternalId: string;
  campaignExternalId?: string;
  adGroupExternalId?: string;
  status?: "active" | "paused";
  dailyBudgetMinor?: number;
  lifetimeBudgetMinor?: number | null;
  promotedObject?: unknown;
  activatedAdSets?: string[];
  activatedAds?: string[];
  name?: string;
  objective?: string;
  app?: unknown;
  video?: unknown;
  filename?: string;
  imageHash?: string | null;
  videoUrl?: string;
  videoId?: string | null;
  pageId?: string;
  link?: string;
  headline?: string;
  body?: string;
  cta?: string;
  adSetExternalId?: string;
  creativeExternalId?: string;
  cpcBidMinor?: number;
  keywordCount?: number;
  headlineCount?: number;
  descriptionCount?: number;
  finalUrl?: string;
}

/** A stable pseudo-random number in 0..1 from text, so the demo numbers are the same on every read. */
function unit(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return ((h >>> 0) % 10_000) / 10_000;
}

/** The made-up numbers for one campaign on one day: about `dailyBudgetMinor` of spend, with a CPC and a conversion rate that drift. */
export function demoDay(accountId: string, campaign: CampaignInfo, day: string): InsightRow {
  const budget = campaign.dailyBudgetMinor ?? 10_000;
  const spendMinor = Math.round(budget * (0.6 + unit(`${accountId}${campaign.externalId}${day}s`) * 0.4));
  const cpc = 300 + Math.round(unit(`${campaign.externalId}${day}c`) * 200);
  const clicks = Math.round(spendMinor / cpc);
  const impressions = Math.round(clicks * (18 + unit(`${campaign.externalId}${day}i`) * 14));
  const conversions = Math.round(clicks * (0.03 + unit(`${campaign.externalId}${day}v`) * 0.04) * 100) / 100;
  return { campaignExternalId: campaign.externalId, campaignName: campaign.name, day, spendMinor, impressions, clicks, conversions, valueMinor: Math.round(conversions * 45_000) };
}

export class MockAdsProvider implements AdsProvider {
  readonly refreshKind = "refresh_token" as const;
  accounts: ProviderAdAccount[] = [];
  campaigns: Record<string, CampaignInfo[]> = {};
  /** Fixed rows per account (tests). An account without any gets generated demo numbers. */
  insightRows: Record<string, InsightRow[]> = {};
  /** Per ad id: how often people saw it over a whole range (a `total` read). */
  adTotalFrequency: Record<string, number> = {};
  /** Ad-level rows per account (tests). None are generated. */
  adInsightRows: Record<string, AdInsightRow[]> = {};
  ads: AdPolicyRow[] = [];
  /** Image hashes per ad account. */
  images: Record<string, string[]> = {};
  /** Per campaign: the paused ad sets and ads a resume switches on (tests). */
  children: Record<string, ChildActivation> = {};
  /** Per campaign: the ad sets and ads made here, as `readCampaignSet` gives them back. */
  parts: Record<string, Omit<CampaignSetState, "campaign">> = {};
  private creatives: Record<string, { body: string; headline: string }> = {};
  accountCapsData: Record<string, AccountCaps> = {};
  /** Per account: the minimum daily budget in minor units. */
  minimumDailyBudgets: Record<string, number> = {};
  disapproved: Record<string, Record<string, number>> = {};
  writes: MockWrite[] = [];
  /** The status execute.ts put on each create request, in call order (it always sends "PAUSED", PAR-6684). */
  createStatuses: Array<{ op: string; status: string | undefined }> = [];
  reads: string[] = [];
  /** Set to make the next call of that kind throw. */
  failNext: Partial<Record<"insights" | "adInsights" | "listAccounts" | "listCampaigns" | "listAds" | "create" | "status" | "budget" | "refresh" | "caps" | "minimum" | "health" | "adGroup" | "keywords" | "responsiveSearchAd" | "children" | "adImages", ProviderError | AdsError>> = {};
  refreshed = 0;
  /** The clock the demo token expiry follows (tests move it). */
  clock: () => Date = () => new Date();
  /** Oldest `since` (in days back) that insights accepts; undefined means no limit. */
  maxInsightsWindowDays?: number;
  private seq = 100;

  constructor(readonly platform: StoredPlatform = "meta", options: { demo?: boolean } = {}) {
    if (options.demo) this.seedDemo();
  }

  /** One made-up account with three campaigns. */
  seedDemo(): void {
    this.accounts = [{ externalId: "demo-1", name: "Demo ad account (test platform)", currency: "ZAR", timezone: "Africa/Johannesburg", status: "active" }];
    this.campaigns = {
      "demo-1": [
        { externalId: "demo-c1", name: "Demo: search leads", status: "active", rawStatus: "ACTIVE", objective: "OUTCOME_LEADS", channel: "mock", dailyBudgetMinor: 15_000, lifetimeBudgetMinor: null },
        { externalId: "demo-c2", name: "Demo: retargeting", status: "active", rawStatus: "ACTIVE", objective: "OUTCOME_TRAFFIC", channel: "mock", dailyBudgetMinor: 8_000, lifetimeBudgetMinor: null },
        { externalId: "demo-c3", name: "Demo: old promotion", status: "paused", rawStatus: "PAUSED", objective: "OUTCOME_AWARENESS", channel: "mock", dailyBudgetMinor: 5_000, lifetimeBudgetMinor: null },
      ],
    };
  }

  private maybeFail(kind: keyof MockAdsProvider["failNext"]): void {
    const error = this.failNext[kind];
    if (error) {
      delete this.failNext[kind];
      throw error;
    }
  }

  authorize(_env: unknown, state: string) {
    return { url: `https://mock.invalid/authorize?state=${state}`, scopes: ["mock"] };
  }

  async exchange() {
    return { token: { accessToken: "mock-access", refreshToken: "mock-refresh", expiresAt: new Date(this.clock().getTime() + 3600_000).toISOString(), scopes: ["mock"] }, label: "Test platform", externalUserId: "mock-user", canWrite: true, scopes: ["mock"] };
  }

  async refresh(_env: unknown, token: TokenBundle) {
    this.maybeFail("refresh");
    this.refreshed += 1;
    return { ...token, accessToken: `mock-access-${this.refreshed}`, expiresAt: new Date(this.clock().getTime() + 3600_000).toISOString() };
  }

  async listAccounts() {
    this.reads.push("listAccounts");
    this.maybeFail("listAccounts");
    return this.accounts;
  }

  async listCampaigns(_env: unknown, _token: TokenBundle, account: AccountRef) {
    this.reads.push(`listCampaigns:${account.externalId}`);
    this.maybeFail("listCampaigns");
    return this.campaigns[account.externalId] ?? [];
  }

  async insights(_env: unknown, _token: TokenBundle, account: AccountRef, range: { since: string; until: string }) {
    this.reads.push(`insights:${account.externalId}:${range.since}:${range.until}`);
    this.maybeFail("insights");
    // Meta rejects a start date more than ~37 months back; `maxInsightsWindowDays` models that limit.
    if (this.maxInsightsWindowDays !== undefined) {
      const ageDays = (this.clock().getTime() - Date.parse(`${range.since}T00:00:00Z`)) / 86_400_000;
      if (ageDays > this.maxInsightsWindowDays) throw new ProviderError(`since=${range.since} is older than ${this.maxInsightsWindowDays} days`);
    }
    const fixed = this.insightRows[account.externalId];
    if (fixed) return fixed.filter((r) => r.day >= range.since && r.day <= range.until);
    const out: InsightRow[] = [];
    for (const campaign of this.campaigns[account.externalId] ?? []) {
      if (campaign.status !== "active") continue;
      for (let t = Date.parse(`${range.since}T00:00:00Z`); t <= Date.parse(`${range.until}T00:00:00Z`); t += 86_400_000) out.push(demoDay(account.externalId, campaign, new Date(t).toISOString().slice(0, 10)));
    }
    return out;
  }

  async adInsights(_env: unknown, _token: TokenBundle, account: AccountRef, range: AdInsightRange) {
    this.reads.push(`adInsights:${account.externalId}:${range.since}:${range.until}${range.campaignExternalId ? `:${range.campaignExternalId}` : ""}${range.total ? ":total" : ""}`);
    this.maybeFail("adInsights");
    const rows = (this.adInsightRows[account.externalId] ?? []).filter((r) => r.day >= range.since && r.day <= range.until && (!range.campaignExternalId || r.campaignExternalId === range.campaignExternalId));
    if (!range.total) return rows;
    return [...new Set(rows.map((r) => r.adExternalId))].map((id): AdInsightRow => {
      const days = rows.filter((r) => r.adExternalId === id);
      const sum = (key: "spendMinor" | "impressions" | "clicks" | "conversions") => days.reduce((n, r) => n + r[key], 0);
      return { ...days[0]!, day: range.since, spendMinor: sum("spendMinor"), impressions: sum("impressions"), clicks: sum("clicks"), conversions: sum("conversions"), frequency: this.adTotalFrequency[id] ?? 1, raw: {} };
    });
  }

  async listAds(_env: unknown, _token: TokenBundle, account: AccountRef) {
    this.reads.push(`listAds:${account.externalId}`);
    this.maybeFail("listAds");
    return this.ads;
  }

  async createCampaign(_env: unknown, _token: TokenBundle, account: AccountRef, request: CreateCampaignRequest) {
    this.createStatuses.push({ op: "create", status: request.status });
    this.maybeFail("create");
    const externalId = `mock-cmp-${(this.seq += 1)}`;
    this.writes.push({ op: "create", accountExternalId: account.externalId, campaignExternalId: externalId, name: request.name, objective: request.objective, dailyBudgetMinor: request.dailyBudgetMinor, status: "paused", ...(request.app ? { app: request.app } : {}), ...(request.video ? { video: request.video } : {}) });
    (this.campaigns[account.externalId] ??= []).push({ externalId, name: request.name, status: "paused", rawStatus: "PAUSED", objective: request.objective, channel: this.platform, dailyBudgetMinor: request.dailyBudgetMinor, lifetimeBudgetMinor: null });
    return { externalId, name: request.name };
  }

  async setCampaignStatus(_env: unknown, _token: TokenBundle, account: AccountRef, campaignExternalId: string, status: "active" | "paused") {
    this.maybeFail("status");
    this.writes.push({ op: "status", accountExternalId: account.externalId, campaignExternalId, status });
    const campaign = this.campaigns[account.externalId]?.find((c) => c.externalId === campaignExternalId);
    if (campaign) {
      campaign.status = status;
      campaign.rawStatus = status.toUpperCase();
    }
  }

  async activateCampaignChildren(_env: unknown, _token: TokenBundle, account: AccountRef, campaignExternalId: string): Promise<ChildActivation> {
    this.maybeFail("children");
    const found = this.children[campaignExternalId] ?? { adSets: [], ads: [] };
    this.writes.push({ op: "activate_children", accountExternalId: account.externalId, campaignExternalId, activatedAdSets: found.adSets, activatedAds: found.ads });
    return { adSets: [...found.adSets], ads: [...found.ads] };
  }

  async setCampaignBudget(_env: unknown, _token: TokenBundle, account: AccountRef, campaignExternalId: string, dailyBudgetMinor: number) {
    this.maybeFail("budget");
    this.writes.push({ op: "budget", accountExternalId: account.externalId, campaignExternalId, dailyBudgetMinor });
    const campaign = this.campaigns[account.externalId]?.find((c) => c.externalId === campaignExternalId);
    if (campaign) campaign.dailyBudgetMinor = dailyBudgetMinor;
  }

  async adImages(_env: unknown, _token: TokenBundle, account: AccountRef, hashes: string[]) {
    this.reads.push(`adImages:${account.externalId}`);
    if (this.failNext.adImages) {
      const error = this.failNext.adImages;
      delete this.failNext.adImages;
      throw error;
    }
    return (this.images[account.externalId] ?? []).filter((hash) => hashes.includes(hash)).map((hash) => ({ hash, url: `https://images.example/${hash}` }));
  }

  async readCampaignSet(_env: unknown, _token: TokenBundle, account: AccountRef, campaignExternalId: string): Promise<CampaignSetState> {
    this.reads.push(`readCampaignSet:${campaignExternalId}`);
    const campaign = this.campaigns[account.externalId]?.find((c) => c.externalId === campaignExternalId);
    if (!campaign) throw new ProviderError("The mock platform has no such campaign.", { status: 404 });
    return structuredClone({ campaign: { status: campaign.rawStatus, dailyBudgetMinor: campaign.dailyBudgetMinor, lifetimeBudgetMinor: campaign.lifetimeBudgetMinor }, ...(this.parts[campaignExternalId] ?? { adSets: [], ads: [] }) });
  }

  async uploadAdImage(_env: unknown, _token: TokenBundle, account: AccountRef, { filename }: { filename: string; imageBase64: string }) {
    const hash = `img-${(this.seq += 1)}`;
    (this.images[account.externalId] ??= []).push(hash);
    this.writes.push({ op: "upload_image", accountExternalId: account.externalId, filename, imageHash: hash });
    return { imageHash: hash };
  }

  async uploadAdVideo(_env: unknown, _token: TokenBundle, account: AccountRef, { videoUrl }: { videoUrl: string; title?: string }) {
    const videoId = `vid-${(this.seq += 1)}`;
    this.writes.push({ op: "upload_video", accountExternalId: account.externalId, videoUrl, videoId });
    return { videoId };
  }

  async createAdSet(_env: unknown, _token: TokenBundle, account: AccountRef, request: any) {
    this.createStatuses.push({ op: "create_adset", status: request.status });
    const externalId = `mock-adset-${(this.seq += 1)}`;
    this.writes.push({ op: "create_adset", accountExternalId: account.externalId, campaignExternalId: request.campaignExternalId, name: request.name, lifetimeBudgetMinor: request.lifetimeBudgetMinor, ...(request.promotedObject ? { promotedObject: request.promotedObject } : {}), ...(request.publisherPlatforms ? { publisherPlatforms: request.publisherPlatforms } : {}), ...(request.placements ? { placements: request.placements } : {}), status: "paused" });
    (this.parts[request.campaignExternalId] ??= { adSets: [], ads: [] }).adSets.push({
      externalId,
      status: request.status ?? "ACTIVE",
      dailyBudgetMinor: null,
      lifetimeBudgetMinor: request.lifetimeBudgetMinor ?? null,
      pixelId: request.promotedObject?.pixelId ?? null,
      customEventType: request.promotedObject?.customEventType ?? null,
      endTime: request.endDate ? `${request.endDate}T23:59:59+0200` : null,
    });
    return { externalId, name: request.name };
  }

  async createAdCreative(_env: unknown, _token: TokenBundle, account: AccountRef, request: CreateAdCreativeRequest) {
    const externalId = `mock-creative-${(this.seq += 1)}`;
    this.writes.push({ op: "create_ad_creative", accountExternalId: account.externalId, name: request.name, pageId: request.pageId, imageHash: request.imageHash ?? null, videoId: request.videoId ?? null, ...(request.verticalImageHash ? { verticalImageHash: request.verticalImageHash, instagramUserId: request.instagramUserId } : {}), link: request.link, headline: request.headline, body: request.body, cta: request.cta });
    this.creatives[externalId] = { body: request.body, headline: request.headline };
    return { externalId, name: request.name };
  }

  async createAd(_env: unknown, _token: TokenBundle, account: AccountRef, request: CreateAdRequest) {
    this.createStatuses.push({ op: "create_ad", status: request.status });
    const externalId = `mock-ad-${(this.seq += 1)}`;
    this.writes.push({ op: "create_ad", accountExternalId: account.externalId, name: request.name, adSetExternalId: request.adSetExternalId, creativeExternalId: request.creativeExternalId, ...(request.videoAd ? { videoAd: request.videoAd } : {}), status: request.status === "ACTIVE" ? "active" : "paused" });
    const copy = this.creatives[request.creativeExternalId];
    Object.values(this.parts).find((c) => c.adSets.some((a) => a.externalId === request.adSetExternalId))?.ads.push({ externalId, status: request.status ?? "ACTIVE", body: copy?.body ?? null, headline: copy?.headline ?? null });
    return { externalId, name: request.name };
  }

  async createAdGroup(_env: unknown, _token: TokenBundle, account: AccountRef, campaignExternalId: string, request: CreateAdGroupRequest) {
    this.createStatuses.push({ op: "adGroup", status: request.status });
    this.maybeFail("adGroup");
    const externalId = `mock-adg-${(this.seq += 1)}`;
    this.writes.push({ op: "adGroup", accountExternalId: account.externalId, campaignExternalId, adGroupExternalId: externalId, name: request.name, cpcBidMinor: request.cpcBidMinor, status: "paused" });
    return { externalId, name: request.name };
  }

  async createResponsiveSearchAd(_env: unknown, _token: TokenBundle, account: AccountRef, adGroupExternalId: string, request: CreateResponsiveSearchAdRequest) {
    this.createStatuses.push({ op: "responsive_search_ad", status: request.status });
    this.maybeFail("responsiveSearchAd");
    const externalId = `mock-rsa-${(this.seq += 1)}`;
    this.writes.push({ op: "responsive_search_ad", accountExternalId: account.externalId, adGroupExternalId, name: request.headlines[0], headlineCount: request.headlines.length, descriptionCount: request.descriptions.length, finalUrl: request.finalUrl, status: "paused" });
    return { externalId, name: request.headlines[0]! };
  }

  async addKeywords(_env: unknown, _token: TokenBundle, account: AccountRef, adGroupExternalId: string, request: AddKeywordsRequest) {
    this.createStatuses.push({ op: "keywords", status: request.status });
    this.maybeFail("keywords");
    this.writes.push({ op: "keywords", accountExternalId: account.externalId, adGroupExternalId, keywordCount: request.keywords.length, status: "paused" });
    return { added: request.keywords.length };
  }

  async minimumDailyBudget(_env: unknown, _token: TokenBundle, account: AccountRef): Promise<number> {
    this.maybeFail("minimum");
    return this.minimumDailyBudgets[account.externalId] ?? 100;
  }

  async accountCaps(_env: unknown, _token: TokenBundle, account: AccountRef): Promise<AccountCaps> {
    this.maybeFail("caps");
    return this.accountCapsData[account.externalId] ?? { spendCapMinor: 1_000_000_00, adSets: [] };
  }

  async campaignHealth(_env: unknown, _token: TokenBundle, account: AccountRef, campaignExternalIds: string[]): Promise<CampaignHealth[]> {
    this.maybeFail("health");
    const accountDisapproved = this.disapproved[account.externalId] ?? {};
    return campaignExternalIds.map((campaignId) => {
      const campaign = this.campaigns[account.externalId]?.find((c) => c.externalId === campaignId);
      return {
        campaignExternalId: campaignId,
        status: campaign?.status ?? "other",
        rawStatus: campaign?.rawStatus ?? "UNKNOWN",
        disapprovedAds: accountDisapproved[campaignId] ?? 0,
      };
    });
  }
}
