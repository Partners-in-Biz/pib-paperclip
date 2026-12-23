/**
 * The only place that changes an ad platform. A change runs only when ALL of this holds, checked in this order and refused with a plain reason
 * (and an audit entry) otherwise:
 *   1. the proposal is approved, and runs a kind that changes something;
 *   2. the approval id given is a person's yes for this proposal, for exactly these numbers, unused and under 72 hours old;
 *      every other sign-off the scope needs is in; the Reviewer's check stands;
 *   3. changes are switched on for the company (settings) AND for the scope (a person's switch, off by default);
 *   4. the connection may change ads, the platform is on, the account is active;
 *   5. a change that adds spend has a monthly cap to be checked against, and stays inside it unless the approver said "over the cap";
 *   5c. a change that adds spend to a campaign has the campaign's cap row (a new campaign carries `capMinor`) and stays under it on a fresh read;
 *   6. the numbers still match what was approved (a budget changed in the platform since is a new proposal).
 * Then the approval is used up (a second call with it is refused), the proposal moves to `executing`, and only then does the platform get a request.
 * A created campaign is always paused. Nothing here is retried by itself.
 */
import type { Placement } from "./placements.js";
import { capImpact, type SpendAddition } from "./budgets.js";
import { releaseEndedBriefs } from "./briefs-db.js";
import { repairSetRecords, runCampaignSet } from "./campaign-set-run.js";
import { assertSetsMayResume, setFailureText, type SetExecution } from "./campaign-set-state.js";
import { assertApproverMaySetCap, assertCampaignSetStillHolds } from "./campaign-set.js";
import { audit, consumeApproval, getAccount, getApproval, getCampaign, getConnection, getProposal, getScope, listApprovals, saveSetExecution, table, transitionProposal, updateProposal, type AccountRow, type ProposalRow } from "./db.js";
import { AdsError, actorText, errorMessage } from "./domain.js";
import { code } from "./proposal-text.js";
import { markNeedsReconnect, tokenFor } from "./connections.js";
import { closeRunIssue, note } from "./issues.js";
import { scopePace } from "./pacing.js";
import { SPEND_KINDS, type ProposalKind } from "./platforms.js";
import { ProviderError } from "./providers/http.js";
import type { GoogleAppSettings } from "./providers/google-app.js";
import type { GoogleVideoSettings } from "./providers/google-video.js";
import type { GoogleVideoAd } from "./providers/google-video-ad.js";
import type { AccountRef, PromotedObject } from "./providers/types.js";
import type { CampaignTarget } from "./proposal-input.js";
import { providerEnv, type AdsRuntime } from "./runtime.js";
import { reviewStands, signoffState } from "./signoffs.js";
import { saveCreativeToDrive } from "./drive.js";
import { syncAccount } from "./sync.js";
import { writeProposalCap } from "./campaign-caps.js";
import { asksForActive, isOwnerDelegateApproval, isSpendRaising, ownerDelegateAgentId, ownerRouteOf } from "./owner-route.js";
import { assertPlatformCapsFor } from "./platformCaps.js";
import { assertCampaignCap } from "./campaignCap.js";

export interface ExecuteActor {
  userId?: string | null;
  agentId?: string | null;
  /** The agent's run, when an agent's tool call executes (PAR-17088): a wake it causes names this run. */
  runId?: string | null;
}

export interface ExecuteResult {
  proposalId: string;
  status: "executed" | "failed";
  results: Array<{ what: string; ok: boolean; externalId?: string; error?: string }>;
  message: string;
}

/** Kinds that add nothing to the month themselves. */
const NO_ADDITION_KINDS: readonly ProposalKind[] = ["pause_campaign", "creative_check", "create_ad_creative", "create_ad", "create_ad_group", "add_keywords", "create_responsive_search_ad"];

/** What a proposal adds to a month's spend, rebuilt from its checked payload. */
export function additionFromPayload(p: Pick<ProposalRow, "kind" | "payload">): SpendAddition | null {
  const x = p.payload;
  if (p.kind === "create_campaign") return { dailyMinor: Number(x.dailyBudgetMinor) || 0, fromDay: (x.startDate as string | null) ?? null, toDay: (x.endDate as string | null) ?? null };
  // The daily budget sits on the campaign, between the brief's dates.
  if (p.kind === "create_campaign_set") return { dailyMinor: Number(x.dailyBudgetMinor) || 0, fromDay: (x.startDate as string | null) ?? null, toDay: (x.endDate as string | null) ?? null };
  if (p.kind === "change_budget") return x.campaignStatus === "active" ? { dailyMinor: Math.max(0, Number(x.newDailyBudgetMinor) - Number(x.currentDailyBudgetMinor)) } : null;
  if (p.kind === "resume_campaign") return { dailyMinor: ((x.targets as CampaignTarget[]) ?? []).reduce((sum, t) => sum + (t.dailyBudgetMinor ?? 0), 0) };
  if (p.kind === "create_ad_set") {
    // Under a campaign budget (CBO) the ad set has none and adds nothing: the campaign's daily budget spends, counted on its resume.
    if (x.lifetimeBudgetMinor === null || x.lifetimeBudgetMinor === undefined) return { dailyMinor: 0 };
    const days = Number(x.plannedDays) || 1;
    return { dailyMinor: Math.ceil(Number(x.lifetimeBudgetMinor) / days), fromDay: (x.startDate as string | null) ?? null, toDay: (x.endDate as string | null) ?? null };
  }
  if (NO_ADDITION_KINDS.includes(p.kind)) return null;
  throw new AdsError(`What a "${p.kind}" change adds to the month is not known, so it will not run.`, "addition_unchecked");
}

async function refuse(rt: AdsRuntime, actor: ExecuteActor, p: ProposalRow | null, code: string, message: string): Promise<never> {
  await audit(rt.ctx, rt.companyId, { actor: actorText(actor), action: "write.refused", scopeKey: p?.scope_key ?? null, subject: p?.id ?? null, detail: { code, reason: message.slice(0, 300) } });
  throw new AdsError(message, code);
}

export async function executeProposal(rt: AdsRuntime, actor: ExecuteActor, input: { proposalId: string; approvalId: string }): Promise<ExecuteResult> {
  const p = await getProposal(rt.ctx, rt.companyId, input.proposalId);
  if (!p) throw new AdsError("That proposal was not found.");
  if (p.kind === "creative_check") return refuse(rt, actor, p, "nothing_to_run", "Ad copy is only checked; there is nothing to run.");
  if (asksForActive(p)) return refuse(rt, actor, p, "not_paused", "Everything is created PAUSED; this proposal asks for another status, so it will not run. Propose it again without a status.");
  if (p.status !== "approved") return refuse(rt, actor, p, "not_approved", `This proposal is ${p.status}, not approved. Nothing runs without every sign-off recorded.`);
  if (!input.approvalId) return refuse(rt, actor, p, "no_approval", "An approval id is required on every change.");

  // 2. the approval, the other sign-offs, the review
  const approval = await getApproval(rt.ctx, rt.companyId, input.approvalId);
  if (!approval || approval.proposal_id !== p.id) return refuse(rt, actor, p, "bad_approval", "That approval id is not an approval of this proposal.");
  const delegateAgentId = await ownerDelegateAgentId(rt.ctx, rt.companyId);
  if (approval.role !== "owner" || approval.decision !== "approved" || !(approval.decided_by.startsWith("user:") || isOwnerDelegateApproval(approval, delegateAgentId))) {
    return refuse(rt, actor, p, "bad_approval", "That approval is not the owner's yes (a person, or the owner's delegate within the threshold).");
  }
  if (approval.consumed_at) return refuse(rt, actor, p, "approval_used", "That approval was already used. An approval runs one change, once; ask for a new one.");
  if (!approval.expires_at || Date.parse(approval.expires_at) <= rt.now().getTime()) return refuse(rt, actor, p, "approval_expired", "That approval is older than 72 hours. Ask the owner to approve again.");
  if (approval.content_hash !== p.content_hash) return refuse(rt, actor, p, "approval_stale", "The proposal changed after it was approved. The approval no longer covers these numbers.");

  // The delegate's approval is still valid only while the threshold still covers it, and never for a spend-raising change (PAR-6684).
  // A budget change is judged on a fresh read of the campaign's budget: a missing campaign or budget counts as spend-raising.
  if (isOwnerDelegateApproval(approval, delegateAgentId)) {
    const scope = await getScope(rt.ctx, rt.companyId, p.scope_key);
    if (!scope) return refuse(rt, actor, p, "no_scope", "That scope is gone.");
    const current = p.kind === "change_budget" ? ((await getCampaign(rt.ctx, rt.companyId, String(p.payload.accountId), String(p.payload.campaignExternalId)))?.daily_budget_minor ?? null) : undefined;
    const route = ownerRouteOf(scope, p, current);
    if (route.route === "owner_required") {
      await updateProposal(rt.ctx, rt.companyId, p.id, { impact: { ...p.impact, ownerRoute: route } });
      const why = isSpendRaising(p, current) ? "This change can raise spend, so only the owner (a person) can approve it" : "This proposal is above the owner threshold";
      return refuse(rt, actor, p, "owner_required", `${why}, so the Account Manager's approval does not cover it. The owner needs to approve it on the Ads page.`);
    }
  }

  const state = signoffState(p, await listApprovals(rt.ctx, rt.companyId, p.id), rt.now(), delegateAgentId);
  if (!state.complete) return refuse(rt, actor, p, "signoff_missing", `Still needed before this can run: ${state.missing.join(", ")} sign-off.`);
  if (!reviewStands(p)) return refuse(rt, actor, p, "review_missing", "The Reviewer's check does not stand for these numbers.");

  // 3. the switches
  const scope = await getScope(rt.ctx, rt.companyId, p.scope_key);
  if (!scope) return refuse(rt, actor, p, "no_scope", "That scope is gone.");
  if (!rt.config.writesEnabled) return refuse(rt, actor, p, "writes_off", "Changes to ads are switched off for this company in the plugin settings (Changing ads). A person switches them on there.");
  if (!scope.allow_writes) return refuse(rt, actor, p, "writes_off", "Changes to ads are switched off for this scope. A person switches them on for the scope on the Ads page (Budgets).");

  // 3b. a whole campaign: the approver may set its cap, before anything is asked of the platform
  if (p.kind === "create_campaign_set") {
    try {
      await assertApproverMaySetCap(rt, approval.decided_by);
    } catch (error) {
      if (error instanceof AdsError) return refuse(rt, actor, p, error.code, error.message);
      throw error;
    }
  }

  // 4. the accounts, connections, platforms
  const targets = await resolveTargets(rt, actor, p);

  // 5. the cap
  if (SPEND_KINDS.includes(p.kind)) {
    const sp = await scopePace(rt, scope);
    if (sp.pace.capMinor === null) return refuse(rt, actor, p, "no_cap", "This scope has no monthly budget cap, so a change that adds spend cannot be checked and will not run. A person sets the cap on the Ads page (Budgets).");
    const impact = capImpact(sp.pace, sp.today, additionFromPayload(p) ?? {}, sp.spentTodayMinor);
    if (impact.state === "exceeds" && !approval.over_cap_ack) {
      return refuse(rt, actor, p, "over_cap", `This would take the month to about ${impact.projectedAfterMinor} (minor units) against a cap of ${impact.capMinor}, and the approver did not accept that. Propose a smaller change, or ask the owner to approve it over the cap.`);
    }
  }

  // 5b. the platform caps
  try {
    await assertPlatformCapsFor(rt, p.kind, p.payload);
  } catch (error) {
    if (error instanceof AdsError) return refuse(rt, actor, p, error.code, error.message);
    throw error;
  }

  // 5c. the campaign's own hard cap, on a fresh read of its spend
  try {
    await assertCampaignCap(rt, p.kind, p.payload);
  } catch (error) {
    if (error instanceof AdsError) return refuse(rt, actor, p, error.code, error.message);
    throw error;
  }

  // 6. the numbers still match
  if (p.kind === "change_budget") {
    const campaign = await getCampaign(rt.ctx, rt.companyId, String(p.payload.accountId), String(p.payload.campaignExternalId));
    if (!campaign || campaign.daily_budget_minor !== Number(p.payload.currentDailyBudgetMinor)) {
      return refuse(rt, actor, p, "stale", "The campaign's budget is not what it was when this was proposed (somebody changed it, or it has not synced). Propose the change again against the current budget.");
    }
  }
  if (p.kind === "resume_campaign") {
    // A set may have failed, or be found not to match, after this was proposed and approved.
    try {
      await assertSetsMayResume(rt, (p.payload.targets as CampaignTarget[]) ?? []);
    } catch (error) {
      if (error instanceof AdsError) return refuse(rt, actor, p, error.code, error.message);
      throw error;
    }
    // The cap check above used the budgets seen when this was proposed; a campaign whose budget changed since (somebody raised it in the platform) would
    // switch on at a different number than the one that was checked and approved.
    for (const t of (p.payload.targets as CampaignTarget[]) ?? []) {
      const campaign = await getCampaign(rt.ctx, rt.companyId, t.accountId, t.campaignExternalId);
      if (!campaign || campaign.daily_budget_minor !== t.dailyBudgetMinor) {
        return refuse(rt, actor, p, "stale", `The budget of "${t.campaignName}" is not what it was when this was proposed (somebody changed it, or it has not synced). Propose resuming it again against the current budget.`);
      }
    }
  }
  if (p.kind === "create_campaign") {
    const dup = (await rt.ctx.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table(rt.ctx, "campaigns")} WHERE company_id = $1 AND account_id = $2 AND lower(name) = lower($3)`, [rt.companyId, String(p.payload.accountId), String(p.payload.name)]))[0];
    if (Number(dup?.n ?? 0) > 0) return refuse(rt, actor, p, "duplicate", "A campaign with that name already exists on the account. If an earlier run partly worked, check the ad platform before asking again.");
  }

  if (p.kind === "create_campaign_set") {
    try {
      await assertCampaignSetStillHolds(rt, scope, p);
    } catch (error) {
      if (error instanceof AdsError) return refuse(rt, actor, p, error.code, error.message);
      throw error;
    }
    if (!targets[0]?.provider.readCampaignSet) return refuse(rt, actor, p, "platform_unsupported", "This platform cannot read a new campaign back, so a whole campaign cannot be made on it.");
  }

  // The approval is used up, and the proposal is claimed, before the platform is asked for anything.
  if (!(await transitionProposal(rt.ctx, rt.companyId, p.id, ["approved"], "executing"))) return refuse(rt, actor, p, "busy", "This proposal is already being run.");
  if (!(await consumeApproval(rt.ctx, rt.companyId, approval.id))) {
    await transitionProposal(rt.ctx, rt.companyId, p.id, ["executing"], "approved");
    return refuse(rt, actor, p, "approval_used", "That approval was just used by another call.");
  }
  await audit(rt.ctx, rt.companyId, { actor: actorText(actor), action: "write.started", scopeKey: p.scope_key, subject: p.id, detail: { kind: p.kind, approvalId: approval.id, approvedBy: approval.decided_by } });

  const results: ExecuteResult["results"] = [];
  let capNote = "";
  const startedAt = rt.now().toISOString();
  const touched = new Map<string, AccountRow>();
  /** A token the platform no longer takes: the connection is marked, so a person signs in again. */
  const noteTokenProblem = async (account: AccountRow, error: unknown) => {
    if (!(error instanceof ProviderError) || !error.tokenInvalid) return;
    const conn = account.connection_id ? await getConnection(rt.ctx, rt.companyId, account.connection_id) : null;
    if (conn) await markNeedsReconnect(rt, conn, error.message, actor.agentId && actor.runId ? { actorRunId: actor.runId, actorAgentId: actor.agentId } : actor.userId ? { actorUserId: actor.userId } : undefined);
  };
  let set: SetExecution | null = null;
  if (p.kind === "create_campaign_set") {
    const t = targets[0]!;
    touched.set(t.account.id, t.account);
    const run = await runCampaignSet(rt, p, t, { by: actorText(actor), approvalId: approval.id, approvedBy: approval.decided_by });
    set = { ...run.execution, finishedAt: rt.now().toISOString() };
    results.push(...set.results);
    // What was made is saved before anything else is tried.
    await saveSetExecution(rt.ctx, rt.companyId, p.id, set);
    await noteTokenProblem(t.account, run.cause);
  }
  for (const t of set ? [] : targets) {
    touched.set(t.account.id, t.account);
    try {
      if (p.kind === "create_campaign") {
        const created = await t.provider.createCampaign(t.env, t.token, t.ref, {
          name: String(p.payload.name),
          objective: String(p.payload.objective),
          dailyBudgetMinor: Number(p.payload.dailyBudgetMinor),
          specialAdCategories: (p.payload.specialAdCategories as string[]) ?? [],
          ...(p.payload.app ? { app: p.payload.app as GoogleAppSettings } : {}),
          ...(p.payload.video ? { video: p.payload.video as GoogleVideoSettings } : {}),
          status: "PAUSED",
        });
        results.push({ what: `Created "${created.name}" (paused)`, ok: true, externalId: created.externalId });
        capNote = await recordProposalCap(rt, p, t.account.platform, created.externalId, approval.decided_by);
      } else if (p.kind === "change_budget") {
        await t.provider.setCampaignBudget(t.env, t.token, t.ref, String(p.payload.campaignExternalId), Number(p.payload.newDailyBudgetMinor));
        results.push({ what: `Set the daily budget of "${String(p.payload.campaignName)}" to ${Number(p.payload.newDailyBudgetMinor)} minor units`, ok: true, externalId: String(p.payload.campaignExternalId) });
      } else if (p.kind === "create_ad_set") {
        const payload = p.payload as Record<string, unknown>;
        const created = await t.provider.createAdSet(t.env, t.token, t.ref, {
          campaignExternalId: String(payload.campaignExternalId),
          name: String(payload.name),
          lifetimeBudgetMinor: payload.lifetimeBudgetMinor === null || payload.lifetimeBudgetMinor === undefined ? null : Number(payload.lifetimeBudgetMinor),
          startDate: (payload.startDate as string | null) ?? null,
          endDate: (payload.endDate as string | null) ?? null,
          optimizationGoal: String(payload.optimizationGoal),
          billingEvent: String(payload.billingEvent),
          targeting: payload.targeting as any,
          publisherPlatforms: (payload.publisherPlatforms as string[] | null) ?? undefined,
          ...(payload.placements ? { placements: payload.placements as Placement[] } : {}),
          ...(payload.promotedObject ? { promotedObject: payload.promotedObject as PromotedObject } : {}),
          status: "PAUSED",
        });
        results.push({ what: `Created "${created.name}" (paused)`, ok: true, externalId: created.externalId });
      } else if (p.kind === "create_ad_creative") {
        const payload = p.payload as Record<string, unknown>;
        const created = await t.provider.createAdCreative(t.env, t.token, t.ref, {
          name: String(payload.name),
          pageId: String(payload.pageId),
          imageHash: (payload.imageHash as string | null) ?? undefined,
          videoId: (payload.videoId as string | null) ?? undefined,
          ...(payload.verticalImageHash ? { verticalImageHash: String(payload.verticalImageHash), instagramUserId: String(payload.instagramUserId) } : {}),
          link: String(payload.link),
          headline: String(payload.headline),
          body: String(payload.body),
          ...(payload.caption ? { caption: String(payload.caption) } : {}),
          cta: String(payload.cta),
        });
        results.push({ what: `Created creative "${created.name}"`, ok: true, externalId: created.externalId });
        await saveCreativeToDrive(rt.ctx, {
          companyId: rt.companyId,
          proposalId: p.id,
          name: created.name,
          platform: t.account.platform,
          fields: { externalId: created.externalId, link: payload.link, headline: payload.headline, body: payload.body, cta: payload.cta, imageHash: payload.imageHash ?? null, videoId: payload.videoId ?? null, ...(payload.verticalImageHash ? { verticalImageHash: payload.verticalImageHash, instagramUserId: payload.instagramUserId } : {}) },
          savedAt: rt.now(),
          client: scope.client_kind && scope.client_ref ? { kind: scope.client_kind, ref: scope.client_ref } : null,
          driveSave: rt.driveSave,
        });
      } else if (p.kind === "create_ad") {
        const payload = p.payload as Record<string, unknown>;
        const created = await t.provider.createAd(t.env, t.token, t.ref, {
          name: String(payload.name),
          adSetExternalId: String(payload.adSetExternalId),
          creativeExternalId: String(payload.creativeExternalId ?? ""),
          ...(payload.videoAd ? { videoAd: payload.videoAd as GoogleVideoAd } : {}),
          status: "PAUSED",
        });
        results.push({ what: `Created "${created.name}" (paused)`, ok: true, externalId: created.externalId });
      } else if (p.kind === "create_ad_group") {
        if (t.account.platform !== "google") return refuse(rt, actor, p, "platform_unsupported", "Ad groups can only be created on Google.");
        const created = await t.provider.createAdGroup(t.env, t.token, t.ref, String(p.payload.campaignExternalId), {
          name: String(p.payload.name),
          cpcBidMinor: Number(p.payload.cpcBidMinor),
          status: "PAUSED",
        });
        results.push({ what: `Created ad group "${created.name}" (paused)`, ok: true, externalId: created.externalId });
      } else if (p.kind === "create_responsive_search_ad") {
        if (t.account.platform !== "google") return refuse(rt, actor, p, "platform_unsupported", "Responsive search ads can only be created on Google.");
        const x = p.payload;
        const created = await t.provider.createResponsiveSearchAd(t.env, t.token, t.ref, String(x.adGroupExternalId), {
          headlines: x.headlines as string[],
          descriptions: x.descriptions as string[],
          finalUrl: String(x.finalUrl),
          ...(x.path1 ? { path1: String(x.path1) } : {}),
          ...(x.path2 ? { path2: String(x.path2) } : {}),
          status: "PAUSED",
        });
        results.push({ what: `Created responsive search ad "${created.name}" (paused)`, ok: true, externalId: created.externalId });
      } else if (p.kind === "add_keywords") {
        if (t.account.platform !== "google") return refuse(rt, actor, p, "platform_unsupported", "Keywords can only be added on Google.");
        const added = await t.provider.addKeywords(t.env, t.token, t.ref, String(p.payload.adGroupExternalId), {
          keywords: (p.payload.keywords as Array<{ text: string; matchType: "exact" | "phrase" | "broad"; negative?: boolean }>) ?? [],
          status: "PAUSED",
        });
        results.push({ what: `Added ${added.added} keyword${added.added === 1 ? "" : "s"} (paused)`, ok: true, externalId: String(p.payload.adGroupExternalId) });
      } else {
        const status = p.kind === "pause_campaign" ? "paused" : "active";
        // A resume switches the campaign's paused ad sets and ads on first (they are all created PAUSED), then the campaign last: a failure
        // part-way leaves the campaign paused, so nothing delivers. The same approval covers both; under CBO the children spend only the
        // campaign's checked daily budget (PAR-20655).
        const children = status === "active" && t.provider.activateCampaignChildren ? await t.provider.activateCampaignChildren(t.env, t.token, t.ref, t.target!.campaignExternalId) : null;
        await t.provider.setCampaignStatus(t.env, t.token, t.ref, t.target!.campaignExternalId, status);
        const switched = children && (children.adSets.length || children.ads.length) ? ` with ${children.adSets.length} ad set${children.adSets.length === 1 ? "" : "s"} and ${children.ads.length} ad${children.ads.length === 1 ? "" : "s"} switched on` : "";
        results.push({ what: `${status === "paused" ? "Paused" : "Resumed"} "${t.target!.campaignName}"${switched}`, ok: true, externalId: t.target!.campaignExternalId });
      }
    } catch (error) {
      await noteTokenProblem(t.account, error);
      results.push({ what: t.target ? `${p.kind === "pause_campaign" ? "Pause" : "Resume"} "${t.target.campaignName}"` : p.kind === "create_campaign" ? `Create "${String(p.payload.name)}"` : p.kind === "create_ad_group" ? `Create ad group "${String(p.payload.name)}"` : p.kind === "add_keywords" ? "Add keywords" : p.kind === "create_responsive_search_ad" ? "Create responsive search ad" : "Change the budget", ok: false, error: errorMessage(error).slice(0, 300) });
      break;
    }
  }
  const ok = set ? set.verified : results.length > 0 && results.every((r) => r.ok) && results.length === targets.length;
  const failed = results.find((r) => !r.ok);
  const wrong = set?.mismatches.length ? `Not as approved: ${set.mismatches.join("; ")}` : failed?.error;
  await updateProposal(rt.ctx, rt.companyId, p.id, {
    status: ok ? "executed" : "failed",
    executedNow: true,
    execution: set ? { ...set } : { startedAt, finishedAt: rt.now().toISOString(), by: actorText(actor), approvalId: approval.id, results },
    error: ok ? null : wrong ?? "Not every part ran.",
  });
  // A write of our own that failed once is tried once more; the hourly sweep goes on from there. Nothing more is asked of Meta.
  if (set && !ok) await repairSetRecords(rt, p, set).catch((error) => rt.ctx.logger.error("The cap or the brief of a stopped whole campaign could not be recorded; the hourly check tries again", { proposalId: p.id, error: errorMessage(error) }));
  // A set that failed before it had a campaign gives its brief back.
  if (set && !ok) await releaseEndedBriefs(rt.ctx, rt.companyId);
  await audit(rt.ctx, rt.companyId, { actor: actorText(actor), action: ok ? "write.executed" : "write.failed", scopeKey: p.scope_key, subject: p.id, detail: { kind: p.kind, results: results.map((r) => ({ what: r.what, ok: r.ok, error: r.error })) } });
  const summary = results.map((r) => `- ${r.ok ? "Done" : "Failed"}: ${code(r.what)}${r.error ? ` (${code(r.error)})` : ""}`).join("\n");
  await note(rt.ctx, rt.companyId, p.approval_issue_id, `${ok ? "**Executed.**" : "**Did not complete.**"}\n${summary}${set && !ok ? `\n\n${setFailureText(set)}` : ""}`);
  await closeRunIssue(rt.ctx, rt.companyId, p.id, ok ? "Executed." : `Did not complete: ${wrong ? code(wrong) : "see the proposal"}. A person decides what next; nothing is retried by itself.`);
  // Look at the account again so the new campaign or status shows up (best effort: the change already happened).
  for (const account of touched.values()) await syncAccount(rt, account, { days: 1 }).catch(() => undefined);
  return {
    proposalId: p.id,
    status: ok ? "executed" : "failed",
    results,
    message: ok ? `Done. Nothing else runs by itself: a created campaign is paused until a separate approved change switches it on.${capNote}` : `Did not complete: ${wrong ?? "not every part ran"}. ${set ? setFailureText(set) : "The approval is used up; ask for a new one to try again."}`,
  };
}

/** The cap a create_campaign proposal carried, written once the campaign exists. It never fails the run: the campaign is already made. */
async function recordProposalCap(rt: AdsRuntime, p: ProposalRow, platform: string, externalCampaignId: string, approvedBy: string): Promise<string> {
  const capMinor = Number(p.payload.capMinor);
  if (!(capMinor > 0)) return "";
  try {
    const written = await writeProposalCap(rt, { platform, externalCampaignId, capMinor, approvedBy, proposalId: p.id, scopeKey: p.scope_key });
    return written ? ` The campaign cap of ${capMinor} (minor units) is recorded.` : " The campaign has no cap yet: only the owner's own approval records one. Ask the owner to set it.";
  } catch (error) {
    return ` The campaign cap could not be recorded (${errorMessage(error).slice(0, 120)}). Ask the owner to set it.`;
  }
}

interface ResolvedTarget {
  account: AccountRow;
  ref: AccountRef;
  provider: ReturnType<AdsRuntime["provider"]>;
  env: Awaited<ReturnType<typeof providerEnv>>;
  token: Awaited<ReturnType<typeof tokenFor>>;
  target?: CampaignTarget;
}

/** Every account the change touches, with its connection, platform and token: each must be able to change ads. */
async function resolveTargets(rt: AdsRuntime, actor: ExecuteActor, p: ProposalRow): Promise<ResolvedTarget[]> {
  const wanted: Array<{ accountId: string; target?: CampaignTarget }> =
    p.kind === "pause_campaign" || p.kind === "resume_campaign"
      ? ((p.payload.targets as CampaignTarget[]) ?? []).map((t) => ({ accountId: t.accountId, target: t }))
      : [{ accountId: String(p.payload.accountId) }];
  const out: ResolvedTarget[] = [];
  for (const w of wanted) {
    const account = await getAccount(rt.ctx, rt.companyId, w.accountId);
    if (!account || account.status !== "active") return refuse(rt, actor, p, "account_gone", "An ad account in this change is gone or not active.");
    if (account.scope_key !== p.scope_key) return refuse(rt, actor, p, "scope_mismatch", "An ad account in this change belongs to another scope.");
    const conn = account.connection_id ? await getConnection(rt.ctx, rt.companyId, account.connection_id) : null;
    if (!conn || (conn.status !== "connected" && conn.status !== "expiring")) return refuse(rt, actor, p, "connection_down", "The connection for this ad account needs signing in again before anything can change.");
    if (!conn.can_write) return refuse(rt, actor, p, "read_only_connection", "This connection was made read-only (it was not given the change permission). Connect with the change permission switched on in the plugin settings.");
    let env;
    try {
      env = await providerEnv(rt, conn.platform);
    } catch (error) {
      return refuse(rt, actor, p, "platform_off", errorMessage(error));
    }
    let token;
    try {
      token = await tokenFor(rt, conn);
    } catch (error) {
      return refuse(rt, actor, p, "connection_down", errorMessage(error));
    }
    out.push({ account, ref: { externalId: account.external_id, currency: account.currency, loginCustomerId: account.login_customer_id, conversionActions: account.conversion_actions }, provider: rt.provider(conn.platform), env, token, ...(w.target ? { target: w.target } : {}) });
  }
  return out;
}

