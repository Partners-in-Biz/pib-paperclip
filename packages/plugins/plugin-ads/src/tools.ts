import type { JsonSchema, PluginToolDeclaration } from "@paperclipai/plugin-sdk";
import { PLACEMENT_NAMES } from "./placements.js";

function schema(required: string[], properties: Record<string, JsonSchema>): JsonSchema {
  return { type: "object", required, properties, additionalProperties: false };
}

const str = (description: string): JsonSchema => ({ type: "string", description });
const int = (description: string): JsonSchema => ({ type: "integer", description, minimum: 0 });
const oneOf = (values: readonly string[], description: string): JsonSchema => ({ type: "string", enum: [...values], description });
const list = (description: string): JsonSchema => ({ type: "array", items: { type: "string" }, description });

const client = str('Whose ads: leave out for PiB\'s own ads, or "company:<id>" / "contact:<id>" for one CRM client (the id from the CRM). One scope per call; never mix scopes.');
const clientOrAll = str('Whose ads: leave out for PiB\'s own ads, "company:<id>" / "contact:<id>" for one CRM client, or "all" for every scope (read-only overviews; never use it to decide work for one client).');
const period = oneOf(["last_7d", "last_30d", "this_month", "last_month"], "A ready-made period. Default last_7d. Or pass since and until.");

const creative: JsonSchema = {
  type: "object",
  description: "The ad copy. At least a headline or primaryText.",
  additionalProperties: false,
  properties: {
    headline: str("Headline. Google allows 30 characters, Meta shows about 40."),
    primaryText: str("Main text. Meta shows about 125 characters before cutting it."),
    description: str("Description line (Google 90 characters)."),
    callToAction: str("Button text, e.g. Learn more."),
    landingUrl: str("The https page the ad sends people to."),
  },
};

const scopeRequired = str('Whose brief: "own" for PiB\'s own ads, or "company:<id>" / "contact:<id>" for one CRM client. Always say which.');
const briefId = str("The brief's id.");
/** An input `null` clears. */
const orNull = (s: JsonSchema): JsonSchema => ({ ...s, type: [s.type as string, "null"], ...(Array.isArray(s.enum) ? { enum: [...s.enum, null] } : {}) });
const briefFields: Record<string, JsonSchema> = {
  title: str("A short name for the brief."),
  goal: str("What the campaign must achieve, as the person said it."),
  accountId: orNull(str("The ad account's id from list-ad-accounts. It must belong to the same client as the brief.")),
  totalBudgetMinor: orNull(int("The whole campaign's budget in minor units (15000 means 150.00), from the person. The daily budget is this divided by the days, rounded down.")),
  campaignCapMinor: orNull(int("A hard cap lower than the total budget, only when the person gives one. Left out, the cap is the total budget.")),
  startDate: orNull(str("YYYY-MM-DD, from the person.")),
  endDate: orNull(str("YYYY-MM-DD, from the person.")),
  pageId: orNull(str("The Facebook page's id, from the person or the client's record. Never guess it.")),
  pixelId: orNull(str("The Meta pixel's id, from the person or the client's record. Never guess it.")),
  event: orNull(oneOf(["LEAD", "COMPLETE_REGISTRATION", "CONTACT", "SCHEDULE", "SUBMIT_APPLICATION", "PURCHASE"], "The one pixel event that counts as a result. It sets the campaign's objective.")),
  landingUrl: orNull(str("The https page the ads send people to, from the person or the client's record. Never guess it.")),
  countries: orNull(list("2-letter country codes, e.g. ZA.")),
  ageMin: orNull(int("Youngest age, 13 to 65.")),
  ageMax: orNull(int("Oldest age, 13 to 65.")),
  specialAdCategories: orNull(list("Meta special ad categories that apply. An empty list says none apply.")),
  angles: list("The angles to test, 6 at most."),
  draftAds: {
    type: "array",
    maxItems: 6,
    description: "Our own draft ads. Sending this replaces the whole list.",
    items: {
      type: "object",
      additionalProperties: false,
      required: ["angle", "headline", "body"],
      properties: { angle: str("The angle this ad tests."), headline: str("Headline."), body: str("Main text."), cta: str("Button, e.g. LEARN_MORE."), studioAssetId: str("The image's asset id in Studio."), imageHash: str("The image hash upload-ad-media returned.") },
    },
  },
};
const sourceList = (description: string): JsonSchema => ({
  type: "array",
  maxItems: 30,
  description: `${description} A checked source needs an https link and seenOn. A not_checked source needs a reason and carries no claim or note. Meta Ad Library, Hellopeter and Google Maps links are added by a person on the Ads page; Reddit links are refused. Never paste ad text, usernames or screenshots.`,
  items: {
    type: "object",
    additionalProperties: false,
    required: ["type", "state"],
    properties: {
      type: oneOf(["buyer_question", "competitor_ad", "own_material"], "What kind of source it is."),
      state: oneOf(["checked", "not_checked"], "checked only when you opened it yourself."),
      claim: str("What the source shows (not for competitor_ad)."),
      note: str("Your note in your own words, 500 characters at most."),
      link: str("The full https address."),
      seenOn: str("YYYY-MM-DD you opened it."),
      reason: str("not_checked only: why it could not be checked."),
    },
  },
});

const proposalFields: Record<string, JsonSchema> = {
  accountId: str("The ad account's id from list-ad-accounts (the plugin's id, not the platform's). Needed for create_campaign, change_budget, create_ad_set, create_ad_creative, create_ad, create_ad_group, add_keywords and create_responsive_search_ad."),
  name: str("create_campaign: the new campaign's name. create_ad_set: the new ad set's name. create_ad_creative: the creative's name. create_ad: the ad's name. create_ad_group: the new ad group's name. creative_check: a label for the copy."),
  objective: str("create_campaign: Meta OUTCOME_LEADS, OUTCOME_TRAFFIC, OUTCOME_SALES, OUTCOME_AWARENESS, OUTCOME_ENGAGEMENT or OUTCOME_APP_PROMOTION; Google SEARCH, MULTI_CHANNEL for an App campaign (app installs; needs appStore, appId and locationIds), or DEMAND_GEN (VIDEO is accepted) for a YouTube video campaign (needs locationIds). Default OUTCOME_LEADS / SEARCH."),
  appStore: oneOf(["GOOGLE_APP_STORE", "APPLE_APP_STORE"], "create_campaign, Google MULTI_CHANNEL: the store the app is in."),
  appId: str("create_campaign, Google MULTI_CHANNEL: the Play package name (com.example.app) or the App Store's numeric id."),
  targetInstallCostMinor: int("create_campaign, Google MULTI_CHANNEL: target cost per install in minor units (at most the daily budget). Leave out for as many installs as the budget buys."),
  locationIds: list("create_campaign, Google MULTI_CHANNEL or DEMAND_GEN: Google geo target ids where the ads may show (2710 is South Africa). At least one."),
  targetCpaMinor: int("create_campaign, Google DEMAND_GEN: target cost per conversion in minor units (at most the daily budget). Leave out to bid by bidFor."),
  bidFor: oneOf(["CONVERSIONS", "CLICKS"], "create_campaign, Google DEMAND_GEN without targetCpaMinor: get the most conversions (needs conversion tracking; default) or the most clicks."),
  capMinor: int("create_campaign: hard cap for the whole campaign in minor units (at least one day of its budget). Recorded when the owner approves and the campaign is created (paused); without a cap the campaign cannot be switched on or given more budget."),
  dailyBudgetMinor: int("create_campaign: the daily budget in minor units of the account's currency (15000 means 150.00)."),
  lifetimeBudgetMinor: int("create_ad_set: the ad set's total budget in minor units, only when its campaign has no budget of its own. Leave out under a campaign with its own budget (campaign budget optimisation, every campaign this plugin makes): Meta refuses an ad-set budget there and the campaign's budget and cap bound the spend."),
  startDate: str("create_campaign: YYYY-MM-DD it should start. Leave out to start when someone switches it on. create_ad_set: YYYY-MM-DD (required with lifetimeBudgetMinor, optional under a campaign budget)."),
  endDate: str("create_campaign: YYYY-MM-DD it should end. Leave out for no end date. create_ad_set: YYYY-MM-DD (required with lifetimeBudgetMinor, optional under a campaign budget)."),
  specialAdCategories: list("Meta special ad categories that apply (CREDIT, EMPLOYMENT, HOUSING, ISSUES_ELECTIONS_POLITICS...). Empty when none apply."),
  audience: str("create_campaign: who it is for, in words. Audiences and ad sets are built in the platform in version 0.1; this is for the approver and the person building it."),
  campaignExternalId: str("change_budget: the campaign's platform id from list-ad-campaigns. create_ad_set: the campaign's platform id."),
  newDailyBudgetMinor: int("change_budget: the new daily budget in minor units."),
  optimizationGoal: str("create_ad_set: LINK_CLICKS, LANDING_PAGE_VIEWS, IMPRESSIONS, REACH, OFFSITE_CONVERSIONS, or APP_INSTALLS."),
  billingEvent: str("create_ad_set: IMPRESSIONS or LINK_CLICKS (IMPRESSIONS with OFFSITE_CONVERSIONS)."),
  promotedObject: {
    type: "object",
    description: "create_ad_set: required with optimizationGoal OFFSITE_CONVERSIONS (and only then): the pixel and the website event the ad set optimises for. Lead, sales and engagement campaigns only.",
    additionalProperties: false,
    required: ["pixelId", "customEventType"],
    properties: {
      pixelId: str("The Meta pixel's id (digits)."),
      customEventType: str("The standard event, e.g. SCHEDULE, LEAD, COMPLETE_REGISTRATION, CONTACT, SUBMIT_APPLICATION, PURCHASE."),
    },
  },
  targeting: {
    type: "object",
    description: "create_ad_set: geo_locations, age range, interests.",
    additionalProperties: false,
    properties: {
      countries: list("create_ad_set: required array of 2-letter ISO country codes."),
      ageMin: int("create_ad_set: minimum age (13-65, default 18)."),
      ageMax: int("create_ad_set: maximum age (18-65, default 65, must be >= ageMin)."),
      interests: {
        type: "array",
        description: "Optional: interests as { id, name }.",
        items: { type: "object", additionalProperties: false, required: ["id"], properties: { id: str("Interest id."), name: str("Interest name.") } },
      },
    },
  },
  publisherPlatforms: list("create_ad_set: optional array of facebook, instagram, audience_network, messenger (automatic if not specified). With placements, leave it out."),
  placements: list(`create_ad_set: optional, deliver only on these placements: ${PLACEMENT_NAMES.join(", ")}. facebook_stories needs facebook_feed or instagram_stories with it.`),
  pageId: str("create_ad_creative: the Page's id (digits only)."),
  imageHash: str("create_ad_creative: the image hash from upload-ad-media. Required: the image of an image creative, or the thumbnail of a video creative (with videoId)."),
  verticalImageHash: str("create_ad_creative: optional second image (9:16) for Stories and Reels on Facebook and Instagram; imageHash (1:1) then serves Feed and everything else. Needs instagramUserId. Not with videoId."),
  instagramUserId: str("create_ad_creative: the Instagram account id (digits) connected to the Page. Required with verticalImageHash, not used otherwise."),
  videoId: str("create_ad_creative: video creatives only, the video id from upload-ad-media. Send the thumbnail's imageHash with it."),
  link: str("create_ad_creative: the https URL this creative links to."),
  headline: str("create_ad_creative: 1-40 characters; the bold line under the image or video."),
  body: str("create_ad_creative: 1-2000 characters; the primary text above the image or video."),
  caption: str("create_ad_creative: optional display URL / caption shown under the headline (100 characters at most). Leave out to show the link's domain."),
  cta: oneOf(["LEARN_MORE", "SHOP_NOW", "SIGN_UP", "DOWNLOAD", "BOOK_TRAVEL", "CONTACT_US", "GET_OFFER", "SUBSCRIBE", "APPLY_NOW", "ORDER_NOW", "GET_QUOTE", "WATCH_MORE"], "create_ad_creative: call-to-action button text."),
  adSetExternalId: str("create_ad: the ad set's platform id (from an executed create_ad_set proposal). Google: the ad group's id, e.g. the YouTube ad group of a DEMAND_GEN campaign."),
  creativeExternalId: str("create_ad, Meta only: the creative's id (from an executed create_ad_creative proposal). Google has no standalone creative."),
  videoAssets: list("create_ad, Google: 1-5 YouTube video asset names from upload-ad-media."),
  logoImageAsset: str("create_ad, Google: the square logo image asset name from upload-ad-media (1:1, at least 144x144)."),
  businessName: str("create_ad, Google: the advertiser's name, 25 characters at most."),
  longHeadlines: { type: "array", description: "create_ad, Google: 1 to 5 long headlines, 90 characters at most, no repeats.", items: str("One long headline.") },
  creative,
  notes: str("Anything the approver should know."),
  headlines: { type: "array", description: "create_responsive_search_ad: 3 to 15 headlines, each 30 characters at most, no repeats. create_ad, Google: 1 to 5 headlines, 40 characters at most.", items: str("One headline (30 characters at most).") },
  descriptions: { type: "array", description: "create_responsive_search_ad: 2 to 4 descriptions, each 90 characters at most, no repeats. create_ad, Google: 1 to 5 descriptions, 90 characters at most.", items: str("One description (90 characters at most).") },
  finalUrl: str("create_responsive_search_ad and create_ad on Google: the https landing page, with utm_source, utm_medium and utm_campaign."),
  path1: str("create_responsive_search_ad: first display-URL path (15 characters at most; letters, numbers, - and _)."),
  path2: str("create_responsive_search_ad: second display-URL path (needs path1)."),
  cpcBidMinor: int("create_ad_group: the max CPC bid in minor units of the account's currency."),
  adGroupExternalId: str("add_keywords: the ad group's id from the ad platform."),
  keywords: {
    type: "array",
    description: "add_keywords: keywords to add (1..50). Each { text, matchType, negative? }.",
    items: {
      type: "object",
      additionalProperties: false,
      required: ["text", "matchType"],
      properties: {
        text: str("Keyword text (1..80 chars)."),
        matchType: oneOf(["exact", "phrase", "broad"], "exact, phrase or broad match."),
        negative: { type: "boolean", description: "true for negative keywords." },
      },
    },
  },
  targets: {
    type: "array",
    description: "pause_campaign / resume_campaign: the campaigns, each { accountId, campaignExternalId } from list-ad-campaigns (up to 25).",
    items: { type: "object", additionalProperties: false, required: ["accountId", "campaignExternalId"], properties: { accountId: str("The plugin's account id."), campaignExternalId: str("The campaign's platform id.") } },
  },
  platform: oneOf(["meta", "google"], "creative_check: which platform's rules to check the copy against."),
  reason: str("Why, in a sentence or two, with the numbers that justify it. The Reviewer and the approver read this."),
};

export const ADS_TOOLS: PluginToolDeclaration[] = [
  {
    name: "list-ad-accounts",
    displayName: "List ad accounts",
    description: "Registered ad accounts with their scope, platform, currency, connection status and last sync, plus each scope's monthly cap, spend so far, and whether changes are switched on. Start here.",
    parametersSchema: schema([], { client: clientOrAll }),
  },
  {
    name: "list-ad-connections",
    displayName: "List ad connections",
    description: "The platform sign-ins (Meta, Google) and their status. With connectionId it also lists the ad accounts that sign-in can see and which are already registered, so you can pick one for register-ad-account. A person signs in; you never see a token.",
    parametersSchema: schema([], { connectionId: str("Optional. List the ad accounts this connection can see.") }),
  },
  {
    name: "register-ad-account",
    displayName: "Register an ad account",
    description: "Put an ad account (one the connection can see) under PiB's own ads or one client. It is read-only and starts syncing; it does not change anything in the platform. An account belongs to one scope; a scope has one currency.",
    parametersSchema: schema(["connectionId", "externalId"], {
      connectionId: str("From list-ad-connections."),
      externalId: str("The platform's own account id (Meta: the number after act_; Google: the customer id without dashes), from list-ad-connections with connectionId."),
      client,
      conversionActions: list("Meta only: which result types count as a conversion, in order of preference (e.g. lead, purchase). Leave out for the default order."),
    }),
  },
  {
    name: "sync-ad-account",
    displayName: "Sync ad numbers now",
    description: "Read the latest campaigns and daily numbers from the platform now (read-only), then re-check the alerts. The plugin also does this every 3 hours. Use it when you need fresh numbers or after a change ran.",
    parametersSchema: schema([], { accountId: str("One account; leave out for every active account."), days: { type: "integer", minimum: 1, maximum: 90, description: "How many days back to re-read (default 3; 30 on an account's first sync)." } }),
  },
  {
    name: "get-ads-summary",
    displayName: "Cross-platform ads summary",
    description: "Spend, impressions, clicks, conversions, CPC, CPA and ROAS across Meta and Google, grouped by platform, campaign, day, account or scope, with totals per currency. Amounts are minor units plus formatted text. Never add different currencies yourself. For one client or own scope it also returns that scope's shared `monthlyFocus` (and `monthlyFocusPrompt`) from Social: plan ads around it; if its state is none or expired, ask the owner or flag it, do not invent a focus.",
    parametersSchema: schema([], {
      client: clientOrAll,
      period,
      since: str("YYYY-MM-DD start (with until)."),
      until: str("YYYY-MM-DD end; default today."),
      groupBy: oneOf(["platform", "campaign", "day", "account", "scope"], "How to group. Default platform."),
      platform: oneOf(["meta", "google"], "Only this platform."),
    }),
  },
  {
    name: "list-ad-campaigns",
    displayName: "List campaigns",
    description: "Campaigns with status, daily budget and the last 7 days of spend, clicks, conversions, CPC, CPA and ROAS. The ids here are what propose-ad-change needs.",
    parametersSchema: schema([], { client: clientOrAll, accountId: str("Only this account (the plugin's id)."), status: oneOf(["active", "paused", "archived", "other"], "Only campaigns in this state.") }),
  },
  {
    name: "diagnose-google-campaign",
    displayName: "Diagnose a Google campaign",
    description: "Read-only: why an ENABLED Google campaign shows nothing. Returns the campaign's status, serving status, primary status and reasons, channel type, bidding strategy and start/end date time; asset groups for Performance Max (status, primary status and reasons, ad strength; PMax has no ad groups, ads or keywords, so those come back empty); ad groups (status, primary status, CPC bid); ads (status, policy approval and review, policy topics); keywords (match type, status, serving status such as low search volume, approval); billing setup and customer status; and how many location and schedule targets exist. A section that fails comes back as an error and the rest still answers. Changes nothing.",
    parametersSchema: schema(["accountId", "campaignId"], { accountId: str("The ad account's id from list-ad-accounts (the plugin's id, a Google account)."), campaignId: str("The Google campaign id (digits), from list-ad-campaigns.") }),
  },
  {
    name: "list-campaigns-without-cap",
    displayName: "Campaigns without a cap",
    description: "Read-only. Campaigns we know of that have no hard cap row yet, and the caps that exist. Only a signed-in board user sets a cap, through the ads.set-campaign-cap page action (no button on the Ads page yet); an agent cannot. A cap is only a record for now: nothing refuses a change because of it yet.",
    parametersSchema: schema([], {}),
  },
  {
    name: "get-spend-ledger",
    displayName: "Spend ledger",
    description: "The append-only ledger of spend: one entry per change to a campaign's spend for a day, newest first. Use it to explain why a month's total moved (the platforms restate recent days).",
    parametersSchema: schema([], { client: clientOrAll, accountId: str("Only this account."), month: str("YYYY-MM."), limit: { type: "integer", minimum: 1, maximum: 500, description: "How many entries (default 100)." } }),
  },
  {
    name: "get-budget-status",
    displayName: "Budget status",
    description: "Per scope: the month's cap, spend so far, percentage used against how much of the month has passed, run-rate and committed projections, headroom, the alert point (90% by default), whether changes are switched on, who must sign, and any open pause request.",
    parametersSchema: schema([], { client: clientOrAll }),
  },
  {
    name: "list-ad-alerts",
    displayName: "List ad alerts",
    description: "Anomalies the plugin raised: spend spike, no delivery, cost per result over target, budget nearly used, numbers not updating. Default: open ones.",
    parametersSchema: schema([], { client: clientOrAll, status: oneOf(["open", "acknowledged", "resolved"], "Default open.") }),
  },
  {
    name: "acknowledge-ad-alert",
    displayName: "Acknowledge an alert",
    description: "Say you looked at an alert and what you concluded (fine, expected, or a proposal is on its way). Required before you close an alert issue.",
    parametersSchema: schema(["alertId", "note"], { alertId: str("From list-ad-alerts."), note: str("One line: what you found and what happens next.") }),
  },
  {
    name: "set-ad-scope-rules",
    displayName: "Set a scope's targets and brand rules",
    description: "Set the cost per result to aim for (alerts compare against it), add banned words (copy using them cannot go to review) and a brand note. You can add banned words, never remove them. You cannot touch caps or switches: those are people's.",
    parametersSchema: schema([], {
      client,
      targetCpaMinor: int("The cost per conversion to aim for, in minor units. 0 clears it."),
      bannedWords: list("The client's banned words and phrases from their brand profile (get-client-profile in the CRM). The full list: it replaces the stored one, and words may only be added by you."),
      brandNote: str("A short note about the client's voice for the Reviewer."),
    }),
  },
  {
    name: "check-ad-creative",
    displayName: "Check ad copy",
    description: "A first machine check of ad copy: the client's banned words, text longer than the platform accepts, claims platform policy rejects, a missing or insecure landing page, special ad categories. Also scores the copy on the shared creative rubric (out of 100; 80 passes). A score under 80 is advisory: the gaps are in rubric.notes; only blockers fail the check. It does not clear the copy: propose it as a creative_check or inside a campaign proposal, and the Reviewer reads it against the brand profile.",
    parametersSchema: schema(["platform"], {
      client,
      platform: oneOf(["meta", "google"], "Which platform's rules."),
      headline: str("Headline."),
      primaryText: str("Main text."),
      description: str("Description."),
      callToAction: str("Button text."),
      landingUrl: str("Landing page."),
      specialAdCategories: list("Meta special ad categories declared."),
      bannedWords: list("Extra banned words to test (the scope's stored ones are always used)."),
    }),
  },
  {
    name: "upload-ad-media",
    displayName: "Upload an ad image or video",
    description: "Upload an image or video for use in ads (Meta and Google). Returns the image hash or video id to use in ad creation. Image files up to 10 MB; videos must be https. Google: the image must be JPEG, PNG or GIF, the video a YouTube link (unlisted is fine); the ids returned are asset names (customers/<id>/assets/<id>) for create_ad's logoImageAsset and videoAssets.",
    parametersSchema: schema(["accountId", "mediaType"], {
      accountId: str("The ad account's id from list-ad-accounts."),
      mediaType: oneOf(["image", "video"], "image or video."),
      filename: str("Image only: the filename (for reference)."),
      imageBase64: str("Image only: the file encoded as base64."),
      videoUrl: str("Video only: the https URL of the video file (Google: a youtube.com or youtu.be link)."),
    }),
  },
  {
    name: "propose-ad-change",
    displayName: "Propose an ad change",
    description:
      "Ask for a campaign or budget change as a proposal with the numbers. kinds: create_campaign (made PAUSED), change_budget (daily budget of one campaign), pause_campaign, resume_campaign, create_ad_set (Meta only, made PAUSED), create_ad_creative (Meta only), create_ad (made PAUSED; on Google a Demand Gen video ad in an ad group, with videoAssets, logoImageAsset, businessName, headlines, longHeadlines, descriptions and finalUrl), create_ad_group (Google only, made PAUSED), add_keywords (Google only), create_responsive_search_ad (Google only, made PAUSED; the Google copy limits are checked when you propose), creative_check (clear ad copy; changes nothing), create_campaign_set (Meta only: one campaign, one ad set and 1 to 6 image ads, all PAUSED, from one complete brief: send briefId and a reason, nothing else is needed; a run that fails, is cut off or does not match on the read-back is never retried, and its campaign cannot be resumed until the owner or an admin clears it). It opens an issue that goes to the Reviewer, then a person (and the client's own yes when the scope needs it). Nothing runs until every sign-off is recorded and, even then, only when changes are switched on for the scope. Money is minor units.",
    parametersSchema: schema(["kind"], { kind: oneOf(["create_campaign", "change_budget", "pause_campaign", "resume_campaign", "create_ad_set", "create_ad_creative", "create_ad", "create_ad_group", "add_keywords", "create_responsive_search_ad", "creative_check", "create_campaign_set"], "What to change."), client, briefId: str("create_campaign_set: the brief to build from. It must be this client's, a draft with nothing missing."), ...proposalFields }),
  },
  {
    name: "revise-ad-proposal",
    displayName: "Revise a proposal",
    description: "Change a proposal after the Reviewer asked for changes, or to fix a blocker. Send only what changes. For create_campaign_set send the brief's own fields (totalBudgetMinor, startDate, countries, draftAds...): the brief is changed with it. If the numbers change, every earlier yes stops counting and the Reviewer looks again.",
    parametersSchema: schema(["proposalId"], { proposalId: str("From propose-ad-change or list-ad-proposals."), ...briefFields, ...proposalFields }),
  },
  {
    name: "list-ad-proposals",
    displayName: "List proposals",
    description: "Proposals with status and what each waits for. Default: the open ones (needs changes, waiting for approval, approved).",
    parametersSchema: schema([], { client: clientOrAll, status: str("open (default), or one of needs_changes, in_review, approved, executing, executed, cleared, failed, rejected, cancelled, expired.") }),
  },
  {
    name: "list-variants",
    displayName: "List ad variants",
    description: "Ad variants with winner and fatigue flags. Winner is the lowest-CPA ad in the campaign over the analysis window, among ads meeting minimum impressions and conversions; a campaign with only one such ad has no winner. Fatigue is when CTR drops consistently over consecutive days, the total drop exceeds the threshold, and frequency exceeds the threshold on the last day.",
    parametersSchema: schema([], { client, accountId: str("Optional: the ad account's id from list-ad-accounts to list variants for one account."), campaignExternalId: str("Optional: the campaign's platform id from list-ad-campaigns to list variants for one campaign.") }),
  },
  {
    name: "create-ad-brief",
    displayName: "Create an ad brief",
    description: "Start a brief for one client's campaign (or our own). It gets the winners and preferences saved for that same client. It cannot move to another client later. Inputs may be left out and filled in with update-ad-brief; `missing` in the answer lists what a proposal still needs. Nothing is made in Meta.",
    parametersSchema: schema(["client", "title", "goal"], { client: scopeRequired, ...briefFields, sources: sourceList("Where the brief's facts come from.") }),
  },
  {
    name: "update-ad-brief",
    displayName: "Update an ad brief",
    description: "Change a draft brief: send only what changes (null clears an input). Its client cannot change. Refused once the brief has gone to a proposal.",
    parametersSchema: schema(["briefId"], { briefId, ...briefFields, addSources: sourceList("Sources to add."), removeSourceIds: list("Ids of sources to take out (not one a person added). To correct a source, remove it and add it again."), status: oneOf(["draft", "archived"], "archived puts the brief away for good.") }),
  },
  {
    name: "get-ad-brief",
    displayName: "Get an ad brief",
    description: "One brief in full: inputs, daily budget, campaign cap, objective, angles, draft ads, sources, the client's learnings it was made with, and what is still missing.",
    parametersSchema: schema(["briefId"], { briefId }),
  },
  {
    name: "list-ad-briefs",
    displayName: "List ad briefs",
    description: "The briefs of one client (or our own), newest first.",
    parametersSchema: schema([], { client, status: oneOf(["draft", "proposed", "built", "archived"], "Only briefs in this state.") }),
  },
  {
    name: "save-ad-preference",
    displayName: "Save an ad preference",
    description: "Save one thing this client wants or does not want in their ads. Their next briefs get it; no other client's ever do. Only a person can remove it.",
    parametersSchema: schema(["client", "text"], { client: scopeRequired, text: str("The preference in one or two sentences (500 characters at most)."), evidence: str("Where it came from, e.g. the task or the meeting date. No names or contact details.") }),
  },
  {
    name: "get-ad-proposal",
    displayName: "Get a proposal",
    description: "One proposal in full: the numbers, cap and pacing, checks, who has signed and who is missing, the Reviewer's notes, the ready-made message for the client, the approvalId (once approved) and the next step.",
    parametersSchema: schema(["proposalId"], { proposalId: str("The proposal's id.") }),
  },
  {
    name: "record-ad-review",
    displayName: "Record the Reviewer's verdict",
    description: "The Reviewer only: record pass or changes on a proposal after checking the numbers, the cap lines and the copy against the client's brand profile. A pass hands the issue to the approver; changes hand it back to the ads agent. Refused for any other agent, including the one that asked for the change. You never approve.",
    parametersSchema: schema(["proposalId", "verdict"], { proposalId: str("The proposal's id (it is on the issue)."), verdict: oneOf(["pass", "changes"], "pass, or changes with notes."), notes: str("One line per problem when verdict is changes; optional on a pass.") }),
  },
  {
    name: "record-client-request",
    displayName: "Record that the client was asked",
    description: "After you create the CRM request that asks the client for their yes (partnersinbiz.crm:create-client-action), tell the plugin which request it was. The client's yes itself is recorded by a person, from what the client wrote.",
    parametersSchema: schema(["proposalId", "clientActionId"], { proposalId: str("The proposal's id."), clientActionId: str("The CRM client request's id.") }),
  },
  {
    name: "cancel-ad-proposal",
    displayName: "Cancel a proposal",
    description: "Withdraw a proposal that is no longer wanted. Its issues are closed. Nothing was changed in any platform.",
    parametersSchema: schema(["proposalId"], { proposalId: str("The proposal's id."), reason: str("Why.") }),
  },
  {
    name: "execute-ad-change",
    displayName: "Run an approved ad change",
    description:
      "Run an approved change. Needs the proposalId and the approvalId of the owner's yes (get-ad-proposal shows it once approved). The plugin re-checks everything and refuses with the reason: every sign-off in, changes switched on for the company AND the scope, the connection allowed to change ads, a monthly cap and the change inside it, the numbers unchanged. An approval runs one change once and expires after 72 hours. A created campaign is paused.",
    parametersSchema: schema(["proposalId", "approvalId"], { proposalId: str("The approved proposal's id."), approvalId: str("The owner's approval id, from get-ad-proposal.") }),
  },
];
