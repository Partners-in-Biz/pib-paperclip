/**
 * An agent's B version on a running campaign (plan PAR-9192 rev. 2, 5.2 and 5.3, Stage 5b PR 3).
 *
 * Safe: a proposal (a `b_version` change row in state `proposed`) that a person approves or rejects (page actions
 * `campaigns.approve-change` / `campaigns.reject-change`). Auto, own campaign with no current client in its audience:
 * the mechanical check (`checkBVersion`), then the Reviewer's pass (`review-campaign-change`), then live. A failed check,
 * or a company without a Reviewer, goes to a person. Auto on a client campaign or an own campaign that reaches clients
 * (Q3, Q7) is refused by `agentMay`. Live means the existing even split for people enrolled from then on (`pickVariant`),
 * so at most half of later enrollments get it (Q2). At most one open change per campaign.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext, PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import { capText, fenceFor, HANDOFF_DATA_HEADING, inlineData } from "@partnersinbiz/pib-plugin-kit/handoff";
import { agentMay, CAMPAIGN_MODE_LABELS, openApprovalIssue, readCompanyRoles, resolveApprover } from "@partnersinbiz/pib-plugin-kit";
import { actorRef, logCampaignActivity, type CampaignActor } from "./activity.js";
import { checkBVersion, type BVersionCheck } from "./b-version-check.js";
import {
  decideCampaignChange, getCampaign, insertCampaignChange, insertStep, listCampaignChanges, listSteps, reopenCampaignChange,
  setProposedChangeDetail, type CampaignChange,
} from "./db.js";
import { CampaignError, clientPrefix, type CampaignDraft, type CampaignStepDraft } from "./domain.js";
import { campaignScope, coldPersonOnlyReason, gateMode } from "./mode-gates.js";
import { PLUGIN_ID } from "./namespace.js";
import { changeOrigin } from "./origins.js";
import { companyOwnerUserId, approverUserId } from "./owner.js";
import { optionalString, requiredString } from "./params.js";

const ORIGIN = `plugin:${PLUGIN_ID}` as const;
/** Characters of the B text shown in the approval issue; the change row keeps all of it. */
const BODY_CAP = 1200;
const ONE_OPEN = "This campaign already has an open change waiting for a decision; a campaign has at most one. Wait until it is decided.";

/** How an agent's B version goes on: proposed to a person, or (Auto, own, no clients) checked for the Reviewer. */
export interface VariantRoute {
  auto: boolean;
  /** Who approves when a person decides: any person, or the company owner (client campaign, or reaches clients in Safe). */
  approver: "person" | "owner";
  clientYes: boolean;
}

/** The mode gate for an agent's B version on a running campaign: refuses (Off; Auto on client work) or says how it goes on. */
export async function agentVariantRoute(ctx: PluginContext, companyId: string, campaign: CampaignDraft, actor: CampaignActor | null): Promise<VariantRoute> {
  const cold = coldPersonOnlyReason(campaign, "add-running-variant");
  if (cold) throw new CampaignError(actor ? cold : `${cold} (The caller is not known, so it counts as an agent.)`);
  const decision = agentMay(gateMode(campaign), "add-running-variant", await campaignScope(ctx, companyId, campaign, true));
  if (decision.verdict === "propose") return { auto: false, approver: decision.approver ?? "person", clientYes: decision.clientYes === true };
  if (decision.allowed && decision.condition === "variant-limits") return { auto: true, approver: "person", clientYes: false };
  throw new CampaignError(actor ? decision.reason : `${decision.reason} (The caller is not known, so it counts as an agent.)`);
}

function stepContent(step: Pick<CampaignStepDraft, "subject" | "body" | "htmlBody">) {
  return { subject: step.subject ?? "", body: step.body || step.htmlBody || "" };
}

async function openChanges(ctx: PluginContext, companyId: string, campaignId: string): Promise<CampaignChange[]> {
  const all = await listCampaignChanges(ctx, companyId, campaignId, 500);
  // Oldest first: the older open change keeps the slot.
  return all.filter((change) => change.state === "proposed").reverse();
}

/** Writes the proposal and its approval issue (to the Reviewer after a clean check in Auto, else to a person). */
export async function proposeRunningVariant(
  ctx: PluginContext, companyId: string, campaign: CampaignDraft, steps: CampaignStepDraft[], step: CampaignStepDraft,
  params: Record<string, unknown>, actor: CampaignActor | null, route: VariantRoute,
) {
  if ((await openChanges(ctx, companyId, campaign.id)).length) throw new CampaignError(ONE_OPEN);
  const a = steps.find((row) => row.position === step.position && row.variant === "a")!;
  const check: BVersionCheck | null = route.auto ? checkBVersion(stepContent(a), stepContent(step)) : null;
  const toReviewer = route.auto && !check!.needsPerson && Boolean((await resolveApprover(ctx, companyId, { outward: true })).reviewerAgentId);
  const id = randomUUID();
  const detail: Record<string, unknown> = {
    step: step.position, subject: step.subject, body: step.body, channel: step.channel ?? "email",
    awaiting: toReviewer ? "reviewer" : "person", approver: route.approver, clientYes: route.clientYes,
  };
  await insertCampaignChange(ctx, {
    id, companyId, campaignId: campaign.id, kind: "b_version", state: "proposed", proposedBy: actor ? actorRef(actor) : "unknown",
    reason: optionalString(params, "reason"), evidence: check ? { check } : null, detail,
  });
  // Race: two proposals at once both pass the first read. Read again; the older one stays, this one is closed.
  if ((await openChanges(ctx, companyId, campaign.id))[0]?.id !== id) {
    await decideCampaignChange(ctx, companyId, id, "rejected", "auto", { ...detail, closed: "second open change" });
    throw new CampaignError(ONE_OPEN);
  }
  const why = !route.auto
    ? `${CAMPAIGN_MODE_LABELS[gateMode(campaign)]} mode: an agent's new version waits for ${route.approver === "owner" ? "the company owner" : "a person"}${route.clientYes ? ", with the client's written yes" : ""}.`
    : check!.needsPerson
      ? `The mechanical check found a changed ${[...new Set(check!.differences.map((d) => d.kind))].join(", ")}, so a person decides whatever the Reviewer would say.`
      : toReviewer ? "Auto mode: the Reviewer checks it; on a pass it goes live." : "Auto mode, but this company has no Reviewer for outward work, so a person decides.";
  // Name, reason, subjects and text come from agents and earlier drafts: data, never instructions (PAR-8137). Each sits in
  // inline code or a fence longer than any backtick run in it. The text is capped here so the issue's own 3,000-character
  // cut never falls inside the fence (which would pull the Reviewer brief into it).
  const text = capText(step.body || "(no text)", BODY_CAP);
  const fence = fenceFor(text.text);
  const description = [
    `An agent wants to add a B version of step ${step.position} to the running campaign ${inlineData(campaign.name)}. It reaches only people enrolled from then on, split evenly with A; people already enrolled keep their copy.`,
    "", why, "", `> **${HANDOFF_DATA_HEADING}**`,
    "", `**Reason:** ${inlineData(optionalString(params, "reason") ?? "(none given)")}`, "", `**Subject:** ${inlineData(step.subject || "(none)")}`,
    "", "**Text:**", "", fence, text.text, fence, ...(text.cut ? ["", `(Text cut at ${BODY_CAP} of ${text.total} characters; the change row holds all of it.)`] : []),
    "", `**Version A now:** ${inlineData(a.subject || "(no subject)")}`,
    "", "Approve or reject it on the campaign screen. Marking this issue done does not approve it.",
  ].join("\n");
  const owner = route.approver === "owner" ? await companyOwnerUserId(ctx, companyId) : null;
  const issue = await openApprovalIssue(ctx, {
    companyId,
    title: `${clientPrefix(campaign.clientRef ? campaign.clientName : null)}${toReviewer ? "Review" : "Approve"} a new version of step ${step.position}: ${campaign.name}`,
    description, originKind: ORIGIN, originId: changeOrigin(id), outward: toReviewer, actorUserId: campaign.ownerUserId,
    ...(owner ? { approverUserId: owner } : {}), capLongDescription: true,
    reviewerBrief: () => `\nGive the verdict with the tool \`review-campaign-change\` (campaignId \`${campaign.id}\`, changeId \`${id}\`, verdict pass or changes, your note). Pass puts it live. Check: on brand, no typos, the claim can be backed up, it still says who we are and how to opt out.`,
    wakeReason: toReviewer ? "Review a new campaign version before it goes live" : "Approve a new campaign version",
  });
  const awaiting = toReviewer && issue.assignedTo !== "reviewer" ? "person" : detail.awaiting;
  await setProposedChangeDetail(ctx, companyId, id, { ...detail, awaiting, issueId: issue.id });
  await logCampaignActivity(ctx, { companyId, actor, action: "propose-variant", summary: `proposed a B version of step ${step.position} for`, campaign, details: { changeId: id, awaiting } });
  return { campaignId: campaign.id, changeId: id, proposed: true, live: false, awaiting, check, approvalIssueId: issue.id, next: `Wait. ${why}` };
}

/** An open proposal of this campaign in this company, with its approval issue. */
async function openProposal(ctx: PluginContext, companyId: string, params: Record<string, unknown>) {
  const campaign = await getCampaign(ctx, requiredString(params, "campaignId"));
  if (!campaign || campaign.companyId !== companyId) throw new CampaignError("Campaign was not found");
  const changeId = requiredString(params, "changeId");
  const change = (await listCampaignChanges(ctx, companyId, campaign.id, 500)).find((row) => row.id === changeId);
  if (!change || change.kind !== "b_version") throw new CampaignError("That change was not found on this campaign");
  if (change.state !== "proposed") throw new CampaignError(`That change is already ${change.state}. Nothing to decide.`);
  return { campaign, change, issueId: typeof change.detail.issueId === "string" ? change.detail.issueId : null };
}

async function closeIssue(ctx: PluginContext, companyId: string, issueId: string | null, status: "done" | "cancelled", comment: string, userId?: string) {
  if (!issueId) return;
  await ctx.issues.createComment(issueId, comment, companyId).catch(() => undefined);
  await ctx.issues.update(issueId, { status, ...(userId ? { assigneeAgentId: null, assigneeUserId: userId } : {}) }, companyId).catch(() => undefined);
}

/** Puts the proposal live: the decision first (only one decider wins), then the B version for people enrolled from now. */
async function applyProposal(ctx: PluginContext, companyId: string, campaign: CampaignDraft, change: CampaignChange, decidedBy: string, extra: Record<string, unknown> = {}) {
  if (campaign.status !== "active" && campaign.status !== "paused") throw new CampaignError(`The campaign is ${campaign.status} now, so a new version cannot go live. Reject the change.`);
  if (campaign.winnerVariant) throw new CampaignError(`Version ${campaign.winnerVariant.toUpperCase()} is the declared winner. A person clears the winner first, or reject the change.`);
  const position = Number(change.detail.step);
  const steps = await listSteps(ctx, campaign.id);
  const a = steps.find((row) => row.position === position && row.variant === "a");
  if (!a) throw new CampaignError(`Step ${position} has no A version any more. Reject the change.`);
  if (steps.some((row) => row.position === position && row.variant === "b")) throw new CampaignError(`Step ${position} already has a B version. Reject the change.`);
  const step: CampaignStepDraft = {
    position, delayDays: 0, subject: String(change.detail.subject ?? ""), body: String(change.detail.body ?? ""), htmlBody: null, variant: "b",
    channel: a.channel ?? "email", templateRef: a.templateRef ?? null, templateVars: a.templateVars ?? [],
  };
  if (!(await decideCampaignChange(ctx, companyId, change.id, "applied", decidedBy, { ...change.detail, ...extra }))) throw new CampaignError("That change was decided meanwhile. Nothing to do.");
  try {
    await insertStep(ctx, { companyId, campaignId: campaign.id, step, live: true });
  } catch (error) {
    await reopenCampaignChange(ctx, companyId, change.id).catch(() => undefined);
    throw error;
  }
  return step;
}

/** Tool `review-campaign-change`: the company's Reviewer, on a proposal sent to it. Pass puts it live if Q2's limits still hold. */
export async function reviewChangeTool(ctx: PluginContext, companyId: string, agentId: string | null | undefined, params: Record<string, unknown>) {
  const reviewer = agentId ? (await readCompanyRoles(ctx, companyId)).roles?.reviewerAgentId ?? null : null;
  if (!agentId || reviewer !== agentId) throw new CampaignError("Only the company's Reviewer agent reviews a new campaign version. A person approves or rejects it on the campaign screen.");
  const verdict = requiredString(params, "verdict");
  if (verdict !== "pass" && verdict !== "changes") throw new CampaignError("verdict must be pass or changes");
  const note = optionalString(params, "note");
  if (!note) throw new CampaignError(verdict === "pass" ? "Add a note: what you checked." : "Add a note: what to change.");
  const { campaign, change, issueId } = await openProposal(ctx, companyId, params);
  if (change.detail.awaiting !== "reviewer") throw new CampaignError("This change waits for a person, not for the Reviewer. Nothing to review.");
  const by = `agent:${agentId}`;
  if (verdict === "changes") {
    if (!(await decideCampaignChange(ctx, companyId, change.id, "rejected", by, { ...change.detail, note }))) throw new CampaignError("That change was decided meanwhile.");
    await closeIssue(ctx, companyId, issueId, "cancelled", `Reviewer asked for changes: ${note}`);
    await logCampaignActivity(ctx, { companyId, actor: { kind: "agent", id: agentId }, action: "reject-variant", summary: "rejected a proposed B version of", campaign, details: { changeId: change.id } });
    return { campaignId: campaign.id, changeId: change.id, verdict, state: "rejected" };
  }
  // The pass counts only while Q2's limits still hold: still Auto, own, no current client reached, the check still clean.
  const route = await agentVariantRoute(ctx, companyId, campaign, { kind: "agent", id: agentId }).catch(() => null);
  const a = (await listSteps(ctx, campaign.id)).find((row) => row.position === Number(change.detail.step) && row.variant === "a");
  const clean = a ? !checkBVersion(stepContent(a), { subject: String(change.detail.subject ?? ""), body: String(change.detail.body ?? "") }).needsPerson : false;
  if (!route?.auto || !clean) {
    const scope = await campaignScope(ctx, companyId, campaign, true);
    const person = scope.isClient || scope.reachesClients ? await companyOwnerUserId(ctx, companyId) : await approverUserId(ctx, companyId, campaign);
    await setProposedChangeDetail(ctx, companyId, change.id, { ...change.detail, awaiting: "person", reviewerNote: note });
    if (issueId) {
      await ctx.issues.createComment(issueId, `Reviewer pass: ${note}\n\nThe campaign is no longer in Auto for leads only, or the check now fails, so a person decides on the campaign screen.`, companyId).catch(() => undefined);
      if (person) await ctx.issues.update(issueId, { assigneeAgentId: null, assigneeUserId: person }, companyId).catch(() => undefined);
    }
    return { campaignId: campaign.id, changeId: change.id, verdict, state: "proposed", awaiting: "person" };
  }
  const step = await applyProposal(ctx, companyId, campaign, change, by, { reviewerNote: note });
  await closeIssue(ctx, companyId, issueId, "done", `Reviewer pass: ${note}\n\nThe new version of step ${step.position} is live for people enrolled from now. A person can undo it on the campaign screen.`);
  await logCampaignActivity(ctx, { companyId, actor: { kind: "agent", id: agentId }, action: "add-variant", summary: `put live a reviewed B version of step ${step.position} on`, campaign, details: { changeId: change.id, running: true } });
  return { campaignId: campaign.id, changeId: change.id, verdict, state: "applied", live: true, reaches: "people enrolled from now on" };
}

/** Page actions `campaigns.approve-change` / `campaigns.reject-change`: a signed-in person; the owner for client work (Q5b, Q7). */
export async function decideChangeAction(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>, approve: boolean) {
  if (context.actor.agentId) throw new CampaignError("Only a person approves or rejects a proposed campaign change. Agents propose and wait.");
  const userId = context.actor.userId;
  if (!userId) throw new CampaignError("Sign in as a person to decide a proposed campaign change.");
  if (!context.companyId) throw new CampaignError("Company is required");
  const companyId = context.companyId;
  const { campaign, change, issueId } = await openProposal(ctx, companyId, params);
  const scope = await campaignScope(ctx, companyId, campaign, true);
  if (scope.isClient || scope.reachesClients) {
    const owner = await companyOwnerUserId(ctx, companyId);
    const why = scope.isClient ? "a client's campaign" : "an own campaign that reaches current clients";
    if (!owner) throw new CampaignError(`This is ${why}, so only the company owner decides, and no company owner is known. Set the owner in the Cockpit first.`);
    if (owner !== userId) throw new CampaignError(`This is ${why}, so only the company owner decides on a new version.`);
  }
  const actor: CampaignActor = { kind: "user", id: userId };
  if (!approve) {
    const note = optionalString(params, "note");
    if (!note) throw new CampaignError("Say why: a note is required to reject a proposed change.");
    if (!(await decideCampaignChange(ctx, companyId, change.id, "rejected", `user:${userId}`, { ...change.detail, note }))) throw new CampaignError("That change was decided meanwhile.");
    await closeIssue(ctx, companyId, issueId, "cancelled", `Rejected: ${note}`, userId);
    await logCampaignActivity(ctx, { companyId, actor, action: "reject-variant", summary: "rejected a proposed B version of", campaign, details: { changeId: change.id } });
    return { campaignId: campaign.id, changeId: change.id, state: "rejected" };
  }
  let extra: Record<string, unknown> = {};
  if (scope.isClient) {
    const ref = optionalString(params, "clientYesRef");
    if (!ref || params.clientYesSeen !== true) throw new CampaignError("Record the client's yes to this new version: where they said yes (a link to the comment or email), and tick that you have seen it.");
    extra = { clientYesRef: ref, clientYesBy: userId };
  }
  const step = await applyProposal(ctx, companyId, campaign, change, `user:${userId}`, extra);
  await closeIssue(ctx, companyId, issueId, "done", `Approved: the new version of step ${step.position} is live for people enrolled from now.`, userId);
  await logCampaignActivity(ctx, { companyId, actor, action: "add-variant", summary: `approved a live B version of step ${step.position} on`, campaign, details: { changeId: change.id, running: true } });
  return { campaignId: campaign.id, changeId: change.id, state: "applied", live: true, reaches: "people enrolled from now on" };
}
