/**
 * The ad platform boundary.
 *
 * A provider is pure network code (an injected `fetch`, no plugin context), so it is tested with a mocked fetch and with the
 * in-memory `MockAdsProvider`. Everything else (rollups, the ledger, caps, alerts, approvals) is the same for every platform.
 *
 * Rules every adapter keeps:
 * - Off until its app credentials exist and the owner switched it on (`providerState` in `../config.ts`).
 * - Reading is the default. The campaign write calls (`createCampaign`, `setCampaignStatus`, `setCampaignBudget`, `activateCampaignChildren`) are reachable only
 *   through `execute.ts`, which has checked an approval, the scope's switch and the cap. A created campaign is always PAUSED.
 * - Tokens never leave the worker and never appear in an error message.
 * - Money is integer minor units of the account's currency.
 */
import type { Placement } from "../placements.js";
import type { AdPlatform, AdPolicyStatus, StoredPlatform } from "../platforms.js";
import type { GoogleAppSettings } from "./google-app.js";
import type { GoogleVideoSettings } from "./google-video.js";
import type { GoogleVideoAd } from "./google-video-ad.js";

export type { AdPolicyStatus };

export interface ProviderApp {
  platform: AdPlatform;
  clientId: string;
  clientSecret: string;
  apiVersion?: string;
  /** Google only. The developer token was retired on 2026-09-09; when saved it is still sent (ignored by Google) until it is rejected. */
  developerToken?: string;
  /** Ask for the write permission on connect (Meta `ads_management`). Off: a read-only connection. */
  requestWrite?: boolean;
}

export interface ProviderEnv {
  app: ProviderApp;
  /** The bridge redirect URI registered with the provider. */
  redirectUri: string;
  /** Injected for tests; the worker uses the global `fetch`. */
  fetchImpl?: typeof fetch;
}

/** Everything sealed in `connections.token_enc`. */
export interface TokenBundle {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string | null;
  scopes?: string[];
}

export interface ProviderAdAccount {
  externalId: string;
  name: string;
  currency: string;
  timezone: string | null;
  status: "active" | "paused" | "disabled";
  /** Google: the manager account to send as `login-customer-id`. */
  loginCustomerId?: string | null;
  /** The business the account belongs to, when the platform says. */
  business?: string | null;
}

export type CampaignStatus = "active" | "paused" | "archived" | "other";

export interface CampaignInfo {
  externalId: string;
  name: string;
  status: CampaignStatus;
  rawStatus: string;
  objective: string | null;
  channel: string | null;
  dailyBudgetMinor: number | null;
  lifetimeBudgetMinor: number | null;
}

export interface InsightRow {
  campaignExternalId: string;
  campaignName: string;
  /** `YYYY-MM-DD` in the account's own timezone. */
  day: string;
  spendMinor: number;
  impressions: number;
  clicks: number;
  conversions: number;
  /** App installs; absent from a platform that reports none (stored as 0). */
  installs?: number;
  valueMinor: number;
}

/** One ad's numbers for one day (Meta only). */
export interface AdInsightRow {
  campaignExternalId: string;
  adExternalId: string;
  /** `YYYY-MM-DD` in the account's own timezone. */
  day: string;
  spendMinor: number;
  impressions: number;
  clicks: number;
  frequency: number;
  /** Counted the same way as the campaign row. */
  conversions: number;
  /** Meta's own lists, so one named event can be counted (`resultOf`). */
  raw: { actions?: unknown; conversions?: unknown };
}

export interface AdInsightRange {
  since: string;
  until: string;
  /** Only this campaign's ads. */
  campaignExternalId?: string;
  /** One row per ad for the whole range (its `day` is the first day) instead of one per day. Frequency cannot be added up from days. */
  total?: boolean;
}

export interface AdPolicyRow {
  externalId: string;
  name: string;
  adSetExternalId: string | null;
  creativeExternalId: string | null;
  rawStatus: string;
  policyStatus: AdPolicyStatus;
  feedback: string | null;
}

/** What a provider needs to know about the account it works on. */
export interface AccountRef {
  externalId: string;
  currency: string;
  loginCustomerId?: string | null;
  /** Meta: which `actions` entry counts as a conversion, in order of preference. Empty: the default list. */
  conversionActions?: string[];
}

export interface CreateCampaignRequest {
  name: string;
  /** Meta ODAX objective (`OUTCOME_LEADS`...), or Google channel (`SEARCH`, `MULTI_CHANNEL` for an App campaign, `DEMAND_GEN` for a YouTube video campaign). */
  objective: string;
  dailyBudgetMinor: number;
  /** Meta only. */
  specialAdCategories?: string[];
  /** Google `MULTI_CHANNEL` only: the app, the install goal and where it shows (`./google-app.ts`). */
  app?: GoogleAppSettings;
  /** Google `DEMAND_GEN` only: bidding and locations of a YouTube-only video campaign (`./google-video.ts`). */
  video?: GoogleVideoSettings;
  /** Always "PAUSED": execute.ts passes it explicitly on every create (PAR-6684). */
  status?: "PAUSED";
}

/** Meta `promoted_object` for a website conversion: the pixel and its standard event (`SCHEDULE`, `LEAD`...). */
export interface PromotedObject {
  pixelId: string;
  customEventType: string;
}

export interface CreateAdSetRequest {
  campaignExternalId: string;
  name: string;
  /**
   * The ad set's own lifetime budget, only when the campaign has none (no CBO). Null under a campaign with its own budget (CBO): Meta refuses
   * an ad-set budget there, and the campaign's budget and cap bound the spend (PAR-20655).
   */
  lifetimeBudgetMinor: number | null;
  /** YYYY-MM-DD. Required with a lifetime budget; optional under CBO (Meta starts it when it is switched on). */
  startDate: string | null;
  /** YYYY-MM-DD. Required with a lifetime budget; optional under CBO (no end date). */
  endDate: string | null;
  optimizationGoal: string;
  billingEvent: string;
  targeting: {
    countries: string[];
    ageMin: number;
    ageMax: number;
    interests?: Array<{ id: string; name: string }>;
  };
  publisherPlatforms?: string[];
  /** Named placements only. Absent: every placement of the platforms above. */
  placements?: Placement[];
  /** Required with OFFSITE_CONVERSIONS: which pixel event the ad set optimises for. */
  promotedObject?: PromotedObject;
  /** Always "PAUSED": execute.ts passes it explicitly on every create (PAR-6684). */
  status?: "PAUSED";
}

export interface CreateAdCreativeRequest {
  name: string;
  pageId: string;
  imageHash?: string;
  videoId?: string;
  /** A 9:16 image for Stories and Reels; `imageHash` (1:1) then serves every other placement. */
  verticalImageHash?: string;
  /** The Instagram account id. Required with `verticalImageHash`, sent only then. */
  instagramUserId?: string;
  link: string;
  /** The bold line under the image (Meta `name` / video `title`). */
  headline: string;
  /** The primary text above the image (Meta `message`). */
  body: string;
  /** Optional display URL / caption shown instead of the link's domain. Sent only when given. */
  caption?: string;
  cta: string;
}

export interface CreateAdRequest {
  name: string;
  adSetExternalId: string;
  /** Meta only; Google has no standalone creative (the copy and media are in `videoAd`). */
  creativeExternalId: string;
  /** Google only: the Demand Gen video responsive ad made in the ad group `adSetExternalId` (`./google-video-ad.ts`). */
  videoAd?: GoogleVideoAd;
  /** Always "PAUSED" from execute.ts (PAR-6684); a payload asking for ACTIVE is refused before any request is built. */
  status?: "PAUSED" | "ACTIVE";
}

export interface CreateAdGroupRequest {
  name: string;
  cpcBidMinor: number;
  /** Always "PAUSED": execute.ts passes it explicitly on every create (PAR-6684). */
  status?: "PAUSED";
}

export interface CreateResponsiveSearchAdRequest {
  headlines: string[];
  descriptions: string[];
  finalUrl: string;
  path1?: string;
  path2?: string;
  /** Always "PAUSED": execute.ts passes it explicitly on every create (PAR-6684). */
  status?: "PAUSED";
}

export type KeywordMatchType = "exact" | "phrase" | "broad";

export interface KeywordInput {
  text: string;
  matchType: KeywordMatchType;
  negative?: boolean;
}

export interface AddKeywordsRequest {
  keywords: KeywordInput[];
  /** Always "PAUSED": execute.ts passes it explicitly on every create (PAR-6684). */
  status?: "PAUSED";
}

export interface AdSetCap {
  externalId: string;
  campaignExternalId: string;
  lifetimeBudgetMinor: number | null;
  /** True when the ad set's campaign carries its own budget (CBO), read fresh from the platform. Missing counts as false (fail closed). */
  campaignBudget?: boolean;
}

/** What `activateCampaignChildren` switched on. */
export interface ChildActivation {
  adSets: string[];
  ads: string[];
}

export interface AccountCaps {
  /** Platform-side account cap in minor units (Meta spend_cap, Google approved account budget limit); null = none set. */
  spendCapMinor: number | null;
  /** Ad sets (Meta) / ad groups carry no budget on Google, so Google returns []. */
  adSets: AdSetCap[];
}

export interface CampaignHealth {
  campaignExternalId: string;
  status: CampaignStatus;
  /** effective status read back from the platform */
  rawStatus: string;
  /** count of ads currently DISAPPROVED */
  disapprovedAds: number;
}
/** What the platform has of one campaign, as set by us (`status` is the configured one, not the effective one). Money in minor units, null when not set. */
export interface CampaignSetState {
  campaign: { status: string; dailyBudgetMinor: number | null; lifetimeBudgetMinor: number | null };
  adSets: Array<{ externalId: string; status: string; dailyBudgetMinor: number | null; lifetimeBudgetMinor: number | null; pixelId: string | null; customEventType: string | null; endTime: string | null }>;
  ads: Array<{ externalId: string; status: string; body: string | null; headline: string | null }>;
}

export interface ExchangeResult {
  token: TokenBundle;
  /** Who signed in, for the connection's label (never a secret). */
  label: string;
  /** The user or customer id, for reconnects. */
  externalUserId: string | null;
  /** True when the token may change things (Meta: `ads_management` was granted). */
  canWrite: boolean;
  scopes: string[];
}

export interface AdsProvider {
  platform: StoredPlatform;
  /** How tokens are kept alive. */
  refreshKind: "refresh_token" | "long_lived";
  authorize(env: ProviderEnv, state: string): { url: string; scopes: string[] };
  exchange(env: ProviderEnv, params: Record<string, string>): Promise<ExchangeResult>;
  refresh(env: ProviderEnv, token: TokenBundle): Promise<TokenBundle>;
  listAccounts(env: ProviderEnv, token: TokenBundle): Promise<ProviderAdAccount[]>;
  listCampaigns(env: ProviderEnv, token: TokenBundle, account: AccountRef): Promise<CampaignInfo[]>;
  insights(env: ProviderEnv, token: TokenBundle, account: AccountRef, range: { since: string; until: string }): Promise<InsightRow[]>;
  /** Per ad and day. Absent on a platform that is not read at ad level. */
  adInsights?(env: ProviderEnv, token: TokenBundle, account: AccountRef, range: AdInsightRange): Promise<AdInsightRow[]>;
  listAds(env: ProviderEnv, token: TokenBundle, account: AccountRef): Promise<AdPolicyRow[]>;
  accountCaps(env: ProviderEnv, token: TokenBundle, account: AccountRef): Promise<AccountCaps>;
  /** The smallest daily budget the account may set, in minor units. Throws when the platform gives none. Meta only. */
  minimumDailyBudget?(env: ProviderEnv, token: TokenBundle, account: AccountRef): Promise<number>;
  campaignHealth(env: ProviderEnv, token: TokenBundle, account: AccountRef, campaignExternalIds: string[]): Promise<CampaignHealth[]>;
  /** Write: creates the campaign PAUSED. */
  createCampaign(env: ProviderEnv, token: TokenBundle, account: AccountRef, request: CreateCampaignRequest): Promise<{ externalId: string; name: string }>;
  /** Write: ACTIVE or PAUSED. */
  setCampaignStatus(env: ProviderEnv, token: TokenBundle, account: AccountRef, campaignExternalId: string, status: "active" | "paused"): Promise<void>;
  /**
   * Write: switch the campaign's paused ad sets and ads ACTIVE (ads first, then ad sets), leaving archived and deleted ones alone. Called only by
   * an approved resume_campaign, before the campaign itself is switched on, so a failure part-way leaves the campaign paused. Optional: a
   * platform without it resumes the campaign only.
   */
  activateCampaignChildren?(env: ProviderEnv, token: TokenBundle, account: AccountRef, campaignExternalId: string): Promise<ChildActivation>;
  /** Write: the campaign's daily budget. Refuses a budget shared with other campaigns, or set on ad sets. */
  setCampaignBudget(env: ProviderEnv, token: TokenBundle, account: AccountRef, campaignExternalId: string, dailyBudgetMinor: number): Promise<void>;
  /** Read: which of these image hashes are in this ad account, with a link to look at each. Optional: a platform without it cannot have a whole campaign proposed. */
  adImages?(env: ProviderEnv, token: TokenBundle, account: AccountRef, hashes: string[]): Promise<Array<{ hash: string; url: string | null }>>;
  /** Read: a campaign with all its ad sets, ads and copy, to compare with what was approved. Optional: a platform without it cannot run a whole campaign. */
  readCampaignSet?(env: ProviderEnv, token: TokenBundle, account: AccountRef, campaignExternalId: string): Promise<CampaignSetState>;
  /** Write: upload an image for ads. Returns the image hash. */
  uploadAdImage(env: ProviderEnv, token: TokenBundle, account: AccountRef, params: { filename: string; imageBase64: string }): Promise<{ imageHash: string }>;
  /** Write: upload a video for ads. Returns the video id. */
  uploadAdVideo(env: ProviderEnv, token: TokenBundle, account: AccountRef, params: { videoUrl: string; title?: string }): Promise<{ videoId: string }>;
  /** Write: creates an ad set PAUSED. */
  createAdSet(env: ProviderEnv, token: TokenBundle, account: AccountRef, request: CreateAdSetRequest): Promise<{ externalId: string; name: string }>;
  /** Write: creates an ad creative. */
  createAdCreative(env: ProviderEnv, token: TokenBundle, account: AccountRef, request: CreateAdCreativeRequest): Promise<{ externalId: string; name: string }>;
  /** Write: creates an ad PAUSED. */
  createAd(env: ProviderEnv, token: TokenBundle, account: AccountRef, request: CreateAdRequest): Promise<{ externalId: string; name: string }>;
  /** Write: creates an ad group PAUSED under a campaign, with a max CPC bid (minor units). */
  createAdGroup(env: ProviderEnv, token: TokenBundle, account: AccountRef, campaignExternalId: string, request: CreateAdGroupRequest): Promise<{ externalId: string; name: string }>;
  /** Write: creates a responsive search ad PAUSED in an ad group. Google only. */
  createResponsiveSearchAd(env: ProviderEnv, token: TokenBundle, account: AccountRef, adGroupExternalId: string, request: CreateResponsiveSearchAdRequest): Promise<{ externalId: string; name: string }>;
  /** Write: adds keywords (positive, or negative when negative:true) to an ad group. */
  addKeywords(env: ProviderEnv, token: TokenBundle, account: AccountRef, adGroupExternalId: string, request: AddKeywordsRequest): Promise<{ added: number }>;
}
