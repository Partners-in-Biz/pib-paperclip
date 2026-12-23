/** The words around a proposal: the approval issue, the Reviewer's checklist, and the plain message a client can be asked with. */
import { PLACEMENT_NAMES, VERTICAL_PLACEMENTS, placementLabels } from "./placements.js";
import type { ProposalRow } from "./db.js";
import { formatMoney, pct } from "./money.js";
import { AdsError } from "./domain.js";
import { PROPOSAL_KIND_LABELS, type ProposalKind } from "./platforms.js";
import type { SetAd } from "./campaign-set.js";
import type { CampaignTarget, Creative } from "./proposal-input.js";

export interface ImpactSnapshot {
  month: string;
  currency: string;
  capMinor: number | null;
  spentMinor: number;
  committedDailyMinor: number;
  projectedBeforeMinor: number;
  projectedAfterMinor: number;
  addedThisMonthMinor: number;
  headroomAfterMinor: number | null;
  state: "no_cap" | "within" | "exceeds";
  /** Set when Meta's minimum daily budget could not be read (`meta-minimum.ts`). */
  minimumUnchecked?: boolean;
  /** With `minimumUnchecked`: the highest daily budget Meta refused as too small on this account, if any. */
  highestRefusedMinor?: number | null;
}

export function impactOf(p: Pick<ProposalRow, "impact">): ImpactSnapshot | null {
  const i = p.impact as Partial<ImpactSnapshot>;
  return typeof i.month === "string" && typeof i.currency === "string" ? (i as ImpactSnapshot) : null;
}

const money = (minor: unknown, currency: string) => (typeof minor === "number" ? formatMoney(minor, currency) : "n/a");

/** A kind nobody wrote words for must not reach an approver with another kind's words. */
const noText = (kind: string) => new AdsError(`There is no approval text for a "${kind}" change, so it cannot be proposed.`, "text_unchecked");

/** An issue title, or a line of its own: names from the ad platform can hold line breaks. */
export const oneLine = (v: unknown) => String(v).replace(/\s*[\r\n\v\f\u0085\u2028\u2029]+\s*/g, " / ");

/** The backticks that hold this text, one more than it has in a row itself. */
const ticks = (text: string, least: number) => "`".repeat(Math.max(least, ...(text.match(/`+/g) ?? []).map((run) => run.length + 1)));

/** Free text in an issue: a code span, so nothing in it can be a heading, a link, an image or a mention. */
export function code(v: unknown): string {
  const text = oneLine(v);
  const fence = ticks(text, 1);
  const pad = /^[`\s]|[`\s]$/.test(text) ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** Text to copy word for word, line breaks and all. */
export function codeBlock(text: string): string {
  const fence = ticks(text, 3);
  return `${fence}text\n${text}\n${fence}`;
}

const issueLink = (url: string) => (/[<>\s]/.test(url) ? code(url) : `<${url}>`);

/** The number lines an approver reads, one per fact. The Ads page shows them as plain text; an issue is markdown, so there free text is fenced in. */
export function numberLines(p: ProposalRow, currency: string, where: "page" | "issue" = "page"): string[] {
  const free = where === "issue" ? code : oneLine;
  const quoted = where === "issue" ? code : (v: unknown) => `"${oneLine(v)}"`;
  const link = where === "issue" ? issueLink : (url: string) => url;
  const x = p.payload;
  const lines: string[] = [];
  if (p.kind === "create_campaign") {
    lines.push(`Campaign: **${free(x.name)}** (${String(x.objective)}) on ${free(x.accountName)} (${String(x.platform)})`);
    lines.push(`Daily budget: **${money(x.dailyBudgetMinor, currency)}**`);
    if (x.startDate || x.endDate) lines.push(`Runs: ${String(x.startDate ?? "from approval")} to ${String(x.endDate ?? "no end date")}${typeof x.totalCommitmentMinor === "number" ? ` (${money(x.totalCommitmentMinor, currency)} in total)` : ""}`);
    else lines.push("Runs: no end date (it keeps spending its daily budget until someone stops it)");
    lines.push("It is created **paused**. Switching it on is a separate change with its own approval.");
    const audience = typeof x.audience === "string" ? x.audience : null;
    if (audience) lines.push(`Audience (to build in the platform): ${audience}`);
    if (Array.isArray(x.specialAdCategories) && x.specialAdCategories.length) lines.push(`Special ad categories: ${x.specialAdCategories.join(", ")}`);
    const app = x.app as { appStore: string; appId: string; targetInstallCostMinor: number | null; locationIds: string[] } | null | undefined;
    if (app) {
      lines.push(`App: **${app.appId}** on ${app.appStore === "APPLE_APP_STORE" ? "the Apple App Store" : "Google Play"}`);
      lines.push(app.targetInstallCostMinor ? `Bidding: target cost per install **${money(app.targetInstallCostMinor, currency)}**` : "Bidding: as many installs as the budget buys (no target cost per install)");
      lines.push(`Shows in: Google location ids ${app.locationIds.join(", ")}`);
    }
    const video = x.video as { targetCpaMinor: number | null; bidFor: string; locationIds: string[] } | null | undefined;
    if (video) {
      lines.push("Type: YouTube video campaign (Google Demand Gen, YouTube in-stream, in-feed and Shorts only); the video ads are built in the platform");
      lines.push(video.targetCpaMinor ? `Bidding: target cost per conversion **${money(video.targetCpaMinor, currency)}**` : video.bidFor === "CLICKS" ? "Bidding: as many clicks as the budget buys" : "Bidding: as many conversions as the budget buys (needs conversion tracking)");
      lines.push(`Shows in: Google location ids ${video.locationIds.join(", ")}`);
    }
  } else if (p.kind === "change_budget") {
    lines.push(`Campaign: **${free(x.campaignName)}** on ${free(x.accountName)} (${String(x.platform)}), currently ${String(x.campaignStatus)}`);
    lines.push(`Daily budget: ${money(x.currentDailyBudgetMinor, currency)} to **${money(x.newDailyBudgetMinor, currency)}**`);
  } else if (p.kind === "pause_campaign" || p.kind === "resume_campaign") {
    const targets = (Array.isArray(x.targets) ? x.targets : []) as CampaignTarget[];
    for (const t of targets.slice(0, 25)) {
      lines.push(`${p.kind === "pause_campaign" ? "Pause" : "Resume"} **${free(t.campaignName)}** on ${free(t.accountName)} (${t.platform}), daily budget ${money(t.dailyBudgetMinor, currency)}${typeof t.spendMonthMinor === "number" ? `, spent this month ${money(t.spendMonthMinor, currency)}` : ""}`);
    }
  } else if (p.kind === "create_ad_creative") {
    lines.push(`Creative: **${free(x.name)}** on ${free(x.accountName)} (${String(x.platform)})`);
    lines.push(`Page: ${String(x.pageId)}`);
    if (x.verticalImageHash) {
      const rest = PLACEMENT_NAMES.filter((n) => !VERTICAL_PLACEMENTS.includes(n));
      lines.push(`Square (1:1) image ${free(x.imageHash)}: ${placementLabels(rest)} and every other placement`);
      lines.push(`Vertical (9:16) image ${free(x.verticalImageHash)}: ${placementLabels(VERTICAL_PLACEMENTS)}`);
      lines.push(`Instagram account: ${free(x.instagramUserId)}`);
    } else {
      lines.push(`Media: ${x.videoId ? `video ${String(x.videoId)}, thumbnail image ${String(x.imageHash)}` : `image ${String(x.imageHash)}`}`);
    }
    lines.push(`Headline: "${String(x.headline)}"`);
    lines.push(`Body: "${String(x.body)}"`);
    lines.push(`CTA: ${String(x.cta)}`);
    lines.push(`Link: ${String(x.link)}`);
    if (x.caption) lines.push(`Caption: ${free(x.caption)}`);
  } else if (p.kind === "create_ad") {
    lines.push(`Ad: **${free(x.name)}** on ${free(x.accountName)} (${String(x.platform)})`);
    const v = x.videoAd as { videoAssets: string[]; logoImageAsset: string; businessName: string; headlines: string[]; longHeadlines: string[]; descriptions: string[]; finalUrl: string } | undefined;
    if (v) {
      lines.push(`Ad group: ${String(x.adSetExternalId)} (Demand Gen video ad)`);
      lines.push(`Videos: ${v.videoAssets.join(", ")}; logo: ${v.logoImageAsset}; business name: "${v.businessName}"`);
      lines.push(`Headlines: ${v.headlines.map((h) => `"${h}"`).join(", ")}`);
      lines.push(`Long headlines: ${v.longHeadlines.map((h) => `"${h}"`).join(", ")}`);
      lines.push(`Descriptions: ${v.descriptions.map((d) => `"${d}"`).join(", ")}`);
      lines.push(`Final URL: ${v.finalUrl}`);
      lines.push("It is created **paused**; Google reviews it before it can serve.");
    } else {
      lines.push(`Ad set: ${String(x.adSetExternalId)}`);
      lines.push(`Creative: ${String(x.creativeExternalId)}`);
      lines.push("It is created **paused**; Meta reviews it before it can deliver.");
    }
  } else if (p.kind === "create_ad_group") {
    lines.push(`Campaign: **${free(x.campaignName)}** on ${free(x.accountName)} (${String(x.platform)})`);
    lines.push(`Ad group: **${free(x.name)}**`);
    lines.push(`Max CPC bid: **${money(x.cpcBidMinor, currency)}**`);
    lines.push("It is created **paused**. Switching it on is a separate change.");
  } else if (p.kind === "create_responsive_search_ad") {
    const headlines = Array.isArray(x.headlines) ? x.headlines : [];
    const descriptions = Array.isArray(x.descriptions) ? x.descriptions : [];
    lines.push(`Ad group: ${String(x.adGroupExternalId)} on ${free(x.accountName)}`);
    lines.push(`Headlines (${headlines.length}): ${headlines.map((h) => `"${String(h)}"`).join(", ")}`);
    lines.push(`Descriptions (${descriptions.length}): ${descriptions.map((d) => `"${String(d)}"`).join(", ")}`);
    lines.push(`Final URL: ${String(x.finalUrl)}`);
    if (x.path1) lines.push(`Display path: /${String(x.path1)}${x.path2 ? `/${String(x.path2)}` : ""}`);
    lines.push("It is created **paused**; Google reviews it before it can serve. The approval status is read back on the next sync.");
  } else if (p.kind === "add_keywords") {
    const keywords = Array.isArray(x.keywords) ? x.keywords : [];
    lines.push(`Ad group: ${String(x.adGroupExternalId)}`);
    lines.push(`Keywords: ${keywords.length} to add`);
    if (keywords.length > 0) {
      for (const kw of keywords.slice(0, 5)) {
        const matchType = String((kw as { matchType?: string }).matchType ?? "");
        const negative = (kw as { negative?: boolean }).negative ? "(negative) " : "";
        lines.push(`- ${negative}"${String((kw as { text?: string }).text ?? "")}" (${matchType})`);
      }
      if (keywords.length > 5) lines.push(`- ...and ${keywords.length - 5} more`);
    }
  } else if (p.kind === "create_campaign_set") {
    const ads = (Array.isArray(x.ads) ? x.ads : []) as SetAd[];
    const images = new Map(((p.impact.images as Array<{ hash: string; url: string | null }> | undefined) ?? []).map((i) => [i.hash, i.url]));
    const categories = Array.isArray(x.specialAdCategories) ? x.specialAdCategories : [];
    lines.push(`Campaign: ${free(x.name)} (${String(x.objective)}) on ${free(x.accountName)} (${String(x.platform)})`);
    lines.push(`Goal: ${free(x.goal)}`);
    lines.push(`Budget: **${money(x.totalBudgetMinor, currency)}** in total, **${money(x.dailyBudgetMinor, currency)}** a day`);
    lines.push(`Hard cap on the campaign: **${money(x.capMinor, currency)}** (your yes sets it)`);
    lines.push(`Runs: ${String(x.startDate)} to ${String(x.endDate)} (${String(x.plannedDays)} days)`);
    lines.push(`Facebook page: ${String(x.pageId)}`);
    lines.push(`Pixel: ${String(x.pixelId)}, event **${String(x.event)}**`);
    lines.push(`Landing page: ${link(String(x.landingUrl))}`);
    lines.push(`Audience: ${((x.countries as string[]) ?? []).join(", ")}, ages ${String(x.ageMin)} to ${String(x.ageMax)}`);
    lines.push(`Special ad categories: ${categories.length ? categories.join(", ") : "none"}`);
    ads.forEach((ad, n) => {
      const url = images.get(ad.imageHash);
      lines.push(`Ad ${n + 1} (${free(ad.angle)}): headline ${quoted(ad.headline)}; text ${quoted(ad.body)}; button ${ad.cta}`);
      lines.push(`Ad ${n + 1} image: Studio asset ${free(ad.studioAssetId)}, Meta image ${free(ad.imageHash)}${url ? `, see it at ${link(url)}` : ""}`);
    });
    lines.push("Everything is created **paused**. Switching it on is a separate change with its own approval.");
  } else if (p.kind === "create_ad_set") {
    lines.push(`Ad set: **${free(x.name)}** in **${free(x.campaignName)}** on ${free(x.accountName)} (${String(x.platform)})`);
    lines.push(typeof x.lifetimeBudgetMinor === "number" ? `Lifetime budget: **${money(x.lifetimeBudgetMinor, currency)}**` : "Budget: none of its own, it spends from the campaign's budget");
    if (x.startDate || x.endDate) lines.push(`Runs: ${String(x.startDate ?? "from approval")} to ${String(x.endDate ?? "no end date")}`);
    const platforms = Array.isArray(x.publisherPlatforms) ? (x.publisherPlatforms as string[]) : [];
    if (Array.isArray(x.placements)) lines.push(`Placements: **${placementLabels(x.placements as string[])}** only`);
    else if (platforms.length) lines.push(`Placements: every placement on ${free(platforms.join(", "))}`);
    else lines.push("Placements: automatic (Meta chooses the platforms and placements)");
  } else if (p.kind === "creative_check") {
    lines.push(`Platform: ${String(x.platform)}`);
  } else {
    throw noText(p.kind);
  }
  const creative = x.creative as Creative | null | undefined;
  if (creative) {
    if (creative.headline) lines.push(`Headline: "${creative.headline}"`);
    if (creative.primaryText) lines.push(`Text: "${creative.primaryText}"`);
    if (creative.description) lines.push(`Description: "${creative.description}"`);
    if (creative.callToAction) lines.push(`Button: ${creative.callToAction}`);
    if (creative.landingUrl) lines.push(`Landing page: ${creative.landingUrl}`);
  }
  if (typeof x.reason === "string" && x.reason) lines.push(`Why: ${free(x.reason)}`);
  return lines;
}

export function impactLines(p: ProposalRow): string[] {
  const i = impactOf(p);
  if (!i) return [];
  const lines: string[] = [];
  if (i.minimumUnchecked) {
    const refused = typeof i.highestRefusedMinor === "number" ? `It is above ${money(i.highestRefusedMinor, i.currency)}, the most Meta refused as too small on this account.` : "Meta has refused no amount as too small on this account before.";
    lines.push(`**Meta's minimum daily budget was not checked live** (Meta could not be read), so Meta may still refuse this amount. ${refused}`);
  }
  if (i.capMinor === null) {
    lines.push(`Budget cap for ${i.month}: **none set**. A change that adds spend cannot run until a person sets a monthly cap for this scope.`);
    lines.push(`Spent so far this month: ${money(i.spentMinor, i.currency)}.`);
    return lines;
  }
  lines.push(`Budget cap for ${i.month}: ${money(i.capMinor, i.currency)}; spent so far ${money(i.spentMinor, i.currency)} (${pct(i.capMinor ? i.spentMinor / i.capMinor : null)}).`);
  lines.push(`Active campaigns are committed to about ${money(i.projectedBeforeMinor, i.currency)} by month end${i.addedThisMonthMinor ? `; this change adds ${money(i.addedThisMonthMinor, i.currency)}, so ${money(i.projectedAfterMinor, i.currency)}` : ""}.`);
  lines.push(i.state === "exceeds" ? `**This goes over the cap by ${money(-(i.headroomAfterMinor ?? 0), i.currency)}.** Approve it on the Ads page with "over the cap" ticked, or refuse it.` : `Within the cap (${money(i.headroomAfterMinor, i.currency)} left after it).`);
  return lines;
}

export function precheckLines(p: ProposalRow): string[] {
  const findings = Array.isArray((p.precheck as { findings?: unknown }).findings) ? ((p.precheck as { findings: Array<{ level: string; where: string; text: string }> }).findings) : [];
  return findings.map((f) => `- ${f.level === "blocker" ? "**Blocker**" : "Warning"} (${f.where}): ${f.text}`);
}

/** What the Reviewer checks, per kind. Plain; the Reviewer reads the client's brand profile itself. */
export function reviewerChecks(kind: ProposalKind): string[] {
  const common = [
    "The numbers on this issue are the numbers the request asked for (budget, account, campaign, dates), in the right currency.",
    "The cap and pacing lines are right: nothing here pushes the month past its cap without saying so.",
    "It is for the right scope: PiB's own ads or this client only.",
  ];
  const copy = [
    "Read the client's brand profile (`partnersinbiz.crm:get-client-profile`) and check the copy against its voice and **banned words**: the plugin checked only the words it holds, you read the profile itself.",
    "Claims: nothing unsubstantiated, no guarantees or superlatives without proof, nothing the platform's ad policy rejects, no personal-attribute wording.",
    "The landing page is the client's, loads over https and matches what the ad promises.",
  ];
  if (kind === "create_campaign") return [...common, ...copy, "It is created paused and has a sensible daily budget for the client's size."];
  if (kind === "creative_check") return [...common.slice(2), ...copy];
  if (kind === "create_ad_creative") return [...common.slice(2), ...copy, "The creative is ready to use in ads but serves nothing until an ad is created to use it."];
  if (kind === "create_ad") return [...common, "The ad set and creative specified are already created and approved (Google: the ad group exists, and the videos and logo are the client's own).", "Google: the copy passes the copy checks above and the final URL lands on the right page with every UTM tag."];
  if (kind === "create_ad_group") return [...common, "The max CPC bid is sensible for the campaign and client size.", "The ad group is created paused and a person switches it on in the ad platform."];
  if (kind === "create_responsive_search_ad") return [...common, ...copy, "The final URL lands on the right page and every UTM tag is correct.", "The ad group named exists and its keywords fit these headlines.", "The ad is created paused and a person switches it on in the ad platform."];
  if (kind === "add_keywords") return [...common, "The keywords match the campaign's topic and intent.", "Negative keywords (marked) are sensible and won't block other good searches."];
  if (kind === "change_budget") return [...common, "The reason is real (performance, a plan), not a guess."];
  if (kind === "create_campaign_set")
    return [
      ...common,
      ...copy,
      "Every ad: open the image, check it is this client's own and says what the ad says. The plugin checked that it is in their ad account, not what it shows.",
      "The page, pixel and event are this client's (their record or their own word), never a guess.",
      "The audience and the special ad categories are right for this offer.",
      "The brief's checked sources support the claims in the copy (`get-ad-brief`).",
    ];
  if (kind === "create_ad_set") return [...common, "The audience, dates and optimisation goal fit the campaign it sits in."];
  if (kind !== "resume_campaign" && kind !== "pause_campaign") throw noText(kind);
  return [...common, kind === "resume_campaign" ? "The campaign is safe to switch on: its copy and landing page are still right." : "Pausing is right for this reason: look at the numbers on the issue."];
}

/** Kinds whose title says enough for the client. */
const CLIENT_TITLE_KINDS: readonly ProposalKind[] = ["create_ad_set", "create_ad_creative", "create_ad", "create_ad_group", "add_keywords", "create_responsive_search_ad"];

/** A plain message the Account Manager can pass to `create-client-action`: what we want to do and what it costs, no jargon. */
export function clientMessage(p: ProposalRow, clientName: string | null, currency: string): string {
  const x = p.payload;
  const i = impactOf(p);
  const lines: string[] = [`We would like your OK before we change your ads${clientName ? ` (${clientName})` : ""}.`, ""];
  if (p.kind === "create_campaign") lines.push(`New campaign: ${String(x.name)}. Daily budget ${money(x.dailyBudgetMinor, currency)}${x.endDate ? `, until ${String(x.endDate)}` : ""}.`);
  else if (p.kind === "change_budget") lines.push(`${String(x.campaignName)}: change the daily budget from ${money(x.currentDailyBudgetMinor, currency)} to ${money(x.newDailyBudgetMinor, currency)}.`);
  else if (p.kind === "resume_campaign") lines.push(`Switch your ads back on: ${((x.targets as CampaignTarget[]) ?? []).map((t) => t.campaignName).join(", ")}.`);
  else if (p.kind === "creative_check") lines.push(`The wording of a new ad: ${(x.creative as Creative | null)?.headline ?? ""} ${(x.creative as Creative | null)?.primaryText ?? ""}`.trim());
  else if (p.kind === "create_campaign_set") {
    const ads = (x.ads as SetAd[]) ?? [];
    lines.push(`New campaign: ${oneLine(x.name)}. ${money(x.totalBudgetMinor, currency)} in total (${money(x.dailyBudgetMinor, currency)} a day), from ${String(x.startDate)} to ${String(x.endDate)}, leading to ${String(x.landingUrl)}.`);
    ads.forEach((ad, n) => lines.push(`Ad ${n + 1}: "${oneLine(ad.headline)}" - ${oneLine(ad.body)}`));
  } else if (CLIENT_TITLE_KINDS.includes(p.kind)) lines.push(`${p.title}.`);
  else if (p.kind !== "pause_campaign") throw noText(p.kind);
  else lines.push(`Pause your ads: ${((x.targets as CampaignTarget[]) ?? []).map((t) => t.campaignName).join(", ")}.`);
  if (i && i.capMinor !== null) lines.push(`Your agreed ad budget this month is ${money(i.capMinor, currency)}; so far ${money(i.spentMinor, currency)} has been spent.`);
  lines.push("", "Please reply to say yes or no, or tell us what you would change.");
  return lines.join("\n");
}

export function approvalIssueText(p: ProposalRow, input: { scopeLabel: string; currency: string; signoffs: string[]; writesNote: string }): string {
  const warnings = precheckLines(p);
  return [
    `**${PROPOSAL_KIND_LABELS[p.kind]} for ${input.scopeLabel}**`,
    "",
    code(p.summary),
    "",
    "## The numbers",
    ...numberLines(p, input.currency, "issue").map((l) => `- ${l}`),
    "",
    "## Budget",
    ...impactLines(p).map((l) => `- ${l}`),
    ...(warnings.length ? ["", "## Checks the plugin made on the copy", ...warnings] : []),
    "",
    "## How this is decided",
    `- Sign-offs needed: ${input.signoffs.join(" and ")}. ${input.signoffs.includes("client") ? "The client's own yes is recorded by a person on the Ads page after the client answers (the Account Manager asks the client)." : ""}`.trim(),
    "- Mark this issue **done** to approve exactly these numbers, or **cancelled** to refuse. Only a person can; an agent closing it is reopened. Changing the numbers cancels every earlier yes.",
    `- ${input.writesNote}`,
    `- Proposal id: \`${p.id}\` (the approval is valid for 72 hours after it is given).`,
  ].join("\n");
}
