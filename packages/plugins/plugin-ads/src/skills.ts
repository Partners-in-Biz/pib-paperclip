/**
 * Managed skills (used by the manifest and by the worker's versioned sync).
 * Canonical key on the host: plugin/partnersinbiz-ads/ads. Reference text lives in the skill's `references/` files so the skill stays small.
 */
import type { PluginManagedSkillDeclaration } from "@paperclipai/plugin-sdk";
import { ASK_OWNER_TOOL, withFrontmatter } from "@partnersinbiz/pib-plugin-kit";
import { ADS_SKILL_KEY, ADS_SKILL_SLUG } from "./hire.js";

const DESCRIPTION =
  "Operate the Paid ads plugin: read Meta and Google ads performance in one picture, work within each scope's monthly budget cap, handle anomaly alerts, and propose, check and run approved campaign and budget changes. You never spend money by yourself: every change is a proposal with the numbers that a Reviewer checks and a person approves. Use for any paid-ads reporting, budget, alert or change task.";

export const ADS_BODY = `# Paid ads

You run paid advertising for your company (its own ads) and its clients with the \`partnersinbiz.ads\` tools. The plugin reads Meta and Google Ads for you; you never see a token. **You never spend money by yourself.** Every campaign or budget change is a proposal with the numbers; a Reviewer checks it, a person approves it (a client's own yes too, where the scope asks for it), and only then can it run.

## Scope

Every account, number, cap and proposal belongs to one scope: your company's own ads (leave \`client\` out) or one CRM client (\`client: "company:<id>"\` or \`"contact:<id>"\`, from the issue or the CRM). Never mix scopes. Money is **minor units** (15000 = 150.00) in the scope's currency; each amount also comes formatted. Never add different currencies.

## Read first, then decide

1. \`get-budget-status\`: the month's cap, spend, how much of the month has passed, projections, headroom, whether changes are switched on and who must sign. No cap means no change that adds spend can run.
2. \`get-ads-summary\` (group by platform, campaign, day, account or scope; periods or dates) and \`list-ad-campaigns\` (status, daily budget, last 7 days): spend, impressions, clicks, conversions, CPC, CPA, ROAS across Meta and Google. Say what the numbers show and what you are unsure of. Platforms restate recent days, so a day can move: \`get-spend-ledger\` explains it. For one scope the summary also carries \`monthlyFocus\` and \`monthlyFocusPrompt\` (the month's theme, audience, offer, proof and target metric, shared with Social, Campaigns and SEO): plan this week's ads around it, and when its state is \`none\` or \`expired\` ask the owner or flag it; never invent a focus.
3. \`list-ad-alerts\`: spend spike, no delivery, cost per result over target, budget nearly used, numbers not updating. \`sync-ad-account\` reads fresh numbers (read-only; the plugin also syncs every 3 hours).

## Accounts

\`list-ad-accounts\` shows what is registered. A person signs in to Meta or Google (a one-time grant); you cannot. \`list-ad-connections\` lists the sign-ins, and with \`connectionId\` the ad accounts each can see. Put one under its scope with \`register-ad-account\` (read-only, one scope per account, one currency per scope). A platform that is not set up, a connection that needs signing in again, or a missing account: ask once with \`${ASK_OWNER_TOOL}\`, with the Ads page link (Ads, Accounts) and the steps; the plugin opens the sign-in issue itself when a connection breaks.

## Variants

\`list-variants\` shows ad variants with winner and fatigue flags. A winner is the lowest-CPA ad in a campaign over the analysis window (default 14 days), among ads that meet minimum impressions and conversions thresholds; a campaign with only one such ad has no winner. Fatigue is when CTR drops consistently over consecutive days, the total drop exceeds the threshold, and frequency exceeds the threshold on the last day. Use these to spot high-performing variants and ads losing effectiveness.

## Alerts (an alert issue is yours)

Look at the numbers, then: fine or expected, \`acknowledge-ad-alert\` with a one-line note; it needs a change, \`propose-ad-change\`; a platform or account problem (ads rejected, payment failed), ask the owner once. Closing the issue without acknowledging it reopens it. Set the cost per result to aim for with \`set-ad-scope-rules\` (\`targetCpaMinor\`), or the alerts have nothing to compare with.

## Media and ads

\`upload-ad-media\` (Meta and Google): upload an image or video for ads. On Google the image must be JPEG, PNG or GIF and the video a YouTube link (unlisted is fine); the ids returned are asset names. On Google there are no ad sets or standalone creatives: \`create_ad\` with \`adSetExternalId\` = the ad group id (the YouTube ad group of a DEMAND_GEN campaign) makes a paused Demand Gen video ad from \`videoAssets\` (1-5), \`logoImageAsset\` (square), \`businessName\` (25), \`headlines\` (1-5 of 40), \`longHeadlines\` (1-5 of 90), \`descriptions\` (1-5 of 90) and a \`finalUrl\` with UTM tags. On Meta: Returns the hash or id to use in ad creation. Then: \`create_ad_creative\` to create a reusable creative from the image or video, headline, body, link and CTA. An image creative takes \`imageHash\`; a video creative takes \`videoId\` and \`imageHash\`, its thumbnail (upload a still image first: Meta refuses a video creative without one). An image creative can also take \`verticalImageHash\` (9:16, for Stories and Reels on Facebook and Instagram) with a 1:1 \`imageHash\` for every other placement; it then needs \`instagramUserId\`, the Instagram account connected to the Page, and cannot have a \`videoId\`. A creative serves nothing until an ad is created to use it. \`create_ad\` builds the ad itself from an ad set and a creative, both already executed and approved (you need their external ids).

## From a goal to the next brief (Meta)

A person gives a goal, a budget and dates. Work in this order, for one scope.

1. **Brief.** \`create-ad-brief\`, then \`update-ad-brief\` until the only items \`get-ad-brief\` still lists as missing are \`a checked source\` and \`draftAds\` (steps 2 and 3 fill them; never add filler to clear them). It comes with that client's saved winners and preferences: use them. Page, pixel, event and landing page come from the person or the client's record, never a guess.
2. **Sources.** Buyer questions from the client's own material and pages you opened yourself (\`web_search\`); competitor ads as your own short note. The rules:
   - Every claim has a link and the day you saw it. Never write one you did not open.
   - **No Reddit**, whoever asks.
   - **Only a signed-in person adds Meta Ad Library, Hellopeter or Google Maps links**, on the Ads page. Do not browse the Ad Library; ask the person to look.
   - **"Not checked" is a valid result**: state \`not_checked\` with the reason and no claim. A proposal still needs at least one checked source.
   - **Never copy a competitor's ad** (words, image or layout). Learn the angle and write your own. No names or contact details.
3. **Ads.** Put 1 to 6 draft image ads on the brief, each with its angle, copy, button, Studio asset id and image hash (\`upload-ad-media\`, into that client's own ad account). Check the copy and get the images through visual review first.
4. **Proposal.** When \`get-ad-brief\` shows nothing missing, \`propose-ad-change\` kind \`create_campaign_set\` with the \`briefId\`: one approval builds the whole campaign, **all paused**. **Switching it on is a separate approval** (\`resume_campaign\`).
5. **Verdict.** After seven days of spend the plugin files "7-day verdict: ..." with keep, pause, remake or too little data per ad. It is advice: nothing was changed. Follow it or say why not. **A person pauses single ads in Ads Manager**; ask them and name the ad.
6. **Next brief.** A winner is saved as a learning by itself; do not save it again. Save what the client wants or does not want with \`save-ad-preference\`. The next brief for the same client gets both, never another client's.

## Changing ads: proposals only

\`diagnose-google-campaign\` (accountId, campaignId) is read-only: when an ENABLED Google campaign has no impressions it returns the campaign (with channel type), asset group (Performance Max), ad group, ad policy, keyword serving, billing and targeting state in one call; a section that fails comes back as an error. \`list-campaigns-without-cap\` shows the campaigns that have no hard cap row and the caps that exist. Only a person sets a cap; a \`create_campaign\` proposal may carry \`capMinor\`, recorded when the owner approves and it runs. Nothing enforces a cap yet.

\`propose-ad-change\` kinds: \`create_campaign\` (made **paused**; builds the campaign and its budget), \`change_budget\` (one campaign's daily budget), \`pause_campaign\`, \`resume_campaign\` (on Meta also switches the campaign's paused ad sets and ads on, then the campaign), \`create_ad_set\` (Meta only, made **paused**; no \`lifetimeBudgetMinor\` under a campaign with its own budget, which is every campaign the plugin makes; \`optimizationGoal\` OFFSITE_CONVERSIONS needs \`promotedObject\` { pixelId, customEventType } such as SCHEDULE; optional \`placements\` (facebook_feed, facebook_reels, facebook_stories, instagram_feed, instagram_reels, instagram_stories) limits delivery to those, then leave \`publisherPlatforms\` out), \`create_ad_creative\` (Meta only; reusable), \`create_ad\` (made **paused**; Google: a Demand Gen video ad), \`create_ad_group\` (Google only, made paused), \`add_keywords\` (Google only), \`create_responsive_search_ad\` (Google only, made **paused**; 3-15 headlines of 30 characters, 2-4 descriptions of 90, an https final URL with utm_source, utm_medium and utm_campaign, optional path1/path2 of 15), \`creative_check\` (clears ad copy, changes nothing), \`create_campaign_set\` (Meta only: a whole campaign from one brief, see below). Give the numbers and a real reason. The plugin works out what it adds to the month against the cap and says so on the issue.

1. **Copy first.** For a client, read \`partnersinbiz.crm:get-client-profile\` (voice, banned words) and put the banned words in the scope with \`set-ad-scope-rules\`. \`check-ad-creative\` catches banned words, lengths, claims platform policy rejects, https landing pages, special ad categories. It also scores the copy on the shared creative rubric (out of 100; 80 passes). A score under 80 is advisory: the gaps are in rubric.notes; only blockers (banned words, platform rejects, length, security) fail the check and stop the proposal from going to review. The check never replaces the Reviewer.
2. **Review.** The proposal opens an issue: the Reviewer first (\`record-ad-review\`: pass, or changes with one line per problem; only the Reviewer's own call counts, so you cannot record or overwrite a verdict on your own proposal), then a person. On changes you get it back: \`get-ad-proposal\` (reviewNotes), then \`revise-ad-proposal\` with what the Reviewer asked to change; a revision that changes nothing leaves the request standing. Changed numbers cancel every earlier yes.
3. **Sign-offs.** The owner marks the issue done (or approves on the Ads page). A client scope also needs the client's own yes: you get an issue to ask them through the CRM (\`partnersinbiz.crm:create-client-action\`, kind \`approval\`, the ready message from \`get-ad-proposal\`), then \`record-client-request\`. A person records the client's answer; you cannot, and you never approve anything.
4. **Run.** The ads agent does not run changes. After the yes the **Operator** gets a run task, or a person presses Run it now on the Ads page. Whoever has the task reads \`get-ad-proposal\` first. \`executed\`: do not call \`execute-ad-change\`; check with \`list-ad-campaigns\` and report. \`failed\`: report the error, do not retry. Still \`approved\`: \`execute-ad-change\` once with the proposalId and the approvalId it shows, then check. Denied the tool: comment once, do not ask for a grant. The plugin refuses, with the reason, unless: every sign-off is in, changes are switched on for the company and the scope (both off by default), the connection may change ads, there is a monthly cap and the change is inside it (or the approver accepted going over), and nothing changed since. An approval runs one change once and lapses after 72 hours. If it refuses, comment why and stop; do not try another route. If changes are off, a person makes the change in the platform and marks it done on the Ads page.
5. After it ran, \`sync-ad-account\`, check \`list-ad-campaigns\` and comment what changed. \`list-ad-proposals\` shows what is open; \`cancel-ad-proposal\` withdraws one nobody wants any more.

## Budget caps and pausing

A person sets each scope's monthly cap and the alert point (90%). The plugin never pauses a live campaign by itself: at the alert point it opens a **pause request** (a proposal for every active campaign of the scope) that goes through the same review and approval. The owner can approve the pause or raise the cap. A request nobody answers expires after 7 days and is asked again (3 times a month at most); a person's no is final for that alert point, except that reaching 100% after a no at 90% is asked once more. Do not pause, re-budget or switch campaigns on in the platform yourself, and never touch caps or switches: they are people's.

## Never

- Spend, create, pause, resume or re-budget anything outside an approved proposal. Never ask for or paste a token, key, password or card number.
- Invent a number, a client, an account or an approval id. Use only what the tools return.
- Promise results in copy that the client's data does not back up.
- Mix one client's account, copy or numbers into another's work.

Details and every refusal reason: \`references/governance.md\`. What the platforms report, how conversions are counted, what version 0.1 cannot do: \`references/platforms.md\`.
`;

export const GOVERNANCE_REFERENCE = `# Ads governance, in full

## The path of a change

\`propose-ad-change\` -> status **needs_changes** (blockers in precheck, or the Reviewer asked for changes) or **in_review** -> **approved** (every sign-off recorded for the current numbers, the Reviewer's check standing) -> **executing** -> **executed** or **failed**. \`creative_check\` ends at **cleared**. **rejected** (a person refused), **cancelled** and **expired** (nobody decided in 7 days) end a proposal; nothing was changed in any platform.

## Who signs

- **owner**: always. A person (never an agent) marks the approval issue done, or approves on the Ads page. Closing it as an agent reopens it for a person.
- **client**: where the scope asks (client scopes by default; the owner can lower it to owner only). The Account Manager asks the client through the CRM; a person records the answer with what the client wrote.
- A pause needs only the owner's yes. Anything that can add spend (a new campaign, a higher budget, resuming) is checked against the monthly cap.
- A yes is for a **content hash** of the exact numbers. Revising changes the hash and every earlier yes stops counting. An approval lapses 72 hours after it is given and runs one change once.
- The Reviewer's pass is for the numbers it saw. A person may approve before the Reviewer finishes (recorded as waived); not after the Reviewer asked for changes.

## The cap

Each scope has a monthly cap (a person sets it; a month can have its own). The page and \`get-budget-status\` show: spent, percentage used against how much of the month has passed, run-rate projection (what the last days cost, carried forward), committed projection (the daily budgets of active campaigns carried forward), headroom. A change is checked against the committed projection plus what it adds. **No cap set: nothing that adds spend runs.** Over the cap: the approver must tick "over the cap" on the Ads page (an issue close cannot carry it).

## Why \`execute-ad-change\` refuses

not_approved (status is not approved) / bad_approval (not the owner's yes for this proposal) / approval_used / approval_expired / approval_stale (numbers changed after the yes) / signoff_missing / review_missing / writes_off (company setting or scope switch off) / read_only_connection (the sign-in was not given the change permission) / connection_down (sign in again) / platform_off / no_cap / over_cap / stale (a campaign's budget differs from the proposal's, for a budget change or a resume) / duplicate (a campaign with that name exists) / busy. Each is audited. The approval is used up only when the request actually goes to the platform. A run cut off after that point (nothing recorded for 2 hours) is closed as **failed** by the hourly sweep with a note to check the platform, and is never retried.

## Alerts

spend_spike (a day above 2.5 times the usual, and above the minimum), zero_delivery (active, delivered before, nothing yesterday), cpa_over_target (7-day cost per result more than 25% over the target, or real spend and no result), budget_90 / budget_100 (pause request), on_track_to_exceed (information), sync_failed (numbers stopped updating), daily_report (information only: yesterday's spend, impressions, clicks, installs, cost per install, conversions and CPA for one scope and platform; read it, no action needed, and cost per install is n/a until the platform reports installs). One alert per key; an alert not seen for a week resolves itself.

## Briefs and learnings

A brief belongs to one client (or our own ads) from the moment \`create-ad-brief\` makes it, and gets only that client's saved winners and preferences. \`update-ad-brief\` changes a draft, \`get-ad-brief\` and \`list-ad-briefs\` read them, \`save-ad-preference\` saves what a client wants or does not want. A person removes a learning, and a person adds links to Meta's Ad Library, Hellopeter and Google Maps; Reddit links are refused.

**A whole campaign from a brief.** When \`get-ad-brief\` shows nothing missing, \`propose-ad-change\` with kind \`create_campaign_set\`, the \`briefId\` and a reason proposes one campaign, one ad set and 1 to 6 image ads, all paused, in one approval. Each draft ad needs its button, Studio asset id and an image hash from that client's own ad account (\`upload-ad-media\`). While the proposal is open the brief is locked: change it with \`revise-ad-proposal\` and the brief's own fields, which needs a new approval. Refused, cancelled or expired, the brief is a draft again. Only a person who may set a campaign cap (owner or admin) can approve it. \`execute-ad-change\` then makes everything in order, all paused, and reads it back from Meta. If a step fails, the run is cut off or something does not match, nothing is retried: tell the owner what \`execution\` says was made. \`resume_campaign\` is refused for that campaign until the owner or an admin clears the change on the Ads page.

## Records

Every switch, cap, approval, refusal and platform call is in the audit trail on the Ads page (no secret is ever in it). Spend changes are in the append-only spend ledger.
`;

export const PLATFORMS_REFERENCE = `# What the platforms report, and what version 0.1 does

## Reading (always read-only)

- **Meta**: ad accounts (\`/me/adaccounts\`), campaigns, and campaign-level and ad-level insights one row per day (campaign spend, caps and the ledger use the campaign rows only). Spend is converted from decimal major units to minor units. A result is the first of the account's conversion action types present on the row (default order: omni_purchase, purchase, lead..., with Schedule last); they are read from Meta's \`actions\`, then \`conversions\`; they overlap, so they are never summed. Conversion value is the matching action value.
- **Google Ads**: accessible customers (and the client accounts under a manager), campaigns and campaign-level metrics by day (cost in micros, conversions, conversion value). Manager accounts are addressed with \`login-customer-id\`.
- Days are in the ad account's own timezone. Every sync re-reads everything since the last good read plus the 3 days before it (platforms restate recent days), so an outage is backfilled: a 6-day gap reads 9 days. A first sync reads 30 days (or back to the start of the month). A gap over 90 days reads 90 and is audited as \`sync.gap_truncated\`. A short read you ask for (\`days\`) never counts as a good read. A day a platform stops returning is set to zero and the ledger records the change; an empty answer for the whole window changes nothing.
- A Meta campaign whose budget sits on its ad sets shows no daily budget: its spend is in the run-rate projection but not in the committed one, so the committed projection can read low for it.
- CPC = spend / clicks, CPA = spend / conversions, ROAS = conversion value / spend, CTR = clicks / impressions. A missing value means there is nothing to divide by (no clicks, no conversions).

## Changing (only through an approved proposal)

- **create_campaign**: Meta creates a campaign with an objective, a daily campaign budget and \`PAUSED\` status (special ad categories declared); Google creates a search campaign, or an App campaign (\`objective\` MULTI_CHANNEL with \`appStore\`, \`appId\`, \`locationIds\` and an optional \`targetInstallCostMinor\`), or a YouTube video campaign (\`objective\` DEMAND_GEN, VIDEO accepted: Google's API cannot create VIDEO campaigns, so it is a Demand Gen campaign with a paused YouTube-only ad group; \`locationIds\`, optional \`targetCpaMinor\` or \`bidFor\` CONVERSIONS/CLICKS), with its own budget in one request, paused. Audiences, ad sets, creatives and ads are built in the platform in version 0.1. A created campaign is never switched on by the same change.
- **change_budget**: the campaign's daily budget. Refused (with the reason) for a lifetime budget, a budget set on ad sets (Meta) and a budget shared by several campaigns (Google).
- **pause_campaign / resume_campaign**: status only (a Meta resume also switches the campaign's paused ad sets and ads on, under the same approval).
- **create_ad_group** (Google only): creates an ad group in a campaign with a max CPC bid, paused. Keywords are added separately.
- **create_responsive_search_ad** (Google only): creates a responsive search ad in an ad group, paused. The Google character limits are checked when you propose. The next account sync reads Google's policy approval back (pending, approved or disapproved with the reason) and it shows in the ads policy figure and, when disapproved, in the waiting list.
- **add_keywords** (Google only): adds keywords to an ad group, each with a match type (exact, phrase, broad) and optional negative flag.

## Setup facts (the owner does these once)

Meta: a developer app with the Marketing API product; \`ads_read\` for reading, \`ads_management\` only if changes are wanted. Your own ad account works with standard access; other businesses' accounts need advanced access (App Review), or a system-user token for an ad account the client shared with the business. Google: a Google Cloud OAuth client in a project with the Google Ads API enabled; since 2026-09-09 access levels belong to that Cloud project (Basic access is applied for in the Cloud console; developer tokens are no longer issued). The Setup checklist on the Ads page lists the exact steps and links.
`;

export const SKILLS: PluginManagedSkillDeclaration[] = [
  {
    skillKey: ADS_SKILL_KEY,
    displayName: "Paid ads",
    slug: ADS_SKILL_SLUG,
    description: "Read Meta and Google ads performance, work within budget caps, handle alerts, and propose, check and run approved campaign and budget changes. Nothing that spends money runs without a recorded human approval.",
    markdown: withFrontmatter({ name: ADS_SKILL_SLUG, description: DESCRIPTION }, ADS_BODY),
    files: [
      { path: "references/governance.md", content: GOVERNANCE_REFERENCE },
      { path: "references/platforms.md", content: PLATFORMS_REFERENCE },
    ],
  },
];
