/**
 * Makes a whole approved Meta campaign, all paused (PAR-22253, spec PAR-22197 section 3): the campaign with its daily budget, its cap row at once, the
 * ad set with dates and no budget, then each creative and ad with a `variants` row, then a read-back of all of it. The step is saved before each call
 * to Meta and the new id after it, so a run that stops anywhere shows what was made and the one call in doubt. The first problem stops it; no call is
 * made twice. `execute.ts` has checked everything and used up the approval before this is called.
 */
import { linkBriefCampaign } from "./briefs-db.js";
import { writeProposalCap } from "./campaign-caps.js";
import type { SetAd } from "./campaign-set.js";
import type { SetExecution } from "./campaign-set-state.js";
import { getCampaignCap, createVariant, saveSetExecution, type AccountRow, type ProposalRow } from "./db.js";
import { AdsError, errorMessage } from "./domain.js";
import { formatMoney } from "./money.js";
import { ProviderError } from "./providers/http.js";
import type { AccountRef, AdsProvider, CampaignSetState, ProviderEnv, TokenBundle } from "./providers/types.js";
import type { AdsRuntime } from "./runtime.js";

interface SetPayload {
  name: string;
  objective: string;
  event: string;
  pixelId: string;
  pageId: string;
  landingUrl: string;
  dailyBudgetMinor: number;
  capMinor: number;
  startDate: string;
  endDate: string;
  countries: string[];
  ageMin: number;
  ageMax: number;
  specialAdCategories: string[];
  ads: SetAd[];
}

export interface SetTarget {
  account: AccountRow;
  ref: AccountRef;
  provider: AdsProvider;
  env: ProviderEnv;
  token: TokenBundle;
}

/** The platform said no (or our own check did, before a request): the call certainly made nothing. A timeout, an outage, an unreadable answer or an error Meta calls passing is not that. */
function surelyNotDone(error: unknown): boolean {
  if (error instanceof ProviderError) return error.status !== undefined && error.status !== null && error.status >= 400 && error.status < 500 && error.status !== 408 && !error.retryable;
  return error instanceof AdsError;
}

const same = (a: string | null, b: string) => (a ?? "").replace(/\r\n/g, "\n").trim() === b.replace(/\r\n/g, "\n").trim();

/** Every way in which what Meta has differs from what was approved, in words. Empty when all of it is right. */
export function compareSet(x: SetPayload, created: SetExecution["created"], found: CampaignSetState, currency: string): string[] {
  const out: string[] = [];
  const paused = (what: string, status: string) => {
    if (status !== "PAUSED") out.push(`${what} is ${status || "in an unknown state"}, not PAUSED`);
  };
  paused("the campaign", found.campaign.status);
  if (found.campaign.dailyBudgetMinor !== x.dailyBudgetMinor) out.push(`the campaign's daily budget is ${found.campaign.dailyBudgetMinor === null ? "not set" : formatMoney(found.campaign.dailyBudgetMinor, currency)}, not ${formatMoney(x.dailyBudgetMinor, currency)}`);
  if (found.campaign.lifetimeBudgetMinor !== null) out.push(`the campaign has a lifetime budget of ${formatMoney(found.campaign.lifetimeBudgetMinor, currency)} that nobody approved`);

  if (!found.adSets.some((s) => s.externalId === created.adSetId)) out.push(`the ad set ${created.adSetId} is not in the campaign`);
  for (const s of found.adSets) {
    paused(`ad set ${s.externalId}`, s.status);
    if (s.dailyBudgetMinor !== null || s.lifetimeBudgetMinor !== null) out.push(`ad set ${s.externalId} has its own budget`);
    if (s.externalId !== created.adSetId) {
      out.push(`ad set ${s.externalId} was not part of this change`);
      continue;
    }
    if (s.pixelId !== x.pixelId) out.push(`the ad set's pixel is ${s.pixelId ?? "not set"}, not ${x.pixelId}`);
    if (s.customEventType !== x.event) out.push(`the ad set's event is ${s.customEventType ?? "not set"}, not ${x.event}`);
    // Meta answers in the ad account's own timezone with an offset, the same clock the end time was sent in.
    if (s.endTime?.slice(0, 19) !== `${x.endDate}T23:59:59`) out.push(`the ad set's end time is ${s.endTime ?? "not set"}, not ${x.endDate} 23:59:59`);
  }

  x.ads.forEach((ad, i) => {
    const id = created.ads[i]?.adId;
    const got = found.ads.find((a) => a.externalId === id);
    if (!got) return void out.push(`ad ${i + 1} (${id}) is not in the campaign`);
    paused(`ad ${i + 1}`, got.status);
    if (!same(got.body, ad.body)) out.push(`ad ${i + 1}'s body is not the approved text`);
    if (!same(got.headline, ad.headline)) out.push(`ad ${i + 1}'s headline is not the approved text`);
  });
  for (const a of found.ads) {
    if (created.ads.some((c) => c.adId === a.externalId)) continue;
    paused(`ad ${a.externalId}`, a.status);
    out.push(`ad ${a.externalId} was not part of this change`);
  }
  return out;
}

/** Runs the approved set. Never throws for a failed step: the state says what happened. `cause` is the error that stopped it. */
export async function runCampaignSet(rt: AdsRuntime, p: ProposalRow, t: SetTarget, run: { by: string; approvalId: string; approvedBy: string }): Promise<{ execution: SetExecution; cause: unknown }> {
  const x = p.payload as unknown as SetPayload;
  const state: SetExecution = { startedAt: rt.now().toISOString(), ...run, step: null, created: { campaignId: null, adSetId: null, ads: [] }, results: [], verified: false, mismatches: [] };
  let doing = "Start";

  /** One call to Meta: save what is about to happen, do it once, save the id. */
  const make = async (what: string, call: () => Promise<{ externalId: string }>, keep: (id: string) => void): Promise<string> => {
    doing = `Create ${what}`;
    state.step = doing;
    if (!(await saveSetExecution(rt.ctx, rt.companyId, p.id, state, { whileExecuting: true }))) {
      state.step = null;
      throw new AdsError("This change was closed while it was running, so it stopped here.", "run_closed");
    }
    let id: string;
    try {
      id = (await call()).externalId;
    } catch (error) {
      if (surelyNotDone(error)) state.step = null;
      throw error;
    }
    keep(id);
    state.step = null;
    state.results.push({ what: `Created ${what}`, ok: true, externalId: id });
    try {
      await saveSetExecution(rt.ctx, rt.companyId, p.id, state);
    } catch (error) {
      // The run stops and its last save tries to keep the id; should that fail too, the log still has it.
      rt.ctx.logger.error("A part of a whole campaign was made in Meta but its id could not be saved", { proposalId: p.id, what, externalId: id });
      throw error;
    }
    return id;
  };

  try {
    const { provider, env, token, ref } = t;
    const campaignId = await make(
      "the campaign (paused)",
      () => provider.createCampaign(env, token, ref, { name: x.name, objective: x.objective, dailyBudgetMinor: x.dailyBudgetMinor, specialAdCategories: x.specialAdCategories, status: "PAUSED" }),
      (id) => { state.created.campaignId = id; },
    );

    doing = "Record the campaign's cap";
    if (!(await writeProposalCap(rt, { platform: t.account.platform, externalCampaignId: campaignId, capMinor: x.capMinor, approvedBy: run.approvedBy, proposalId: p.id, scopeKey: p.scope_key }))) throw new AdsError("The approver may no longer set a campaign cap, so none was recorded.", "approver_cannot_set_cap");
    state.results.push({ what: `Recorded the campaign's cap of ${formatMoney(x.capMinor, t.account.currency)}`, ok: true });
    doing = "Link the brief to its campaign";
    await linkBriefCampaign(rt.ctx, rt.companyId, p.id, campaignId);

    const adSetId = await make(
      "the ad set (paused)",
      () =>
        provider.createAdSet(env, token, ref, {
          campaignExternalId: campaignId,
          name: `${x.name} - ad set`,
          lifetimeBudgetMinor: null,
          startDate: x.startDate,
          endDate: x.endDate,
          optimizationGoal: "OFFSITE_CONVERSIONS",
          billingEvent: "IMPRESSIONS",
          targeting: { countries: x.countries, ageMin: x.ageMin, ageMax: x.ageMax },
          promotedObject: { pixelId: x.pixelId, customEventType: x.event },
          status: "PAUSED",
        }),
      (id) => { state.created.adSetId = id; },
    );

    for (const [i, ad] of x.ads.entries()) {
      const slot: SetExecution["created"]["ads"][number] = { name: ad.name, creativeId: null, adId: null };
      state.created.ads.push(slot);
      const creativeId = await make(
        `the creative of ad ${i + 1}`,
        () => provider.createAdCreative(env, token, ref, { name: ad.name, pageId: x.pageId, imageHash: ad.imageHash, link: x.landingUrl, headline: ad.headline, body: ad.body, cta: ad.cta }),
        (id) => { slot.creativeId = id; },
      );
      const adId = await make(`ad ${i + 1} (paused)`, () => provider.createAd(env, token, ref, { name: ad.name, adSetExternalId: adSetId, creativeExternalId: creativeId, status: "PAUSED" }), (id) => { slot.adId = id; });
      doing = `Record ad ${i + 1}'s angle`;
      await createVariant(rt.ctx, rt.companyId, { accountId: t.account.id, campaignExternalId: campaignId, adExternalId: adId, label: ad.angle, axisValues: { angle: ad.angle }, creativeRef: ad.studioAssetId });
    }

    doing = "Read everything back from Meta";
    state.mismatches = compareSet(x, state.created, await provider.readCampaignSet!(env, token, ref, campaignId), t.account.currency);
    state.verified = state.mismatches.length === 0;
    if (state.verified) state.results.push({ what: "Read everything back: it is as approved, and paused", ok: true });
    else for (const m of state.mismatches) state.results.push({ what: doing, ok: false, error: m });
    return { execution: state, cause: null };
  } catch (cause) {
    state.results.push({ what: doing, ok: false, error: errorMessage(cause).slice(0, 300) });
    return { execution: state, cause };
  }
}

/**
 * A run that stopped right after its campaign was made may lack the cap row or the brief's link. Both are our own records and are written from what the
 * owner approved; a cap a person set since is left alone, and a set a person cleared gets no cap any more. Nothing is asked of Meta. Each is tried even
 * when the other fails; the first error is thrown after that.
 */
export async function repairSetRecords(rt: AdsRuntime, p: ProposalRow, x: SetExecution): Promise<void> {
  const campaignId = x.created.campaignId;
  if (!campaignId) return;
  const platform = String(p.payload.platform);
  const cap = async () => {
    if (x.cleared || (await getCampaignCap(rt.ctx, rt.companyId, platform, campaignId))) return;
    await writeProposalCap(rt, { platform, externalCampaignId: campaignId, capMinor: Number(p.payload.capMinor), approvedBy: x.approvedBy, proposalId: p.id, scopeKey: p.scope_key }, { repair: true });
  };
  const failed = (await Promise.allSettled([cap(), linkBriefCampaign(rt.ctx, rt.companyId, p.id, campaignId)])).find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
}
