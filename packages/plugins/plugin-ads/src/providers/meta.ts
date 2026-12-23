/**
 * Meta Marketing API (Facebook and Instagram ads), written against Meta's published Graph API. Off until the owner adds the app
 * (client id and secret) or a system-user token; nothing here has run against Meta yet, so the first live read is a check, not a
 * formality (the Setup item says so).
 *
 * Reading: `GET /me/adaccounts`, `GET /act_<id>/campaigns`, `GET /act_<id>/insights` (campaign and ad level, one row per day).
 * Writing (only through `execute.ts`): `POST /act_<id>/campaigns` (always PAUSED), `POST /<campaign id>` for status and budget, ad sets,
 * creatives and ads (always PAUSED), and on an approved resume `POST /<ad or ad set id>` status=ACTIVE for the campaign's paused children.
 *
 * Facts this relies on (Meta's docs, checked 2026-10): `ads_read` is enough to read; `ads_management` also changes things; standard
 * access covers ad accounts the signed-in person owns, managing other businesses' accounts needs advanced access (App Review);
 * `special_ad_categories` is required on campaign creation; budgets are integers in the currency's minor unit; insights `spend` is a
 * decimal string in major units. The token goes in the `Authorization` header, never in a URL.
 */
import { decimalToMinor } from "../money.js";
import { AdsError } from "../domain.js";
import { VERTICAL_PLACEMENTS, placementTargeting } from "../placements.js";
import { FORM_HEADERS, ProviderError, expiresAtFrom, formBody, int, readJson, request, str } from "./http.js";
import type { AccountRef, AccountCaps, AdInsightRow, AdPolicyRow, AdPolicyStatus, AdsProvider, CampaignHealth, CampaignInfo, CampaignStatus, CreateAdSetRequest, CreateAdCreativeRequest, CreateAdRequest, ExchangeResult, InsightRow, ProviderAdAccount, ProviderEnv, TokenBundle } from "./types.js";

/**
 * Placement asset customization: one image per label, a rule for the vertical placements and a catch-all (empty spec) for the rest.
 * https://developers.facebook.com/documentation/ads-commerce/marketing-api/dynamic-creative/placement-asset-customization
 */
function placementAssetFeed(request: CreateAdCreativeRequest) {
  return {
    ad_formats: ["SINGLE_IMAGE"],
    optimization_type: "PLACEMENT",
    images: [
      { hash: request.imageHash, adlabels: [{ name: "square" }] },
      { hash: request.verticalImageHash, adlabels: [{ name: "vertical" }] },
    ],
    bodies: [{ text: request.body }],
    titles: [{ text: request.headline }],
    link_urls: [{ website_url: request.link, ...(request.caption ? { display_url: request.caption } : {}) }],
    call_to_action_types: [request.cta],
    asset_customization_rules: [
      { customization_spec: placementTargeting(VERTICAL_PLACEMENTS), image_label: { name: "vertical" } },
      { customization_spec: {}, image_label: { name: "square" } },
    ],
  };
}

export const DEFAULT_META_VERSION = "v25.0";
const DAY_MS = 86_400_000;
/** Pages followed per read. Insights pages hold 500 rows, so this is 20,000 rows: far more than any real account's window. */
const PAGE_LIMIT = 40;

export const META_READ_SCOPES = ["ads_read"];
export const META_WRITE_SCOPES = ["ads_read", "ads_management"];

/** Which `actions` entry counts as a result, in order of preference, when the account names none (one is used per row: they overlap). */
export const DEFAULT_CONVERSION_ACTIONS = [
  "omni_purchase",
  "purchase",
  "offsite_conversion.fb_pixel_purchase",
  "lead",
  "onsite_conversion.lead_grouped",
  "offsite_conversion.fb_pixel_lead",
  "omni_complete_registration",
  "complete_registration",
  // Schedule (booked calls) last, so a row that already counts something else keeps counting it.
  "schedule_website",
  "schedule_total",
];

/**
 * The action types that count as each pixel event, most exact first. Every key is in Meta's action list
 * (https://developers.facebook.com/docs/marketing-api/reference/ads-action-stats/, `action_type`): `offsite_conversion.fb_pixel_lead`
 * "Leads", `lead` "All offsite leads plus all On-Facebook leads", `schedule_website` "Website Appointments Scheduled", `schedule_total`
 * "Appointments Scheduled", `offsite_conversion.fb_pixel_complete_registration` "Completed Registration", `omni_complete_registration`
 * "Registrations Completed", `offsite_conversion.fb_pixel_purchase` and `omni_purchase` "Purchases". An event not listed here has no mapping.
 */
const EVENT_ACTIONS: Record<string, readonly string[]> = {
  LEAD: ["offsite_conversion.fb_pixel_lead", "lead"],
  SCHEDULE: ["schedule_website", "schedule_total"],
  COMPLETE_REGISTRATION: ["offsite_conversion.fb_pixel_complete_registration", "omni_complete_registration"],
  PURCHASE: ["offsite_conversion.fb_pixel_purchase", "omni_purchase"],
};

type ActionEntry = { action_type?: string; value?: string };
const actionList = (value: unknown): ActionEntry[] => (Array.isArray(value) ? (value as ActionEntry[]) : []);
const actionCount = (entry: ActionEntry): number => (Number.isFinite(Number(entry.value)) ? Number(entry.value) : 0);

/**
 * How many times one pixel event happened in an insights row: the first of its keys the row has, never a sum, and no other event.
 * Meta reports some events in `actions` and some in `conversions`, so both are read. "no mapping" is not zero: the event cannot be judged.
 */
export function resultOf(row: { actions?: unknown; conversions?: unknown }, event: string): number | "no mapping" {
  const name = event.toUpperCase();
  if (!Object.hasOwn(EVENT_ACTIONS, name)) return "no mapping";
  const lists = [actionList(row.actions), actionList(row.conversions)];
  for (const type of EVENT_ACTIONS[name]!) {
    for (const list of lists) {
      const hit = list.find((a) => a.action_type === type);
      if (hit) return actionCount(hit);
    }
  }
  return 0;
}

function version(env: ProviderEnv): string {
  const v = env.app.apiVersion?.trim() || DEFAULT_META_VERSION;
  return v.startsWith("v") ? v : `v${v}`;
}

const graph = (env: ProviderEnv) => `https://graph.facebook.com/${version(env)}`;

const bearer = (token: TokenBundle) => ({ Authorization: `Bearer ${token.accessToken}`, Accept: "application/json" });

async function get<T = Record<string, unknown>>(env: ProviderEnv, token: TokenBundle, path: string, params: Record<string, string | number | undefined>, label: string): Promise<T> {
  const qs = formBody(params);
  const res = await request(`${graph(env)}${path}${qs ? `?${qs}` : ""}`, { fetchImpl: env.fetchImpl, headers: bearer(token) });
  return readJson<T>(res, label);
}

async function post<T = Record<string, unknown>>(env: ProviderEnv, token: TokenBundle, path: string, params: Record<string, string | number | undefined>, label: string): Promise<T> {
  const res = await request(`${graph(env)}${path}`, { fetchImpl: env.fetchImpl, method: "POST", headers: { ...FORM_HEADERS, ...bearer(token) }, body: formBody(params) });
  return readJson<T>(res, label);
}

interface Page<T> {
  data?: T[];
  paging?: { cursors?: { after?: string }; next?: string };
}

/** Follows `paging.cursors.after` ourselves: Meta's `paging.next` URL carries the access token in its query string. */
async function pages<T>(env: ProviderEnv, token: TokenBundle, path: string, params: Record<string, string | number | undefined>, label: string): Promise<T[]> {
  const out: T[] = [];
  let after: string | undefined;
  for (let i = 0; i < PAGE_LIMIT; i += 1) {
    const page = await get<Page<T>>(env, token, path, { ...params, ...(after ? { after } : {}) }, label);
    out.push(...(page.data ?? []));
    after = page.paging?.next ? page.paging.cursors?.after : undefined;
    if (!after) return out;
  }
  // More pages exist than we follow. Handing back the part we have would look like a complete answer: days and campaigns missing from it would
  // read as "the platform stopped returning them" and be zeroed. Fail the read instead, so it is seen and nothing real is overwritten.
  throw new ProviderError(`${label} has more than ${PAGE_LIMIT} pages, so the answer would be incomplete and nothing was changed. Ask for fewer days, or tell the platform team.`);
}

/** True when a campaign read from Meta (`campaign{daily_budget,lifetime_budget}`) carries a non-zero budget of its own (CBO). */
function hasCampaignBudget(campaign: unknown): boolean {
  if (!campaign || typeof campaign !== "object") return false;
  const c = campaign as Record<string, unknown>;
  const positive = (v: unknown) => v !== undefined && v !== null && Number(v) > 0;
  return positive(c.daily_budget) || positive(c.lifetime_budget);
}

const actId = (externalId: string) => (externalId.startsWith("act_") ? externalId : `act_${externalId}`);

function accountStatus(code: unknown): ProviderAdAccount["status"] {
  // 1 ACTIVE, 2 DISABLED, 3 UNSETTLED, 7 PENDING_RISK_REVIEW, 8 PENDING_SETTLEMENT, 9 IN_GRACE_PERIOD, 100 PENDING_CLOSURE, 101 CLOSED
  const n = int(code);
  if (n === 1 || n === 9) return "active";
  if (n === 3 || n === 7 || n === 8) return "paused";
  return "disabled";
}

export function campaignStatus(effective: unknown): CampaignStatus {
  const s = str(effective).toUpperCase();
  if (s === "ACTIVE") return "active";
  if (s === "PAUSED" || s === "CAMPAIGN_PAUSED" || s === "ADSET_PAUSED") return "paused";
  if (s === "ARCHIVED" || s === "DELETED") return "archived";
  return "other";
}

/**
 * Result count and value of one insights row: the first preferred action type the row has (they overlap, so never summed). All of
 * `actions` is tried before `conversions`, so a row that counted an `actions` entry before `conversions` was read still counts it.
 */
export function conversionOf(row: { actions?: unknown; conversions?: unknown; action_values?: unknown }, currency: string, preferred: string[]): { conversions: number; valueMinor: number } {
  const order = preferred.length ? preferred : DEFAULT_CONVERSION_ACTIONS;
  const values = actionList(row.action_values);
  for (const list of [actionList(row.actions), actionList(row.conversions)]) {
    for (const type of order) {
      const hit = list.find((a) => a.action_type === type);
      if (!hit) continue;
      const valueText = values.find((v) => v.action_type === type)?.value;
      return { conversions: actionCount(hit), valueMinor: valueText ? decimalToMinor(valueText, currency) ?? 0 : 0 };
    }
  }
  return { conversions: 0, valueMinor: 0 };
}

export const metaProvider: AdsProvider = {
  platform: "meta",
  refreshKind: "long_lived",

  authorize(env, state) {
    const scopes = env.app.requestWrite ? META_WRITE_SCOPES : META_READ_SCOPES;
    const params = formBody({ client_id: env.app.clientId, redirect_uri: env.redirectUri, state, scope: scopes.join(","), response_type: "code" });
    return { url: `https://www.facebook.com/${version(env)}/dialog/oauth?${params}`, scopes };
  },

  async exchange(env, params): Promise<ExchangeResult> {
    const code = params.code;
    if (!code) throw new ProviderError("Meta did not send an authorization code. Start the connection again.");
    const short = await readJson<{ access_token?: string }>(
      await request(`${graph(env)}/oauth/access_token?${formBody({ client_id: env.app.clientId, client_secret: env.app.clientSecret, redirect_uri: env.redirectUri, code })}`, { fetchImpl: env.fetchImpl }),
      "Meta sign-in",
    );
    if (!short.access_token) throw new ProviderError("Meta did not return an access token.");
    const long = await readJson<{ access_token?: string; expires_in?: number }>(
      await request(`${graph(env)}/oauth/access_token?${formBody({ grant_type: "fb_exchange_token", client_id: env.app.clientId, client_secret: env.app.clientSecret, fb_exchange_token: short.access_token })}`, { fetchImpl: env.fetchImpl }),
      "Meta long-lived token",
    );
    const accessToken = long.access_token ?? short.access_token;
    const token: TokenBundle = { accessToken, expiresAt: expiresAtFrom(long.expires_in) ?? new Date(Date.now() + 60 * DAY_MS).toISOString() };
    const me = await get<{ id?: string; name?: string }>(env, token, "/me", { fields: "id,name" }, "Meta profile");
    const perms = await get<Page<{ permission?: string; status?: string }>>(env, token, "/me/permissions", {}, "Meta permissions").catch(() => ({ data: [] as Array<{ permission?: string; status?: string }> }));
    const granted = (perms.data ?? []).filter((p) => p.status === "granted").map((p) => str(p.permission));
    token.scopes = granted;
    return { token, label: me.name ? `${me.name} (Meta)` : "Meta", externalUserId: me.id ?? null, canWrite: granted.includes("ads_management"), scopes: granted };
  },

  async refresh(env, token) {
    // A still-valid long-lived token is exchanged again for a fresh 60 days.
    const data = await readJson<{ access_token?: string; expires_in?: number }>(
      await request(`${graph(env)}/oauth/access_token?${formBody({ grant_type: "fb_exchange_token", client_id: env.app.clientId, client_secret: env.app.clientSecret, fb_exchange_token: token.accessToken })}`, { fetchImpl: env.fetchImpl }),
      "Meta token refresh",
    );
    if (!data.access_token) throw new ProviderError("Meta did not return a refreshed token.", { tokenInvalid: true });
    return { ...token, accessToken: data.access_token, expiresAt: expiresAtFrom(data.expires_in) ?? new Date(Date.now() + 60 * DAY_MS).toISOString() };
  },

  async listAccounts(env, token) {
    const rows = await pages<Record<string, unknown>>(env, token, "/me/adaccounts", { fields: "id,account_id,name,currency,timezone_name,account_status,business{name}", limit: 100 }, "Meta ad accounts");
    return rows
      .filter((r) => str(r.account_id) || str(r.id))
      .map((r) => ({
        externalId: str(r.account_id) || str(r.id).replace(/^act_/, ""),
        name: str(r.name) || `Ad account ${str(r.account_id)}`,
        currency: str(r.currency).toUpperCase() || "USD",
        timezone: str(r.timezone_name) || null,
        status: accountStatus(r.account_status),
        business: typeof r.business === "object" && r.business ? str((r.business as { name?: unknown }).name) || null : null,
      }));
  },

  async listCampaigns(env, token, account) {
    const rows = await pages<Record<string, unknown>>(
      env,
      token,
      `/${actId(account.externalId)}/campaigns`,
      { fields: "id,name,objective,effective_status,daily_budget,lifetime_budget", limit: 200, effective_status: JSON.stringify(["ACTIVE", "PAUSED", "IN_PROCESS", "WITH_ISSUES"]) },
      "Meta campaigns",
    );
    return rows.map((r): CampaignInfo => ({
      externalId: str(r.id),
      name: str(r.name),
      status: campaignStatus(r.effective_status),
      rawStatus: str(r.effective_status),
      objective: str(r.objective) || null,
      channel: "meta",
      // Budgets are minor units, as integers in a string. The account's exponent is not needed to keep them.
      dailyBudgetMinor: r.daily_budget !== undefined ? int(r.daily_budget) : null,
      lifetimeBudgetMinor: r.lifetime_budget !== undefined ? int(r.lifetime_budget) : null,
    }));
  },

  async insights(env, token, account, range) {
    const rows = await pages<Record<string, unknown>>(
      env,
      token,
      `/${actId(account.externalId)}/insights`,
      {
        level: "campaign",
        time_increment: 1,
        time_range: JSON.stringify({ since: range.since, until: range.until }),
        fields: "campaign_id,campaign_name,spend,impressions,clicks,actions,conversions,action_values,account_currency",
        limit: 500,
      },
      "Meta insights",
    );
    const out: InsightRow[] = [];
    for (const r of rows) {
      const day = str(r.date_start);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !str(r.campaign_id)) continue;
      const currency = str(r.account_currency) || account.currency;
      const { conversions, valueMinor } = conversionOf(r, currency, account.conversionActions ?? []);
      out.push({
        campaignExternalId: str(r.campaign_id),
        campaignName: str(r.campaign_name),
        day,
        spendMinor: decimalToMinor(str(r.spend) || "0", currency) ?? 0,
        impressions: int(r.impressions),
        clicks: int(r.clicks),
        conversions,
        valueMinor,
      });
    }
    return out;
  },

  async adInsights(env, token, account, range) {
    const rows = await pages<Record<string, unknown>>(
      env,
      token,
      range.campaignExternalId ? `/${range.campaignExternalId}/insights` : `/${actId(account.externalId)}/insights`,
      {
        level: "ad",
        // Without a time increment Meta answers one row per ad for the whole range, and only that row has the range's own frequency.
        ...(range.total ? {} : { time_increment: 1 }),
        time_range: JSON.stringify({ since: range.since, until: range.until }),
        fields: "campaign_id,ad_id,spend,impressions,clicks,frequency,actions,conversions,account_currency",
        limit: 500,
      },
      "Meta ad insights",
    );
    const out: AdInsightRow[] = [];
    for (const r of rows) {
      const day = str(r.date_start);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !str(r.campaign_id) || !str(r.ad_id)) continue;
      const currency = str(r.account_currency) || account.currency;
      out.push({
        campaignExternalId: str(r.campaign_id),
        adExternalId: str(r.ad_id),
        day,
        spendMinor: decimalToMinor(str(r.spend) || "0", currency) ?? 0,
        impressions: int(r.impressions),
        clicks: int(r.clicks),
        frequency: Number(r.frequency) || 0,
        conversions: conversionOf(r, currency, account.conversionActions ?? []).conversions,
        raw: { actions: r.actions, conversions: r.conversions },
      });
    }
    return out;
  },

  async listAds(env, token, account) {
    const ads = await pages<Record<string, unknown>>(
      env,
      token,
      `/${actId(account.externalId)}/ads`,
      {
        fields: "id,name,adset_id,creative,status,ad_review_feedback{ad_review_status,feedback}",
        limit: 500,
      },
      "Meta list ads",
    );
    const out: AdPolicyRow[] = [];
    for (const ad of ads) {
      const creative = ad.creative as Record<string, unknown> | undefined;
      const review = ad.ad_review_feedback as Record<string, unknown> | undefined;
      const policyStatus = review ? (str(review.ad_review_status).toUpperCase() as AdPolicyStatus) : "ACTIVE";
      const feedback = review && review.feedback ? (Array.isArray(review.feedback) ? (review.feedback as Array<{ message?: string }>)[0]?.message : str(review.feedback)) ?? null : null;
      out.push({
        externalId: str(ad.id),
        name: str(ad.name),
        adSetExternalId: str(ad.adset_id) || null,
        creativeExternalId: creative ? str(creative.id) : null,
        rawStatus: str(ad.status),
        policyStatus,
        feedback,
      });
    }
    return out;
  },

  async createCampaign(env, token, account, request_) {
    const created = await post<{ id?: string }>(
      env,
      token,
      `/${actId(account.externalId)}/campaigns`,
      {
        name: request_.name,
        objective: request_.objective,
        // Always paused: making it live is a separate request with its own approval.
        status: "PAUSED",
        special_ad_categories: JSON.stringify(request_.specialAdCategories ?? []),
        daily_budget: request_.dailyBudgetMinor,
        bid_strategy: "LOWEST_COST_WITHOUT_CAP",
      },
      "Meta create campaign",
    );
    if (!created.id) throw new ProviderError("Meta did not return the new campaign's id.");
    return { externalId: created.id, name: request_.name };
  },

  async setCampaignStatus(env, token, _account, campaignExternalId, status) {
    const res = await post<{ success?: boolean }>(env, token, `/${campaignExternalId}`, { status: status === "active" ? "ACTIVE" : "PAUSED" }, "Meta campaign status");
    if (res.success === false) throw new ProviderError("Meta did not accept the status change.");
  },

  async activateCampaignChildren(env, token, _account, campaignExternalId) {
    // Ads first, then ad sets: the caller switches the campaign on last, so nothing delivers until every child switched on.
    const activate = async (edge: "ads" | "adsets", label: string): Promise<string[]> => {
      const rows = await pages<Record<string, unknown>>(env, token, `/${campaignExternalId}/${edge}`, { fields: "id,status", limit: 200 }, `Meta campaign ${label}`);
      const out: string[] = [];
      for (const row of rows) {
        const status = str(row.status).toUpperCase();
        if (status !== "PAUSED") continue; // ACTIVE already; ARCHIVED and DELETED stay as they are.
        const id = str(row.id);
        const res = await post<{ success?: boolean }>(env, token, `/${id}`, { status: "ACTIVE" }, `Meta ${label} status`);
        if (res.success === false) throw new ProviderError(`Meta did not switch on ${label} ${id}.`);
        out.push(id);
      }
      return out;
    };
    const ads = await activate("ads", "ad");
    const adSets = await activate("adsets", "ad set");
    return { adSets, ads };
  },

  async setCampaignBudget(env, token, _account, campaignExternalId, dailyBudgetMinor) {
    // A campaign whose budget sits on its ad sets cannot take one here; say so instead of letting Meta fail obscurely.
    const current = await get<{ daily_budget?: string; lifetime_budget?: string }>(env, token, `/${campaignExternalId}`, { fields: "daily_budget,lifetime_budget" }, "Meta campaign budget");
    if (current.daily_budget === undefined) {
      throw new AdsError(current.lifetime_budget !== undefined
        ? "This campaign has a lifetime budget; change it in Meta Ads Manager."
        : "This campaign's budget is set on its ad sets, not on the campaign; change it in Meta Ads Manager.");
    }
    const res = await post<{ success?: boolean }>(env, token, `/${campaignExternalId}`, { daily_budget: dailyBudgetMinor }, "Meta campaign budget");
    if (res.success === false) throw new ProviderError("Meta did not accept the budget change.");
  },

  async adImages(env, token, account, hashes) {
    if (!hashes.length) return [];
    const rows = await pages<Record<string, unknown>>(env, token, `/${actId(account.externalId)}/adimages`, { fields: "hash,permalink_url,status", hashes: JSON.stringify(hashes), limit: 200 }, "Meta ad images");
    return rows
      .filter((r) => str(r.hash) && str(r.status).toUpperCase() !== "DELETED")
      .map((r) => ({ hash: str(r.hash), url: str(r.permalink_url).startsWith("https://") ? str(r.permalink_url) : null }));
  },

  async readCampaignSet(env, token, _account, campaignExternalId) {
    // Meta sends "0" (or nothing) for a budget that is not set.
    const budget = (v: unknown) => (v !== undefined && v !== null && int(v) > 0 ? int(v) : null);
    const campaign = await get<Record<string, unknown>>(env, token, `/${campaignExternalId}`, { fields: "id,status,daily_budget,lifetime_budget" }, "Meta campaign read-back");
    const adSets = await pages<Record<string, unknown>>(env, token, `/${campaignExternalId}/adsets`, { fields: "id,status,daily_budget,lifetime_budget,end_time,promoted_object", limit: 200 }, "Meta ad set read-back");
    const ads = await pages<Record<string, unknown>>(env, token, `/${campaignExternalId}/ads`, { fields: "id,status,creative{id,body,title,object_story_spec}", limit: 200 }, "Meta ad read-back");
    return {
      campaign: { status: str(campaign.status), dailyBudgetMinor: budget(campaign.daily_budget), lifetimeBudgetMinor: budget(campaign.lifetime_budget) },
      adSets: adSets.map((s) => {
        const promoted = (s.promoted_object ?? {}) as Record<string, unknown>;
        return { externalId: str(s.id), status: str(s.status), dailyBudgetMinor: budget(s.daily_budget), lifetimeBudgetMinor: budget(s.lifetime_budget), pixelId: str(promoted.pixel_id) || null, customEventType: str(promoted.custom_event_type) || null, endTime: str(s.end_time) || null };
      }),
      ads: ads.map((a) => {
        const creative = (a.creative ?? {}) as { body?: unknown; title?: unknown; object_story_spec?: { link_data?: { message?: unknown; name?: unknown } } };
        const link = creative.object_story_spec?.link_data;
        return { externalId: str(a.id), status: str(a.status), body: str(link?.message ?? creative.body) || null, headline: str(link?.name ?? creative.title) || null };
      }),
    };
  },

  async uploadAdImage(env, token, account, { filename, imageBase64 }) {
    const images = await post<{ images?: Record<string, { hash?: string }> }>(
      env,
      token,
      `/${actId(account.externalId)}/adimages`,
      { bytes: imageBase64 },
      "Meta upload ad image",
    );
    // A `bytes` upload comes back keyed "bytes" (not by our filename); a named file upload is keyed by its name.
    const entries = images.images ?? {};
    const hash = entries[filename]?.hash ?? entries.bytes?.hash ?? Object.values(entries).find((e) => e?.hash)?.hash;
    if (!hash) throw new ProviderError("Meta did not return the image hash.");
    return { imageHash: hash };
  },

  async uploadAdVideo(env, token, account, { videoUrl, title }) {
    const uploaded = await post<{ id?: string }>(
      env,
      token,
      `/${actId(account.externalId)}/advideos`,
      { file_url: videoUrl, ...(title ? { title } : {}) },
      "Meta upload ad video",
    );
    if (!uploaded.id) throw new ProviderError("Meta did not return the video id.");
    return { videoId: uploaded.id };
  },

  async createAdSet(env, token, account, request) {
    const targeting = {
      geo_locations: { countries: request.targeting.countries },
      age_min: request.targeting.ageMin,
      age_max: request.targeting.ageMax,
      ...(request.targeting.interests?.length ? { interests: request.targeting.interests } : {}),
      ...(request.publisherPlatforms?.length ? { publisher_platforms: request.publisherPlatforms } : {}),
      ...(request.placements?.length ? placementTargeting(request.placements) : {}),
    };
    // Under a campaign with its own budget (CBO) the ad set carries no budget and no bid strategy: Meta refuses both there. Without CBO the
    // ad set's lifetime budget is the only bound, so it must be there (and an end time with it).
    const ownBudget = request.lifetimeBudgetMinor !== null && request.lifetimeBudgetMinor !== undefined;
    if (ownBudget && !(request.lifetimeBudgetMinor! > 0)) throw new AdsError("An ad set's lifetime budget must be more than zero.");
    if (ownBudget && (!request.startDate || !request.endDate)) throw new AdsError("An ad set with its own lifetime budget needs a start and an end date.");
    const created = await post<{ id?: string }>(
      env,
      token,
      `/${actId(account.externalId)}/adsets`,
      {
        name: request.name,
        campaign_id: request.campaignExternalId,
        ...(ownBudget ? { lifetime_budget: request.lifetimeBudgetMinor!, bid_strategy: "LOWEST_COST_WITHOUT_CAP" } : {}),
        ...(request.startDate ? { start_time: `${request.startDate}T00:00:00` } : {}),
        ...(request.endDate ? { end_time: `${request.endDate}T23:59:59` } : {}),
        billing_event: request.billingEvent,
        optimization_goal: request.optimizationGoal,
        ...(request.promotedObject ? { promoted_object: JSON.stringify({ pixel_id: request.promotedObject.pixelId, custom_event_type: request.promotedObject.customEventType }) } : {}),
        status: "PAUSED",
        targeting: JSON.stringify(targeting),
      },
      "Meta create ad set",
    );
    if (!created.id) throw new ProviderError("Meta did not return the new ad set's id.");
    return { externalId: created.id, name: request.name };
  },

  async createAdCreative(env, token, account, request) {
    // Meta: `message` is the primary text above the media, `name` (link) / `title` (video) the headline under it. The caption (display URL) is
    // sent only from its own field (PAR-20655).
    // A video creative approved before the thumbnail was required (PAR-22505) stops here, before Meta.
    if (request.videoId && !request.imageHash) throw new AdsError("A video creative needs a thumbnail image (imageHash). Propose it again with one.");
    const vertical = request.verticalImageHash;
    if (vertical && (request.videoId || !request.imageHash)) throw new AdsError("A vertical image goes with a square image, not with a video.");
    if (vertical && !request.instagramUserId) throw new AdsError("A creative with a vertical image needs instagramUserId. Propose it again with one.");
    const cta = { type: request.cta, value: { link: request.link } };
    const storySpec = request.videoId
      ? {
          video_data: {
            video_id: request.videoId,
            message: request.body,
            title: request.headline,
            ...(request.caption ? { link_description: request.caption } : {}),
            call_to_action: cta,
            image_hash: request.imageHash,
          },
        }
      : {
          link_data: {
            link: request.link,
            message: request.body,
            name: request.headline,
            ...(request.caption ? { caption: request.caption } : {}),
            call_to_action: cta,
            ...(request.imageHash ? { image_hash: request.imageHash } : {}),
          },
        };
    const created = await post<{ id?: string }>(
      env,
      token,
      `/${actId(account.externalId)}/adcreatives`,
      // Meta: `name` and `object_story_spec` are top-level fields of /adcreatives, not wrapped in `creative` (that is /ads).
      // https://developers.facebook.com/docs/marketing-api/reference/ad-creative/
      vertical
        ? {
            name: request.name,
            object_story_spec: JSON.stringify({ page_id: request.pageId, instagram_user_id: request.instagramUserId }),
            asset_feed_spec: JSON.stringify(placementAssetFeed(request)),
          }
        : { name: request.name, object_story_spec: JSON.stringify({ page_id: request.pageId, ...storySpec }) },
      "Meta create ad creative",
    );
    if (!created.id) throw new ProviderError("Meta did not return the new creative's id.");
    return { externalId: created.id, name: request.name };
  },

  async createAd(env, token, account, request) {
    const created = await post<{ id?: string }>(
      env,
      token,
      `/${actId(account.externalId)}/ads`,
      {
        name: request.name,
        adset_id: request.adSetExternalId,
        creative: JSON.stringify({ creative_id: request.creativeExternalId }),
        status: request.status === "ACTIVE" ? "ACTIVE" : "PAUSED",
      },
      "Meta create ad",
    );
    if (!created.id) throw new ProviderError("Meta did not return the new ad's id.");
    return { externalId: created.id, name: request.name };
  },

  async createAdGroup() {
    throw new AdsError("Ad groups and keywords are Google Ads only; use ad sets on Meta.");
  },

  async createResponsiveSearchAd() {
    throw new AdsError("Responsive search ads are Google Ads only; use create_ad_creative and create_ad on Meta.");
  },

  async addKeywords() {
    throw new AdsError("Ad groups and keywords are Google Ads only; use ad sets on Meta.");
  },

  async accountCaps(env, token, account): Promise<AccountCaps> {
    const accountData = await get<{ spend_cap?: unknown; currency?: string }>(env, token, `/${actId(account.externalId)}`, { fields: "spend_cap,currency" }, "Meta account caps");
    const spendCapStr = str(accountData.spend_cap);
    const spendCapMinor = spendCapStr && spendCapStr !== "0" ? int(spendCapStr) : null;
    const adSetRows = await pages<Record<string, unknown>>(env, token, `/${actId(account.externalId)}/adsets`, { fields: "id,campaign_id,lifetime_budget,effective_status,campaign{daily_budget,lifetime_budget}", limit: 200 }, "Meta ad sets");
    const adSets = adSetRows
      .filter((r) => {
        const status = str(r.effective_status).toUpperCase();
        return status !== "ARCHIVED" && status !== "DELETED";
      })
      .map((r) => ({
        externalId: str(r.id),
        campaignExternalId: str(r.campaign_id),
        lifetimeBudgetMinor: r.lifetime_budget !== undefined && str(r.lifetime_budget) !== "0" ? int(r.lifetime_budget) : null,
        campaignBudget: hasCampaignBudget(r.campaign),
      }));
    return { spendCapMinor, adSets };
  },

  /**
   * `minimum_budgets` gives one row per currency, in the same minor units as `daily_budget`, with a figure per way of being billed. We use
   * `min_daily_budget_imp`: a whole campaign's ad set always bills by impressions, and any objective may, so it is the lowest figure that can be
   * right. The click and video figures would refuse campaigns Meta accepts.
   */
  async minimumDailyBudget(env, token, account) {
    const rows = await pages<Record<string, unknown>>(env, token, `/${actId(account.externalId)}/minimum_budgets`, { fields: "currency,min_daily_budget_imp" }, "Meta minimum budgets");
    const minimum = int(rows.find((r) => str(r.currency).toUpperCase() === account.currency.toUpperCase())?.min_daily_budget_imp);
    if (minimum <= 0) throw new ProviderError(`Meta gave no minimum daily budget for ${account.currency}.`);
    return minimum;
  },

  async campaignHealth(env, token, account, campaignExternalIds): Promise<CampaignHealth[]> {
    if (campaignExternalIds.length === 0) return [];
    const campaignRows = await get<Page<Record<string, unknown>>>(
      env,
      token,
      `/${actId(account.externalId)}/campaigns`,
      { fields: "id,effective_status", filtering: JSON.stringify([{ field: "id", operator: "IN", value: campaignExternalIds }]) },
      "Meta campaign health",
    );
    const campaignMap = new Map<string, { status: CampaignStatus; rawStatus: string }>();
    for (const row of campaignRows.data ?? []) {
      const id = str(row.id);
      if (id) campaignMap.set(id, { status: campaignStatus(row.effective_status), rawStatus: str(row.effective_status) });
    }
    const adRows = await pages<Record<string, unknown>>(
      env,
      token,
      `/${actId(account.externalId)}/ads`,
      { fields: "campaign_id,effective_status", filtering: JSON.stringify([{ field: "effective_status", operator: "IN", value: ["DISAPPROVED"] }]) },
      "Meta disapproved ads",
    );
    const disapprovedCount = new Map<string, number>();
    for (const row of adRows) {
      const campaignId = str(row.campaign_id);
      if (campaignId) disapprovedCount.set(campaignId, (disapprovedCount.get(campaignId) ?? 0) + 1);
    }
    return campaignExternalIds.map((id) => {
      const info = campaignMap.get(id) ?? { status: "other" as const, rawStatus: "UNKNOWN" };
      return { campaignExternalId: id, status: info.status, rawStatus: info.rawStatus, disapprovedAds: disapprovedCount.get(id) ?? 0 };
    });
  },
};
