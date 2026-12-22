/**
 * One proposal for a whole Meta campaign (PAR-22252, spec PAR-22197 section 3): a campaign, one ad set and 1 to 6 image ads, all from one brief.
 * The payload is always built from the brief, and built again when the change runs: whatever the approver saw must still be what the brief says,
 * in the same scope, on the same account, with every image still in that account.
 */
import { activeProposalNamed, getBrief, listSources, type BriefContent, type BriefRow, type DraftAd } from "./briefs-db.js";
import { BRIEF_EVENTS, BRIEF_FIELDS, contentFrom, dailyBudgetMinor, missingOf } from "./briefs.js";
import { requireCapSetter } from "./campaign-caps.js";
import { tokenFor } from "./connections.js";
import { addDays, daysBetween, todayIn } from "./dates.js";
import { getAccount, getConnection, type AccountRow, type ProposalRow, type ScopeRow } from "./db.js";
import { AdsError, canonicalJson, errorMessage, optionalString, requiredString } from "./domain.js";
import { formatMoney } from "./money.js";
import type { Normalized } from "./proposal-input.js";
import { providerEnv, type AdsRuntime } from "./runtime.js";

const KIND = "create_campaign_set";
const MAX_ADS = 6;

/** What a proposal of this kind reads itself, and what says where it goes. */
const OWN_FIELDS = ["briefId", "name", "notes", "reason", "status"];
const ROUTING_FIELDS = ["kind", "client", "scopeKey", "origin", "originRef"];

/** Any other field would be ignored, so it is refused: nobody may think it counted. A revision may also change the brief's own fields. */
export function assertFieldsCount(given: Record<string, unknown>, revising: boolean): void {
  const read = [...OWN_FIELDS, ...(revising ? BRIEF_FIELDS : ROUTING_FIELDS)];
  const ignored = Object.keys(given).filter((key) => given[key] !== undefined && !read.includes(key));
  if (ignored.length) throw new AdsError(`A whole campaign takes its account, numbers, audience and ads from its brief. Leave out ${ignored.join(", ")}: ${revising ? "it is not a field of the brief" : "put it in the brief first (update-ad-brief)"}.`, "field_not_read");
}

export interface SetAd {
  name: string;
  angle: string;
  headline: string;
  body: string;
  cta: string;
  studioAssetId: string;
  imageHash: string;
}

/** What each draft ad still lacks before it can be an ad. */
function missingInAds(ads: DraftAd[]): string[] {
  return ads.flatMap((ad, i) => (["cta", "studioAssetId", "imageHash"] as const).filter((key) => !ad[key]).map((key) => `draftAds[${i}].${key}`));
}

async function accountOfBrief(rt: AdsRuntime, scope: ScopeRow, brief: BriefRow): Promise<AccountRow> {
  const account = brief.account_id ? await getAccount(rt.ctx, rt.companyId, brief.account_id) : null;
  if (!account || account.scope_key !== scope.scope_key) throw new AdsError("The brief's ad account belongs to another client, or is gone. A brief, its ad account and its proposal must be for the same client.", "scope_mismatch");
  if (account.status !== "active") throw new AdsError("The brief's ad account is not active.", "account_gone");
  if (account.platform !== "meta") throw new AdsError("A whole campaign in one proposal is Meta only (Facebook and Instagram).");
  if (account.currency !== scope.currency) throw new AdsError(`That account is in ${account.currency} and the scope budgets in ${scope.currency}.`);
  return account;
}

/** A fresh look at the account: no campaign with this name, and every image is in it. Any failed read refuses. */
async function lookAtAccount(rt: AdsRuntime, account: AccountRow, name: string, hashes: string[]): Promise<Array<{ hash: string; url: string | null }>> {
  const conn = account.connection_id ? await getConnection(rt.ctx, rt.companyId, account.connection_id) : null;
  if (!conn || (conn.status !== "connected" && conn.status !== "expiring")) throw new AdsError("The connection for this ad account needs signing in again before its images can be checked.", "connection_down");
  const provider = rt.provider(conn.platform);
  if (!provider.adImages) throw new AdsError("This platform cannot look up images, so they cannot be checked.", "images_unread");
  const ref = { externalId: account.external_id, currency: account.currency, loginCustomerId: account.login_customer_id, conversionActions: account.conversion_actions };
  let campaigns: Array<{ name: string }>;
  let images: Array<{ hash: string; url: string | null }>;
  try {
    const env = await providerEnv(rt, conn.platform);
    const token = await tokenFor(rt, conn);
    [campaigns, images] = await Promise.all([provider.listCampaigns(env, token, ref), provider.adImages(env, token, ref, hashes)]);
  } catch (error) {
    throw new AdsError(`The ad account could not be read (${errorMessage(error).slice(0, 160)}), so its campaigns and images cannot be checked. Nothing was changed.`, "account_unread");
  }
  if (campaigns.some((c) => c.name.trim().toLowerCase() === name.toLowerCase())) throw new AdsError(`A campaign called "${name}" already exists on this ad account. Give this one another name.`, "duplicate");
  const found = new Set(images.map((i) => i.hash));
  const missing = hashes.filter((h) => !found.has(h));
  if (missing.length) throw new AdsError(`Not in this client's own ad account: image ${missing.join(", ")}. Upload it there first (upload-ad-media), then put the new hash in the brief.`, "image_not_in_account");
  return images;
}

/**
 * The checked payload of a whole campaign, from its brief. `proposal` is set when the proposal exists already (a revision or a run): then the brief
 * must be the one that proposal holds. `brief` is a changed copy that is not saved yet.
 */
export async function normalizeCampaignSet(rt: AdsRuntime, scope: ScopeRow, input: Record<string, unknown>, held?: { proposalId: string; brief?: BriefRow }): Promise<Normalized> {
  if (input.status !== undefined && input.status !== null && input.status !== "PAUSED") throw new AdsError("Everything is created PAUSED; leave status out. Switching the campaign on is a separate proposal.", "not_paused");
  if (!held) assertFieldsCount(input, false);
  const briefId = requiredString(input, "briefId", 100);
  const brief = held?.brief ?? (await getBrief(rt.ctx, rt.companyId, briefId));
  // One answer for another client's brief and for none at all.
  if (!brief || brief.scope_key !== scope.scope_key) throw new AdsError("That brief was not found for this client. A brief, its ad account and its proposal must be for the same client.", "scope_mismatch");
  if (brief.campaign_external_id || brief.status === "built") throw new AdsError("This brief already has a campaign. Make a new brief for another one.", "brief_has_campaign");
  if (held ? brief.status !== "proposed" || brief.proposal_id !== held.proposalId : brief.status !== "draft") {
    throw new AdsError(brief.status === "archived" ? "This brief is archived. Make a new brief." : "This brief is not free: it belongs to another proposal. Revise or cancel that one, or make a new brief.", "brief_taken");
  }
  const missing = [...missingOf(brief, await listSources(rt.ctx, rt.companyId, brief)), ...missingInAds(brief.draft_ads)];
  if (missing.length) throw new AdsError(`The brief is not complete. Still missing: ${missing.join(", ")}.`, "brief_incomplete");
  if (brief.draft_ads.length > MAX_ADS) throw new AdsError(`A campaign takes at most ${MAX_ADS} ads.`);
  const account = await accountOfBrief(rt, scope, brief);

  const i = brief.inputs as Required<BriefRow["inputs"]>;
  const today = todayIn(account.timezone ?? rt.config.timezone, rt.now());
  if (i.endDate < today) throw new AdsError(`The end date (${i.endDate}) has passed. Set new dates.`, "end_date_passed");
  const objective = Object.hasOwn(BRIEF_EVENTS, i.event) ? BRIEF_EVENTS[i.event]! : null;
  if (!objective) throw new AdsError(`The event ${i.event} cannot be used for a campaign.`);
  const dailyMinor = dailyBudgetMinor(i)!;

  const name = optionalString(input, "name", 120) ?? brief.title;
  if (name.length < 3 || name.length > 120) throw new AdsError("The campaign's name must be 3 to 120 characters. Give a name (the brief's title is used when it is left out).");
  if (/[\p{Cc}\u2028\u2029]/u.test(name)) throw new AdsError("The campaign's name must be one line, without line breaks or tabs.", "name_not_one_line");
  if (await activeProposalNamed(rt.ctx, rt.companyId, account.id, name, held?.proposalId ?? null)) throw new AdsError(`Another open proposal already asks for a campaign called "${name}" on this ad account.`, "duplicate");
  const images = await lookAtAccount(rt, account, name, [...new Set(brief.draft_ads.map((ad) => ad.imageHash!))]);

  const ads: SetAd[] = brief.draft_ads.map((ad, n) => ({ name: `${name} - ad ${n + 1}`, angle: ad.angle, headline: ad.headline, body: ad.body, cta: ad.cta!, studioAssetId: ad.studioAssetId!, imageHash: ad.imageHash! }));
  return {
    kind: KIND,
    accountId: account.id,
    platform: account.platform,
    currency: account.currency,
    payload: {
      briefId: brief.id,
      accountId: account.id,
      accountName: account.name,
      platform: account.platform,
      name,
      goal: brief.goal,
      objective,
      event: i.event,
      pixelId: i.pixelId,
      pageId: i.pageId,
      landingUrl: i.landingUrl,
      totalBudgetMinor: i.totalBudgetMinor,
      dailyBudgetMinor: dailyMinor,
      capMinor: brief.inputs.campaignCapMinor ?? i.totalBudgetMinor,
      startDate: i.startDate,
      endDate: i.endDate,
      plannedDays: daysBetween(i.startDate, i.endDate) + 1,
      countries: i.countries,
      ageMin: i.ageMin,
      ageMax: i.ageMax,
      specialAdCategories: i.specialAdCategories,
      ads,
      notes: optionalString(input, "notes", 2000) ?? null,
      reason: optionalString(input, "reason", 1000) ?? null,
      status: "PAUSED",
      creates: "campaign, ad set and ads, all paused",
    },
    title: `Whole campaign "${name}"`,
    // No free text: the approval issue shows this as markdown. The name and the account are in the numbers.
    summary: `One campaign, one ad set and ${ads.length} image ad${ads.length === 1 ? "" : "s"}, at ${formatMoney(dailyMinor, account.currency)} a day from ${i.startDate} to ${i.endDate}. Everything is created paused; switching it on is a separate approved change.`,
    addition: { dailyMinor, fromDay: i.startDate > addDays(today, 1) ? i.startDate : null, toDay: i.endDate },
    creative: { headline: ads[0]!.headline, primaryText: ads[0]!.body, description: null, callToAction: ads[0]!.cta, landingUrl: i.landingUrl },
    extraCopy: ads.slice(1).flatMap((ad, n) => [
      { where: `ad ${n + 2} headline`, field: "headline" as const, text: ad.headline },
      { where: `ad ${n + 2} primaryText`, field: "primaryText" as const, text: ad.body },
    ]),
    specialAdCategories: i.specialAdCategories,
    images,
    briefRevision: brief.revision,
  };
}

/** The brief with a revision's changes, not saved yet. The same readers as `update-ad-brief`, so nothing gets in here that a brief would refuse. */
export async function revisedBrief(rt: AdsRuntime, p: ProposalRow, changes: Record<string, unknown>): Promise<{ read: BriefRow; next: BriefRow; changed: boolean }> {
  const read = await getBrief(rt.ctx, rt.companyId, String(p.payload.briefId));
  if (!read) throw new AdsError("This proposal's brief was not found.", "scope_mismatch");
  if (changes.briefId !== undefined && changes.briefId !== read.id) throw new AdsError("A proposal stays with its brief. Cancel this one and propose the other brief.");
  const content: BriefContent = await contentFrom(rt, read.scope_key, read, changes);
  const { title, goal, account_id, inputs, angles, draft_ads } = read;
  return { read, next: { ...read, ...content }, changed: canonicalJson(content) !== canonicalJson({ title, goal, account_id, inputs, angles, draft_ads }) };
}

/** The person whose yes this is must be allowed to set a campaign cap: running the set writes the cap row in their name. */
export async function assertApproverMaySetCap(rt: AdsRuntime, decidedBy: string): Promise<void> {
  try {
    if (!decidedBy.startsWith("user:")) throw new AdsError("not a person");
    await requireCapSetter(rt, decidedBy.slice("user:".length), "approve a whole campaign with its cap");
  } catch {
    throw new AdsError("Only the company owner or an admin can approve a whole campaign, because the approval also sets its hard cap.", "approver_cannot_set_cap");
  }
}

/** Everything the proposal was checked for, checked again on the live brief and account just before a run. Throws an AdsError with a code. */
export async function assertCampaignSetStillHolds(rt: AdsRuntime, scope: ScopeRow, p: ProposalRow): Promise<void> {
  const { briefId, name, notes, reason } = p.payload;
  const now = await normalizeCampaignSet(rt, scope, { briefId, name, notes, reason }, { proposalId: p.id });
  // The account's display name may change at any sync; it is not part of what was approved.
  const facts = (payload: Record<string, unknown>) => canonicalJson({ ...payload, accountName: null });
  if (now.accountId !== p.account_id || facts(now.payload) !== facts(p.payload)) throw new AdsError("The brief no longer says what was approved. Revise the proposal and ask for a new approval.", "stale");
}
