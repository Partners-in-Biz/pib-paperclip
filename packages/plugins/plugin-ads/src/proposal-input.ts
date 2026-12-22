/**
 * Turns what an agent or a person asks for into a checked proposal payload: which account, which campaign, the numbers in minor units,
 * what it adds to the month. Reads the registry (accounts, synced campaigns) so a proposal can only name things that exist in its scope.
 */
import { placementLabels, placementTargeting, placementsFrom } from "./placements.js";
import { assertSetsMayResume } from "./campaign-set-state.js";
import { AdsError, minorField, objectParams, optionalString, requiredString, stringList } from "./domain.js";
import { addDays, isDay, todayIn } from "./dates.js";
import { getAccount, getCampaign, type AccountRow, type ScopeRow } from "./db.js";
import { validateResponsiveSearchAd } from "./rsa.js";
import { appSettingsFrom, GOOGLE_APP_CHANNEL } from "./providers/google-app.js";
import { GOOGLE_VIDEO_CHANNEL, videoObjective, videoSettingsFrom } from "./providers/google-video.js";
import { videoAdFrom } from "./providers/google-video-ad.js";
import { asksForActive } from "./owner-route.js";
import { PROPOSAL_KINDS, type ProposalKind } from "./platforms.js";
import type { SpendAddition } from "./budgets.js";
import type { AdsRuntime } from "./runtime.js";

export const META_OBJECTIVES = ["OUTCOME_LEADS", "OUTCOME_TRAFFIC", "OUTCOME_SALES", "OUTCOME_AWARENESS", "OUTCOME_ENGAGEMENT", "OUTCOME_APP_PROMOTION"] as const;
export const GOOGLE_CHANNELS = ["SEARCH", GOOGLE_APP_CHANNEL, GOOGLE_VIDEO_CHANNEL] as const;
export const META_SPECIAL_CATEGORIES = ["CREDIT", "EMPLOYMENT", "HOUSING", "ISSUES_ELECTIONS_POLITICS", "ONLINE_GAMBLING_AND_GAMING", "FINANCIAL_PRODUCTS_SERVICES"] as const;
export const OPTIMIZATION_GOALS = ["LINK_CLICKS", "LANDING_PAGE_VIEWS", "IMPRESSIONS", "REACH", "OFFSITE_CONVERSIONS", "APP_INSTALLS"] as const;
export const BILLING_EVENTS = ["IMPRESSIONS", "LINK_CLICKS"] as const;
/** Meta standard website events an ad set can optimise for (`promoted_object.custom_event_type`). */
export const META_CONVERSION_EVENTS = ["LEAD", "COMPLETE_REGISTRATION", "CONTACT", "SCHEDULE", "SUBMIT_APPLICATION", "SUBSCRIBE", "START_TRIAL", "PURCHASE", "ADD_TO_CART", "INITIATED_CHECKOUT", "ADD_PAYMENT_INFO", "ADD_TO_WISHLIST", "VIEW_CONTENT", "SEARCH", "FIND_LOCATION", "CUSTOMIZE_PRODUCT", "DONATE", "OTHER"] as const;
/** Campaign objectives whose ad sets cannot optimise for a website conversion (OFFSITE_CONVERSIONS); lead, sales and engagement campaigns can. */
const NON_CONVERSION_OBJECTIVES = ["OUTCOME_TRAFFIC", "OUTCOME_AWARENESS", "OUTCOME_APP_PROMOTION"];
export const CREATIVE_CTAS = ["LEARN_MORE", "SHOP_NOW", "SIGN_UP", "DOWNLOAD", "BOOK_TRAVEL", "CONTACT_US", "GET_OFFER", "SUBSCRIBE", "APPLY_NOW", "ORDER_NOW", "GET_QUOTE", "WATCH_MORE"] as const;

export interface CampaignTarget {
  accountId: string;
  accountName: string;
  platform: string;
  campaignExternalId: string;
  campaignName: string;
  dailyBudgetMinor: number | null;
  status: string;
  spendMonthMinor?: number;
}

export interface Creative {
  headline: string | null;
  primaryText: string | null;
  description: string | null;
  callToAction: string | null;
  landingUrl: string | null;
}

export interface Normalized {
  kind: ProposalKind;
  accountId: string | null;
  platform: string | null;
  currency: string;
  /** The checked payload: what the approver is shown and what the hash covers. */
  payload: Record<string, unknown>;
  title: string;
  /** One or two plain sentences. */
  summary: string;
  /** What it adds to spend this month (null: nothing, or not a spend change). */
  addition: SpendAddition | null;
  creative: Creative | null;
  /** Further copy lines the precheck must read too (an RSA has up to 19 texts; `creative` carries only the first few). */
  extraCopy?: Array<{ where: string; field: "headline" | "primaryText" | "description"; text: string }>;
  /** The images of a whole campaign as the ad account has them, for the approval card (links are shown, not approved). */
  images?: Array<{ hash: string; url: string | null }>;
  specialAdCategories: string[];
  /** The revision of the brief a whole campaign was built from. */
  briefRevision?: number;
}

function creativeFrom(raw: unknown): Creative | null {
  if (raw === undefined || raw === null) return null;
  const c = objectParams(raw);
  const text = (key: string, max: number) => optionalString(c, key, max) ?? null;
  const creative = { headline: text("headline", 200), primaryText: text("primaryText", 2200), description: text("description", 300), callToAction: text("callToAction", 60), landingUrl: text("landingUrl", 500) };
  return Object.values(creative).some(Boolean) ? creative : null;
}

/**
 * The ad set's conversion target. OFFSITE_CONVERSIONS needs a pixel and its event, and a pixel event goes only with OFFSITE_CONVERSIONS; Meta
 * bills conversion optimisation by impressions, and only lead, sales and engagement campaigns can optimise for a website event.
 */
function promotedObjectFrom(raw: unknown, optimizationGoal: string, billingEvent: string, campaignObjective: string | null): { pixelId: string; customEventType: string } | null {
  const conversions = optimizationGoal === "OFFSITE_CONVERSIONS";
  if (raw === undefined || raw === null) {
    if (conversions) throw new AdsError("optimizationGoal OFFSITE_CONVERSIONS needs promotedObject: { pixelId, customEventType } (e.g. the pixel's SCHEDULE or LEAD event).");
    return null;
  }
  if (!conversions) throw new AdsError("promotedObject (a pixel event) only goes with optimizationGoal OFFSITE_CONVERSIONS.");
  const o = objectParams(raw);
  const pixelId = requiredString(o, "pixelId", 30);
  if (!/^\d{5,30}$/.test(pixelId)) throw new AdsError("promotedObject.pixelId must be the pixel's id (digits only)");
  const customEventType = requiredString(o, "customEventType", 40).toUpperCase();
  if (!(META_CONVERSION_EVENTS as readonly string[]).includes(customEventType)) throw new AdsError(`promotedObject.customEventType must be one of ${META_CONVERSION_EVENTS.join(", ")}`);
  if (billingEvent !== "IMPRESSIONS") throw new AdsError("With optimizationGoal OFFSITE_CONVERSIONS, billingEvent must be IMPRESSIONS.");
  if (campaignObjective && NON_CONVERSION_OBJECTIVES.includes(campaignObjective.toUpperCase())) {
    throw new AdsError(`A ${campaignObjective} campaign cannot optimise for a website conversion; use an OUTCOME_LEADS, OUTCOME_SALES or OUTCOME_ENGAGEMENT campaign.`);
  }
  return { pixelId, customEventType };
}

async function accountFor(rt: AdsRuntime, scope: ScopeRow, accountId: string): Promise<AccountRow> {
  const account = await getAccount(rt.ctx, rt.companyId, accountId);
  if (!account || account.status !== "active") throw new AdsError("That ad account was not found or is not active. Use list-ad-accounts for the ids.");
  if (account.scope_key !== scope.scope_key) throw new AdsError("That ad account belongs to another scope. A proposal covers one scope only.");
  if (account.currency !== scope.currency) throw new AdsError(`That account is in ${account.currency} and the scope budgets in ${scope.currency}.`);
  return account;
}

async function targetsFrom(rt: AdsRuntime, scope: ScopeRow, raw: unknown): Promise<CampaignTarget[]> {
  if (!Array.isArray(raw) || raw.length === 0) throw new AdsError("targets is required: a list of { accountId, campaignExternalId } (from list-ad-campaigns)");
  if (raw.length > 25) throw new AdsError("At most 25 campaigns in one proposal.");
  const out: CampaignTarget[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const t = objectParams(item);
    const account = await accountFor(rt, scope, requiredString(t, "accountId"));
    const externalId = requiredString(t, "campaignExternalId");
    const key = `${account.id}|${externalId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const campaign = await getCampaign(rt.ctx, rt.companyId, account.id, externalId);
    if (!campaign) throw new AdsError(`Campaign ${externalId} is not known for ${account.name}. Sync the account first (sync-ad-account), then list-ad-campaigns for the ids.`);
    out.push({ accountId: account.id, accountName: account.name, platform: account.platform, campaignExternalId: externalId, campaignName: campaign.name, dailyBudgetMinor: campaign.daily_budget_minor, status: campaign.status });
  }
  return out;
}

export async function normalizeProposal(rt: AdsRuntime, scope: ScopeRow, input: Record<string, unknown>): Promise<Normalized> {
  const kind = optionalKind(input.kind);
  if (asksForActive({ kind, payload: input })) throw new AdsError("Everything is created PAUSED; leave status out (or set it to PAUSED). Once created, change the status in a separate proposal.", "not_paused");
  const reason = optionalString(input, "reason", 1000) ?? null;
  const today = todayIn(rt.config.timezone, rt.now());

  if (kind === "create_campaign") {
    const account = await accountFor(rt, scope, requiredString(input, "accountId"));
    const name = requiredString(input, "name", 120);
    if (name.length < 3) throw new AdsError("name is too short");
    const asked = (optionalString(input, "objective", 40) ?? (account.platform === "google" ? "SEARCH" : "OUTCOME_LEADS")).toUpperCase();
    // Google's API cannot create a VIDEO campaign; a YouTube video campaign is a YouTube-only Demand Gen campaign.
    const objective = account.platform === "google" ? videoObjective(asked) : asked;
    const allowed: readonly string[] = account.platform === "google" ? GOOGLE_CHANNELS : account.platform === "meta" ? META_OBJECTIVES : [...META_OBJECTIVES, ...GOOGLE_CHANNELS];
    if (!allowed.includes(objective)) throw new AdsError(`objective must be one of ${allowed.join(", ")} for ${account.platform === "google" ? "Google Ads (SEARCH, MULTI_CHANNEL for an App campaign, or DEMAND_GEN for a YouTube video campaign)" : "this platform"}`);
    const dailyBudgetMinor = minorField(input, "dailyBudgetMinor", { required: true })!;
    if (dailyBudgetMinor <= 0) throw new AdsError("dailyBudgetMinor must be more than zero");
    const startDate = optionalString(input, "startDate", 10);
    const endDate = optionalString(input, "endDate", 10);
    if (startDate && !isDay(startDate)) throw new AdsError("startDate must be YYYY-MM-DD");
    if (endDate && !isDay(endDate)) throw new AdsError("endDate must be YYYY-MM-DD");
    if (startDate && endDate && endDate < startDate) throw new AdsError("endDate is before startDate");
    const categories = stringList(input.specialAdCategories, 8, 40).map((c) => c.toUpperCase());
    const capMinor = minorField(input, "capMinor") ?? null;
    if (capMinor !== null && capMinor <= 0) throw new AdsError("capMinor must be more than zero");
    const creative = creativeFrom(input.creative);
    // An App campaign names its app, install goal and locations up front: Google needs them to create it.
    const app = objective === GOOGLE_APP_CHANNEL ? appSettingsFrom(input, dailyBudgetMinor) : null;
    // A YouTube video campaign names its bidding and locations up front: they go on the campaign and its YouTube-only ad group.
    const video = objective === GOOGLE_VIDEO_CHANNEL ? videoSettingsFrom(input, dailyBudgetMinor) : null;
    const days = startDate && endDate ? Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000) + 1 : null;
    return {
      kind,
      accountId: account.id,
      platform: account.platform,
      currency: account.currency,
      payload: {
        accountId: account.id,
        accountName: account.name,
        platform: account.platform,
        name,
        objective,
        dailyBudgetMinor,
        startDate: startDate ?? null,
        endDate: endDate ?? null,
        plannedDays: days,
        totalCommitmentMinor: days ? dailyBudgetMinor * days : null,
        capMinor,
        specialAdCategories: categories,
        audience: optionalString(input, "audience", 1000) ?? null,
        creative,
        app,
        video,
        notes: optionalString(input, "notes", 2000) ?? null,
        reason,
        // The plugin creates the campaign PAUSED with its budget. Ad sets, audiences and ads are built in the platform (version 0.1).
        creates: "campaign shell, paused",
      },
      title: `New campaign "${name}"`,
      summary: `Create "${name}" on ${account.name} (${account.platform}) at ${dailyBudgetMinor} minor units a day. It is created paused; switching it on is a separate approved change.`,
      addition: { dailyMinor: dailyBudgetMinor, fromDay: startDate && startDate > addDays(today, 1) ? startDate : null, toDay: endDate ?? null },
      creative,
      specialAdCategories: categories,
    };
  }

  if (kind === "change_budget") {
    const account = await accountFor(rt, scope, requiredString(input, "accountId"));
    const externalId = requiredString(input, "campaignExternalId");
    const campaign = await getCampaign(rt.ctx, rt.companyId, account.id, externalId);
    if (!campaign) throw new AdsError(`Campaign ${externalId} is not known for ${account.name}. Sync the account, then list-ad-campaigns for the ids.`);
    if (campaign.daily_budget_minor === null) throw new AdsError("This campaign has no daily budget on the campaign itself (it may be a lifetime budget, or set on its ad sets). Change it in the ad platform.");
    const next = minorField(input, "newDailyBudgetMinor", { required: true })!;
    if (next <= 0) throw new AdsError("newDailyBudgetMinor must be more than zero; to stop spend, propose a pause");
    if (next === campaign.daily_budget_minor) throw new AdsError("That is the budget the campaign already has.");
    return {
      kind,
      accountId: account.id,
      platform: account.platform,
      currency: account.currency,
      payload: {
        accountId: account.id,
        accountName: account.name,
        platform: account.platform,
        campaignExternalId: externalId,
        campaignName: campaign.name,
        campaignStatus: campaign.status,
        currentDailyBudgetMinor: campaign.daily_budget_minor,
        newDailyBudgetMinor: next,
        reason,
      },
      title: `${next > campaign.daily_budget_minor ? "Raise" : "Lower"} the budget of "${campaign.name}"`,
      summary: `Change the daily budget of "${campaign.name}" on ${account.name} from ${campaign.daily_budget_minor} to ${next} minor units.`,
      // Only an active campaign spends its budget; a paused one adds nothing until it is resumed (its own proposal).
      addition: campaign.status === "active" ? { dailyMinor: Math.max(0, next - campaign.daily_budget_minor) } : null,
      creative: null,
      specialAdCategories: [],
    };
  }

  if (kind === "pause_campaign" || kind === "resume_campaign") {
    const targets = await targetsFrom(rt, scope, input.targets);
    const first = await getAccount(rt.ctx, rt.companyId, targets[0]!.accountId);
    const resume = kind === "resume_campaign";
    const bad = targets.filter((t) => (resume ? t.status === "active" : t.status === "paused" || t.status === "archived"));
    if (bad.length === targets.length) throw new AdsError(resume ? "Every campaign named is already active." : "Every campaign named is already paused or archived.");
    const useful = targets.filter((t) => !bad.includes(t));
    if (resume && useful.some((t) => t.dailyBudgetMinor === null)) throw new AdsError("A campaign to resume has no known daily budget, so the cap cannot be checked. Sync the account first.");
    if (resume) await assertSetsMayResume(rt, useful);
    const names = useful.map((t) => `"${t.campaignName}"`).join(", ");
    return {
      kind,
      accountId: useful.length === 1 ? useful[0]!.accountId : null,
      platform: first?.platform ?? null,
      currency: scope.currency,
      payload: { targets: useful, reason, trigger: optionalString(input, "trigger", 40) ?? null },
      title: `${resume ? "Resume" : "Pause"} ${useful.length === 1 ? names : `${useful.length} campaigns`}`,
      summary: `${resume ? "Switch on" : "Pause"} ${names}.`,
      addition: resume ? { dailyMinor: useful.reduce((sum, t) => sum + (t.dailyBudgetMinor ?? 0), 0) } : null,
      creative: null,
      specialAdCategories: [],
    };
  }

  if (kind === "create_ad_set") {
    const account = await accountFor(rt, scope, requiredString(input, "accountId"));
    if (account.platform !== "meta") throw new AdsError(account.platform === "google" ? "Google has no ad sets with their own budget: use create_ad_group under a SEARCH campaign, or create_campaign with DEMAND_GEN (its YouTube ad group is made with it)." : "Ad sets are only supported on Meta (Facebook and Instagram).");
    const name = requiredString(input, "name", 120);
    if (name.length < 3) throw new AdsError("name is too short");
    const campaignExternalId = requiredString(input, "campaignExternalId");
    const campaign = await getCampaign(rt.ctx, rt.companyId, account.id, campaignExternalId);
    if (!campaign) throw new AdsError(`Campaign ${campaignExternalId} is not known for ${account.name}. Sync the account first.`);
    if (input.dailyBudgetMinor !== undefined || input.daily_budget !== undefined) throw new AdsError("Daily budgets are not allowed for ad sets; use lifetimeBudgetMinor for a total budget.");
    // Campaign budget (CBO): a campaign with its own budget spends it across its ad sets, and Meta refuses a budget on those ad sets. The
    // campaign's daily budget, monthly cap and campaign cap bound the spend; the ad set adds none. Without CBO the ad set's own lifetime
    // budget (with its dates) is the only bound, so it is required (PAR-20655).
    const campaignBudget = campaign.daily_budget_minor !== null || campaign.lifetime_budget_minor !== null;
    const askedLifetime = minorField(input, "lifetimeBudgetMinor", { required: !campaignBudget });
    if (campaignBudget && askedLifetime !== undefined) {
      throw new AdsError(`"${campaign.name}" has its own budget (campaign budget optimisation), so Meta refuses a budget on its ad sets. Leave lifetimeBudgetMinor out: the campaign's budget and cap bound the spend.`, "cbo_adset_budget");
    }
    const lifetimeBudgetMinor = campaignBudget ? null : askedLifetime!;
    if (lifetimeBudgetMinor !== null && lifetimeBudgetMinor <= 0) throw new AdsError("lifetimeBudgetMinor must be more than zero");
    const startDate = campaignBudget ? optionalString(input, "startDate", 10) ?? null : requiredString(input, "startDate", 10);
    const endDate = campaignBudget ? optionalString(input, "endDate", 10) ?? null : requiredString(input, "endDate", 10);
    if (startDate && !isDay(startDate)) throw new AdsError("startDate must be YYYY-MM-DD");
    if (endDate && !isDay(endDate)) throw new AdsError("endDate must be YYYY-MM-DD");
    if (startDate && endDate && endDate < startDate) throw new AdsError("endDate is before startDate");
    const optimizationGoal = requiredString(input, "optimizationGoal", 40);
    if (!(OPTIMIZATION_GOALS as readonly string[]).includes(optimizationGoal)) throw new AdsError(`optimizationGoal must be one of ${OPTIMIZATION_GOALS.join(", ")}`);
    const billingEvent = requiredString(input, "billingEvent", 20);
    if (!(BILLING_EVENTS as readonly string[]).includes(billingEvent)) throw new AdsError(`billingEvent must be one of ${BILLING_EVENTS.join(", ")}`);
    const promotedObject = promotedObjectFrom(input.promotedObject, optimizationGoal, billingEvent, campaign.objective);
    const targeting = objectParams(input.targeting ?? {});
    const countries = stringList(targeting.countries, 300, 2);
    if (countries.length === 0) throw new AdsError("targeting.countries is required: at least one 2-letter ISO code");
    const ageMin = minorField(targeting, "ageMin", { required: false }) ?? 18;
    const ageMax = minorField(targeting, "ageMax", { required: false }) ?? 65;
    if (ageMin < 13 || ageMin > 65) throw new AdsError("targeting.ageMin must be 13-65");
    if (ageMax < 18 || ageMax > 65) throw new AdsError("targeting.ageMax must be 18-65");
    if (ageMax < ageMin) throw new AdsError("targeting.ageMax is less than ageMin");
    const interests = Array.isArray(targeting.interests) ? targeting.interests.filter((i) => typeof i === "object" && i !== null && typeof (i as any).id === "string") : [];
    const askedPlatforms = stringList(input.publisherPlatforms, 10, 40);
    const placements = placementsFrom(input.placements, askedPlatforms);
    const publisherPlatforms = placements.length ? placementTargeting(placements).publisher_platforms : askedPlatforms;
    const onPlacements = placements.length ? ` on ${placementLabels(placements)}` : "";
    const days = startDate && endDate ? Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000) + 1 : null;
    const goal = promotedObject ? ` optimising for the ${promotedObject.customEventType} event of pixel ${promotedObject.pixelId}` : "";
    const when = startDate ? ` from ${startDate}${endDate ? ` to ${endDate}` : ""}` : "";
    return {
      kind,
      accountId: account.id,
      platform: account.platform,
      currency: account.currency,
      payload: {
        accountId: account.id,
        accountName: account.name,
        platform: account.platform,
        campaignExternalId,
        campaignName: campaign.name,
        name,
        budgetMode: campaignBudget ? "campaign" : "ad_set",
        lifetimeBudgetMinor,
        startDate,
        endDate,
        plannedDays: days,
        totalCommitmentMinor: lifetimeBudgetMinor,
        optimizationGoal,
        billingEvent,
        promotedObject,
        targeting: { countries, ageMin, ageMax, interests },
        publisherPlatforms: publisherPlatforms.length ? publisherPlatforms : null,
        // Only when named, so a proposal without them hashes as it did before.
        ...(placements.length ? { placements } : {}),
        notes: optionalString(input, "notes", 2000) ?? null,
        reason,
        status: "PAUSED",
        creates: "ad set, paused",
      },
      title: `New ad set "${name}"`,
      summary:
        lifetimeBudgetMinor === null
          ? `Create "${name}" on "${campaign.name}"${goal}${when}${onPlacements}. It spends from the campaign's own budget (no ad-set budget). It is created paused; it switches on with the campaign's approved resume.`
          : `Create "${name}" on "${campaign.name}"${goal} with a lifetime budget of ${lifetimeBudgetMinor} minor units${when}${onPlacements}. It is created paused; switching it on is a separate approved change.`,
      // Under CBO the ad set adds nothing to the month: the campaign's daily budget is what spends, counted when the campaign is resumed.
      addition: lifetimeBudgetMinor === null ? { dailyMinor: 0 } : { dailyMinor: Math.ceil(lifetimeBudgetMinor / days!), fromDay: startDate! > addDays(today, 1) ? startDate : null, toDay: endDate },
      creative: null,
      specialAdCategories: [],
    };
  }

  if (kind === "create_ad_creative") {
    const account = await accountFor(rt, scope, requiredString(input, "accountId"));
    if (account.platform !== "meta") throw new AdsError(account.platform === "google" ? "Google has no standalone creatives: the copy and media go in the ad. Use upload-ad-media, then create_ad with videoAssets, logoImageAsset and the copy." : "Ad creatives are only supported on Meta (Facebook and Instagram).");
    const name = requiredString(input, "name", 120);
    if (name.length < 3) throw new AdsError("name is too short");
    const pageId = requiredString(input, "pageId", 40);
    if (!/^\d+$/.test(pageId)) throw new AdsError("pageId must be digits only");
    const imageHash = optionalString(input, "imageHash", 100);
    const videoId = optionalString(input, "videoId", 100);
    // Meta: `video_data` needs a thumbnail, so a video creative carries an imageHash too (PAR-22505).
    if (!imageHash) throw new AdsError(videoId ? "A video creative needs a thumbnail: upload a still image with upload-ad-media and send its imageHash together with videoId." : "Supply imageHash (an image creative), or videoId with the imageHash of its thumbnail (a video creative).");
    const verticalImageHash = optionalString(input, "verticalImageHash", 100);
    if (verticalImageHash && videoId) throw new AdsError("verticalImageHash is for image creatives only: leave it out with videoId.");
    // Meta: a creative that runs on Instagram as well as Facebook names the Instagram account. Only the two-image request sends it.
    const instagramUserId = verticalImageHash ? optionalString(input, "instagramUserId", 40) : undefined;
    if (verticalImageHash && !instagramUserId) throw new AdsError("A creative with verticalImageHash runs on Instagram too, so it needs instagramUserId: the Instagram account id connected to the Page.");
    if (instagramUserId && !/^\d+$/.test(instagramUserId)) throw new AdsError("instagramUserId must be digits only");
    const link = requiredString(input, "link", 2000);
    if (!link.startsWith("https://")) throw new AdsError("link must start with https://");
    const headline = requiredString(input, "headline", 40);
    if (headline.length < 1) throw new AdsError("headline is required (1-40 characters)");
    const body = requiredString(input, "body", 2000);
    if (body.length < 1) throw new AdsError("body is required (1-2000 characters)");
    const cta = requiredString(input, "cta", 20);
    if (!(CREATIVE_CTAS as readonly string[]).includes(cta)) throw new AdsError(`cta must be one of ${CREATIVE_CTAS.join(", ")}`);
    // The display URL / caption under the headline: only from its own field, never from the body or the headline (PAR-20655).
    const caption = optionalString(input, "caption", 100) ?? null;
    return {
      kind,
      accountId: account.id,
      platform: account.platform,
      currency: account.currency,
      payload: {
        accountId: account.id,
        accountName: account.name,
        platform: account.platform,
        name,
        pageId,
        imageHash: imageHash ?? null,
        videoId: videoId ?? null,
        ...(verticalImageHash ? { verticalImageHash, instagramUserId } : {}),
        link,
        headline,
        body,
        caption,
        cta,
        notes: optionalString(input, "notes", 2000) ?? null,
        reason,
        creates: "ad creative (serves nothing until an ad uses it)",
      },
      title: `New ad creative "${name}"`,
      summary: `Create ad creative "${name}" on ${account.name} with headline "${headline}" and CTA "${cta}". It serves nothing until an ad is created to use it.`,
      addition: null,
      creative: { headline, primaryText: body, description: null, callToAction: cta, landingUrl: link },
      specialAdCategories: [],
    };
  }

  if (kind === "create_ad") {
    const account = await accountFor(rt, scope, requiredString(input, "accountId"));
    if (account.platform !== "meta" && account.platform !== "google") throw new AdsError("Ads are only supported on Meta (Facebook and Instagram) and Google.");
    const google = account.platform === "google";
    const name = requiredString(input, "name", 120);
    if (name.length < 3) throw new AdsError("name is too short");
    const adSetExternalId = requiredString(input, "adSetExternalId", 100);
    if (adSetExternalId.length === 0) throw new AdsError("adSetExternalId must be a non-empty string");
    if (google && !/^\d+$/.test(adSetExternalId)) throw new AdsError("adSetExternalId on Google is the ad group's id (digits), e.g. the YouTube ad group of a DEMAND_GEN campaign");
    // Google: no standalone creative, the copy and media are in the ad itself.
    const creativeExternalId = google ? null : requiredString(input, "creativeExternalId", 100);
    if (creativeExternalId !== null && creativeExternalId.length === 0) throw new AdsError("creativeExternalId must be a non-empty string");
    if (input.status !== undefined && input.status !== "PAUSED") throw new AdsError("Ads must be created PAUSED; once created, you can change the status in a separate proposal.");
    if (input.dailyBudgetMinor !== undefined) throw new AdsError(google ? "Budget is set on the campaign, not on individual ads." : "Budget is set on the ad set, not on individual ads.");
    const videoAd = google ? videoAdFrom(input, account.external_id.replace(/\D/g, "") || null) : null;
    return {
      kind,
      accountId: account.id,
      platform: account.platform,
      currency: account.currency,
      payload: {
        accountId: account.id,
        accountName: account.name,
        platform: account.platform,
        name,
        adSetExternalId,
        creativeExternalId,
        ...(videoAd ? { videoAd } : {}),
        status: "PAUSED",
        creates: google ? "Demand Gen video ad, paused (Google reviews it before it can serve)" : "ad, paused (Meta reviews it before it can deliver)",
        notes: optionalString(input, "notes", 2000) ?? null,
        reason,
      },
      title: `New ad "${name}"`,
      summary: videoAd
        ? `Create video ad "${name}" in ad group ${adSetExternalId} on ${account.name} with ${videoAd.videoAssets.length} YouTube video${videoAd.videoAssets.length === 1 ? "" : "s"}, landing on ${videoAd.finalUrl}. It is created paused; Google reviews it before it can serve.`
        : `Create ad "${name}" on ${account.name} with the specified ad set and creative. It is created paused; Meta reviews it before it can deliver.`,
      addition: null,
      creative: videoAd ? { headline: videoAd.headlines[0]!, primaryText: videoAd.descriptions[0]!, description: videoAd.longHeadlines[0]!, callToAction: null, landingUrl: videoAd.finalUrl } : null,
      ...(videoAd
        ? {
            extraCopy: [
              ...videoAd.headlines.slice(1).map((text, i) => ({ where: `headlines[${i + 1}]`, field: "headline" as const, text })),
              ...videoAd.longHeadlines.slice(1).map((text, i) => ({ where: `longHeadlines[${i + 1}]`, field: "description" as const, text })),
              ...videoAd.descriptions.slice(1).map((text, i) => ({ where: `descriptions[${i + 1}]`, field: "description" as const, text })),
            ],
          }
        : {}),
      specialAdCategories: [],
    };
  }

  if (kind === "create_ad_group") {
    const account = await accountFor(rt, scope, requiredString(input, "accountId"));
    if (account.platform !== "google") throw new AdsError("Ad groups can only be created on Google (version 0.2 supports Google only).");
    const externalId = requiredString(input, "campaignExternalId");
    const campaign = await getCampaign(rt.ctx, rt.companyId, account.id, externalId);
    if (!campaign) throw new AdsError(`Campaign ${externalId} is not known for ${account.name}. Sync the account first, then list-ad-campaigns for the ids.`);
    const name = String(input.name ?? "").trim();
    if (name.length < 1) throw new AdsError("name is too short");
    if (name.length > 120) throw new AdsError("name is too long (120 characters at most)");
    const cpcBidMinor = minorField(input, "cpcBidMinor", { required: true })!;
    if (cpcBidMinor <= 0) throw new AdsError("cpcBidMinor must be more than zero");
    return {
      kind,
      accountId: account.id,
      platform: account.platform,
      currency: account.currency,
      payload: {
        accountId: account.id,
        accountName: account.name,
        platform: account.platform,
        campaignExternalId: externalId,
        campaignName: campaign.name,
        name,
        cpcBidMinor,
        reason,
      },
      title: `New ad group "${name}" in "${campaign.name}"`,
      summary: `Create ad group "${name}" in "${campaign.name}" on ${account.name} with ${cpcBidMinor} minor units max CPC bid. It is created paused.`,
      addition: null,
      creative: null,
      specialAdCategories: [],
    };
  }

  if (kind === "add_keywords") {
    const account = await accountFor(rt, scope, requiredString(input, "accountId"));
    if (account.platform !== "google") throw new AdsError("Keywords can only be added on Google (version 0.2 supports Google only).");
    const adGroupExternalId = requiredString(input, "adGroupExternalId");
    const keywords = (Array.isArray(input.keywords) ? input.keywords : []) as Array<unknown>;
    if (keywords.length === 0 || keywords.length > 50) throw new AdsError("keywords must have 1 to 50 items");
    const normalized: Array<{ text: string; matchType: string; negative?: boolean }> = [];
    for (const kw of keywords) {
      const k = objectParams(kw);
      const text = String(k.text ?? "").trim();
      if (text.length < 1) throw new AdsError("keyword text must not be empty");
      if (text.length > 80) throw new AdsError("keyword text is too long (80 characters at most)");
      const matchType = requiredString(k, "matchType", 10);
      if (!["exact", "phrase", "broad"].includes(matchType)) throw new AdsError(`matchType must be exact, phrase or broad, not ${matchType}`);
      const negative = k.negative === true ? true : undefined;
      normalized.push({ text, matchType, ...( negative ? { negative } : {}) });
    }
    return {
      kind,
      accountId: account.id,
      platform: account.platform,
      currency: account.currency,
      payload: {
        accountId: account.id,
        accountName: account.name,
        platform: account.platform,
        adGroupExternalId,
        keywords: normalized,
        reason,
      },
      title: `Add ${keywords.length} keyword${keywords.length === 1 ? "" : "s"}`,
      summary: `Add ${keywords.length} keyword${keywords.length === 1 ? "" : "s"} to ad group ${adGroupExternalId} on ${account.name}.`,
      addition: null,
      creative: null,
      specialAdCategories: [],
    };
  }
  if (kind === "create_responsive_search_ad") {
    const account = await accountFor(rt, scope, requiredString(input, "accountId"));
    if (account.platform !== "google") throw new AdsError("Responsive search ads can only be created on Google (use create_ad_creative and create_ad on Meta).");
    const adGroupExternalId = requiredString(input, "adGroupExternalId", 100);
    if (input.status !== undefined && input.status !== "PAUSED") throw new AdsError("Ads must be created PAUSED; once created, you can change the status in a separate proposal.");
    const copy = validateResponsiveSearchAd(input);
    return {
      kind,
      accountId: account.id,
      platform: account.platform,
      currency: account.currency,
      payload: {
        accountId: account.id,
        accountName: account.name,
        platform: account.platform,
        adGroupExternalId,
        headlines: copy.headlines,
        descriptions: copy.descriptions,
        finalUrl: copy.finalUrl,
        path1: copy.path1 ?? null,
        path2: copy.path2 ?? null,
        status: "PAUSED",
        creates: "responsive search ad, paused (Google reviews it before it can serve)",
        notes: optionalString(input, "notes", 2000) ?? null,
        reason,
      },
      title: `New responsive search ad "${copy.headlines[0]}"`,
      summary: `Create a responsive search ad in ad group ${adGroupExternalId} on ${account.name} with ${copy.headlines.length} headlines and ${copy.descriptions.length} descriptions, landing on ${copy.finalUrl}. It is created paused; Google reviews it before it can serve.`,
      addition: null,
      creative: { headline: copy.headlines[0]!, primaryText: copy.descriptions[0]!, description: copy.descriptions[1] ?? null, callToAction: null, landingUrl: copy.finalUrl },
      extraCopy: [
        ...copy.headlines.slice(1).map((text, i) => ({ where: `headlines[${i + 1}]`, field: "headline" as const, text })),
        ...copy.descriptions.slice(2).map((text, i) => ({ where: `descriptions[${i + 2}]`, field: "description" as const, text })),
      ],
      specialAdCategories: [],
    };
  }
  // A kind with no branch here must not be read as ad copy. A whole campaign is built from its brief (campaign-set.ts).
  if (kind !== "creative_check") throw new AdsError(`There is no way to build a "${kind}" proposal here.`, "kind_unchecked");
  const platform = optionalString(input, "platform", 10) ?? "meta";
  if (platform !== "meta" && platform !== "google") throw new AdsError("platform must be meta or google");
  const creative = creativeFrom(input.creative);
  if (!creative) throw new AdsError("creative is required: at least a headline or primary text");
  const categories = stringList(input.specialAdCategories, 8, 40).map((c) => c.toUpperCase());
  const label = optionalString(input, "name", 120) ?? creative.headline ?? "ad copy";
  return {
    kind: "creative_check",
    accountId: null,
    platform,
    currency: scope.currency,
    payload: { platform, name: label, creative, specialAdCategories: categories, notes: optionalString(input, "notes", 2000) ?? null, reason },
    title: `Ad copy: ${label.slice(0, 80)}`,
    summary: `Check the copy "${label.slice(0, 80)}" for ${platform}. Clearing it changes nothing in the ad platform.`,
    addition: null,
    creative,
    specialAdCategories: categories,
  };
}

function optionalKind(value: unknown): ProposalKind {
  if (typeof value !== "string" || !(PROPOSAL_KINDS as readonly string[]).includes(value)) throw new AdsError(`kind must be one of ${PROPOSAL_KINDS.join(", ")}`);
  return value as ProposalKind;
}
