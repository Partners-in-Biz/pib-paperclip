/**
 * The seven-day verdict per ad (PAR-22254, spec PAR-22197 section 4), for campaigns made from a brief. It runs after a good sync of the account.
 * Until a campaign is judged, each sync re-reads its ad rows from the first spend day. Once there are seven full days, every ad is judged once,
 * together: the verdicts are stored, a compared winner becomes a learning of the brief's own client, and one issue tells the ads agent.
 * It is advice: nothing here writes to an ad platform.
 */
import { insertLearning } from "./briefs-db.js";
import { setExecutionOf } from "./campaign-set-state.js";
import { audit, getCampaign, getProposal, getScope, recordAdDaily, type AccountRow, type ProposalRow } from "./db.js";
import { addDays } from "./dates.js";
import { errorMessage } from "./domain.js";
import { raiseSweepAlert } from "./evaluate.js";
import { adsAssignee, openIssueOnce, projectForScope } from "./issues.js";
import { formatMoney } from "./money.js";
import { ADS_ORIGINS } from "./platforms.js";
import { code } from "./proposal-text.js";
import { resultOf } from "./providers/meta.js";
import type { AdInsightRange, AdInsightRow } from "./providers/types.js";
import type { AdsRuntime } from "./runtime.js";
import { judgeAds, pickWindow, type AdWindow, type Verdict, type Window } from "./verdict-rules.js";
import { adNames, briefsToJudge, campaignSpendDays, claimVerdictRun, finishVerdictRun, insertVerdicts, noteFailedRead, noteGoodRead, releaseVerdictRun, verdictRun, verdictsOfBrief, type BuiltBrief, type StoredVerdict } from "./verdicts-db.js";

const MAX_READ_DAYS = 90;
const FAILED_DAYS_BEFORE_ALERT = 3;
/** A run taken by a sync that was cut off is taken over after this long. */
const STALE_CLAIM_MS = 3_600_000;

const VERDICT_LABELS: Record<Verdict, string> = { too_little_data: "Too little data", remake: "Remake", pause: "Pause", keep: "Keep" };

export type ReadAds = (range: AdInsightRange) => Promise<AdInsightRow[]>;

/** Every campaign of this account that still needs its verdict. One that goes wrong is logged and tried again at the next sync; it never stops the others. */
export async function judgeAccount(rt: AdsRuntime, account: AccountRow, today: string, read: ReadAds): Promise<void> {
  for (const brief of await briefsToJudge(rt.ctx, rt.companyId, account.id)) {
    try {
      await judgeCampaign(rt, account, brief, today, read);
    } catch (error) {
      rt.ctx.logger.warn("Ads verdict not finished", { accountId: account.id, briefId: brief.id, error: errorMessage(error) });
    }
  }
}

async function judgeCampaign(rt: AdsRuntime, account: AccountRow, brief: BuiltBrief, today: string, read: ReadAds): Promise<void> {
  const run = await verdictRun(rt.ctx, rt.companyId, brief);
  const staleBefore = new Date(rt.now().getTime() - STALE_CLAIM_MS).toISOString();
  if (run.status === "done" || (run.status === "judging" && run.claimedAt !== null && run.claimedAt >= staleBefore)) return;
  // Judged before, but stopped before the learning and the issue: finish from what is stored, never from new numbers.
  if ((await verdictsOfBrief(rt.ctx, rt.companyId, brief)).length > 0) return conclude(rt, account, brief, [], staleBefore);

  const spendDays = await campaignSpendDays(rt.ctx, rt.companyId, account.id, brief.campaign_external_id);
  const picked = pickWindow(spendDays, today);
  const ended = (await getCampaign(rt.ctx, rt.companyId, account.id, brief.campaign_external_id))?.status === "archived" || (brief.inputs.endDate !== undefined && brief.inputs.endDate < today);
  const firstSpend = spendDays[0];
  if (!firstSpend) {
    // Ended without ever spending: there is no ad to say anything about.
    if (ended) await finishVerdictRun(rt.ctx, rt.companyId, brief.id, { issueId: null, learningId: null, at: rt.now().toISOString() });
    return;
  }
  const window = picked.state === "full" ? picked.window : picked.state === "none" && ended ? picked.best : null;

  const oldest = addDays(today, -(MAX_READ_DAYS - 1));
  // A window older than the read may go back (the account was not synced for months) is read by itself.
  const range = window && window.start < oldest ? { since: window.start, until: window.end } : { since: firstSpend > oldest ? firstSpend : oldest, until: today };
  let rows: AdInsightRow[];
  let totals = new Map<string, number>();
  try {
    rows = await readCampaign(read, { ...range, campaignExternalId: brief.campaign_external_id }, brief.campaign_external_id);
    for (const { raw: _raw, ...row } of rows) await recordAdDaily(rt.ctx, rt.companyId, { ...row, accountId: account.id, currency: account.currency });
    if (window) {
      totals = new Map((await readCampaign(read, { since: window.start, until: window.end, campaignExternalId: brief.campaign_external_id, total: true }, brief.campaign_external_id)).map((r) => [r.adExternalId, r.frequency]));
      const missing = rows.find((r) => r.day >= window.start && r.day <= window.end && r.impressions > 0 && !totals.has(r.adExternalId));
      if (missing) throw new Error(`Meta gave no seven-day total for ad ${missing.adExternalId}.`);
    }
  } catch (error) {
    return badRead(rt, account, brief, today, errorMessage(error), FAILED_DAYS_BEFORE_ALERT);
  }
  const from = window?.start ?? range.since;
  const until = window?.end ?? addDays(today, -1);
  // Today's spend may be ahead of its ad rows; a finished day's may not.
  if (spendDays.some((d) => d >= from && d <= until) && !rows.some((r) => r.day >= from && r.day <= until)) {
    return badRead(rt, account, brief, today, "The campaign has spend, but Meta gave no numbers for its ads.", 1);
  }
  await noteGoodRead(rt.ctx, rt.companyId, brief.id);
  if (!window) return;
  await conclude(rt, account, brief, await judge(rt, account, brief, window, picked.state === "full", rows, totals), staleBefore);
}

/** The platform was asked for one campaign; a row of another one is never counted. */
async function readCampaign(read: ReadAds, range: AdInsightRange, campaignExternalId: string): Promise<AdInsightRow[]> {
  return (await read(range)).filter((r) => r.campaignExternalId === campaignExternalId);
}

/** No verdict today. The alert is one per run of bad days: later days update it. */
async function badRead(rt: AdsRuntime, account: AccountRow, brief: BuiltBrief, today: string, why: string, alertAfter: number): Promise<void> {
  const run = await noteFailedRead(rt.ctx, rt.companyId, brief, today, why);
  rt.ctx.logger.info("Ads verdict: no good read of the ads", { accountId: account.id, briefId: brief.id, failedDays: run.failedDays, error: why });
  if (run.failedDays < alertAfter) return;
  const scope = await getScope(rt.ctx, rt.companyId, brief.scope_key);
  if (!scope) throw new Error(`The scope ${brief.scope_key} of brief ${brief.id} was not found.`);
  const name = (await getCampaign(rt.ctx, rt.companyId, account.id, brief.campaign_external_id))?.name ?? brief.title;
  await raiseSweepAlert(
    rt,
    scope,
    {
      kind: "sync_failed",
      severity: "warn",
      dedupeKey: `verdict:${brief.id}:${run.failedSince ?? today}`,
      title: `No ad numbers for the verdict: ${name}`,
      text: `The numbers per ad of "${name}" could not be read, on ${run.failedDays} day${run.failedDays === 1 ? "" : "s"} since ${run.failedSince ?? today}, so its ads get no verdict yet. ${why.slice(0, 200)}`,
      detail: { accountId: account.id, briefId: brief.id, failedDays: run.failedDays },
    },
    { accountId: account.id, campaignExternalId: brief.campaign_external_id },
  );
}

async function judge(rt: AdsRuntime, account: AccountRow, brief: BuiltBrief, window: Window, complete: boolean, rows: AdInsightRow[], totals: Map<string, number>): Promise<StoredVerdict[]> {
  const event = brief.inputs.event ?? "";
  const set = await setOf(rt, brief);
  const ads = new Map<string, AdWindow>();
  const adOf = (id: string) => {
    if (!ads.has(id)) ads.set(id, { adExternalId: id, days: [], frequency: totals.get(id) ?? 0 });
    return ads.get(id)!;
  };
  // The set's own ads count too when they never delivered; any other ad of the campaign (finished by hand) comes with the rows.
  for (const ad of (set && setExecutionOf(set)?.created.ads) ?? []) if (ad.adId) adOf(ad.adId);
  let countable = resultOf({}, event) !== "no mapping";
  for (const row of rows) {
    if (row.day < window.start || row.day > window.end) continue;
    // `row.raw`, not the row: the row has a `conversions` of its own (the account's result list), and passing it counts 0 for every ad.
    const leads = resultOf(row.raw, event);
    if (leads === "no mapping") countable = false;
    adOf(row.adExternalId).days.push({ account_id: account.id, campaign_external_id: row.campaignExternalId, ad_external_id: row.adExternalId, day: row.day, spend_minor: row.spendMinor, impressions: row.impressions, clicks: row.clicks, conversions: leads === "no mapping" ? 0 : leads, frequency: row.frequency });
  }
  const names = await adNames(rt.ctx, rt.companyId, account.id, [...ads.keys()]);
  for (const ad of (set && setExecutionOf(set)?.created.ads) ?? []) if (ad.adId && !names.has(ad.adId)) names.set(ad.adId, ad.name);
  return judgeAds([...ads.values()], { window, currency: account.currency, countable, complete }).map((v) => ({ ...v, adName: names.get(v.adExternalId) ?? `Ad ${v.adExternalId}`, windowStart: window.start, windowEnd: window.end, event, currency: account.currency }));
}

const setOf = async (rt: AdsRuntime, brief: BuiltBrief): Promise<ProposalRow | null> => (brief.proposal_id ? getProposal(rt.ctx, rt.companyId, brief.proposal_id) : null);

/** Stores the verdicts, saves the winner and opens the issue. Each step is once per brief, so a run that stopped half way is finished by the next one. */
async function conclude(rt: AdsRuntime, account: AccountRow, brief: BuiltBrief, fresh: StoredVerdict[], staleBefore: string): Promise<void> {
  const at = rt.now().toISOString();
  if (!(await claimVerdictRun(rt.ctx, rt.companyId, brief.id, at, staleBefore))) return;
  try {
    // Another sync may have stored them between our read and the claim: those stand.
    if ((await verdictsOfBrief(rt.ctx, rt.companyId, brief)).length === 0) await insertVerdicts(rt.ctx, rt.companyId, brief, fresh);
    const verdicts = await verdictsOfBrief(rt.ctx, rt.companyId, brief);
    if (verdicts.length === 0) throw new Error("No verdict was stored.");
    const campaign = (await getCampaign(rt.ctx, rt.companyId, account.id, brief.campaign_external_id))?.name ?? brief.title;
    const winner = verdicts.find((v) => v.winner);
    const learningId = winner ? `winner:${brief.id}` : null;
    if (winner) {
      // The id is the brief's, so a second run adds nothing, also when a person has removed the learning since.
      await insertLearning(rt.ctx, rt.companyId, brief.scope_key, { id: learningId!, kind: "winner", text: await winnerText(rt, brief, winner, campaign), evidence: { briefId: brief.id, campaignExternalId: brief.campaign_external_id, adExternalId: winner.adExternalId, windowStart: winner.windowStart, windowEnd: winner.windowEnd, event: winner.event, leads: winner.leads, costPerLeadMinor: winner.costPerLeadMinor, spendMinor: winner.spendMinor, currency: winner.currency }, createdBy: "system" });
    }
    const issue = await openIssueOnce(rt.ctx, {
      companyId: rt.companyId,
      originId: `${ADS_ORIGINS.verdict}${brief.id}`,
      title: `7-day verdict: ${oneLine(campaign)}`,
      description: verdictText(campaign, account, verdicts),
      assignee: await adsAssignee(rt.ctx, rt.companyId),
      wakeReason: "ads_verdict",
      projectId: (await projectForScope(rt.ctx, rt.companyId, brief.scope_key)) ?? null,
    });
    await finishVerdictRun(rt.ctx, rt.companyId, brief.id, { issueId: issue.id, learningId, at });
    await audit(rt.ctx, rt.companyId, { actor: "system", action: "verdict.made", scopeKey: brief.scope_key, subject: brief.id, detail: { campaignExternalId: brief.campaign_external_id, windowStart: verdicts[0]!.windowStart, windowEnd: verdicts[0]!.windowEnd, ads: verdicts.length, winner: winner?.adExternalId ?? null } });
  } catch (error) {
    await releaseVerdictRun(rt.ctx, rt.companyId, brief.id, at);
    throw error;
  }
}

const oneLine = (s: string) => s.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();
/** Free text in a table cell. A pipe ends a cell even inside a code span. */
const cell = (s: string) => code(s.replaceAll("|", "/"));

/** What the next brief of this client is told: the winner's own words when the ad came from the brief, else its name. */
async function winnerText(rt: AdsRuntime, brief: BuiltBrief, winner: StoredVerdict, campaign: string): Promise<string> {
  const set = await setOf(rt, brief);
  const name = (set && setExecutionOf(set)?.created.ads.find((a) => a.adId === winner.adExternalId)?.name) ?? null;
  const ad = name && Array.isArray(set?.payload.ads) ? (set.payload.ads as Array<{ name: string; angle: string; headline: string }>).find((a) => a.name === name) : undefined;
  const what = ad ? `angle "${oneLine(ad.angle)}", headline "${oneLine(ad.headline)}"` : `ad "${oneLine(winner.adName)}"`;
  return `Winner in "${oneLine(campaign)}" (${winner.windowStart} to ${winner.windowEnd}): ${what}. ${winner.leads} ${winner.event} results at ${formatMoney(winner.costPerLeadMinor, winner.currency)} each, the lowest of the ads compared.`.slice(0, 900);
}

function verdictText(campaign: string, account: AccountRow, verdicts: StoredVerdict[]): string {
  const { windowStart, windowEnd, event, currency } = verdicts[0]!;
  const winner = verdicts.find((v) => v.winner);
  return [
    `The ads of ${code(campaign)} (${code(account.name)}), judged together on ${windowStart} to ${windowEnd}. A lead is the campaign's own event, ${code(event)}.`,
    "",
    "| Ad | Verdict | Why | Spend | Impressions | Leads | Cost per lead | Frequency |",
    "|---|---|---|---|---|---|---|---|",
    ...verdicts.map((v) => `| ${cell(v.adName)} (${cell(v.adExternalId)}) | ${v.winner ? "Keep (winner)" : VERDICT_LABELS[v.verdict]} | ${v.reason} | ${formatMoney(v.spendMinor, currency)} | ${v.impressions} | ${v.leads ?? "not known"} | ${v.costPerLeadMinor === null ? "none" : formatMoney(v.costPerLeadMinor, currency)} | ${v.frequency.toFixed(1)} |`),
    "",
    winner ? "The winner is saved as a learning, so this client's next brief starts with it." : "No ad beat another one on enough data, so nothing is saved as a learning.",
    "",
    "**This is advice. Nothing was changed in Meta.** To pause or remake one ad, ask a person to do it in Ads Manager, or put a new ad in the next brief. Close this task when you have acted on it or decided not to.",
  ].join("\n");
}
