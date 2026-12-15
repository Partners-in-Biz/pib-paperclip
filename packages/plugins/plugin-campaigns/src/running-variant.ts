/**
 * A B version on a running campaign, and its undo (plan PAR-9192 rev. 2, section 4 C2 and 5.3, Stage 5b).
 *
 * A B version added while the campaign runs reaches only people enrolled from then on: the step carries `live_from`
 * and `stepFor` gives it only to an enrollment that started after it (`bVersionReaches`). The undo sets `retired_at`:
 * new people get A again, people already on B finish on B. A declared winner can be cleared. Each writes a change row.
 * One B version per step, also after an undo, so every other reader still finds at most one B row per step.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { logCampaignActivity, type CampaignActor } from "./activity.js";
import { agentVariantRoute, proposeRunningVariant } from "./change-proposals.js";
import { recordCampaignChange } from "./changes.js";
import { insertStep, listCampaignChanges, listSteps, markChangeUndone, retireRunningBVersion, saveCampaign } from "./db.js";
import { assertCanDeclareWinner, CampaignError, stepChannel, type CampaignDraft, type CampaignStepDraft } from "./domain.js";
import { assertAgentMay, isGatedCaller } from "./mode-gates.js";
import { integer, optionalString, requiredString } from "./params.js";

/** A campaign that is sending or may send again: a B version on it is live. */
export function isRunning(campaign: Pick<CampaignDraft, "status">): boolean {
  return campaign.status === "active" || campaign.status === "paused";
}

/** The B version of step `position` from a tool's subject and body, on the same channel as its A version. */
export function bVersionStep(steps: CampaignStepDraft[], position: number, params: Record<string, unknown>): CampaignStepDraft {
  const original = steps.find((step) => step.position === position && step.variant === "a");
  if (!original) throw new CampaignError("There is no A variant at that position");
  if (steps.some((step) => step.position === position && step.variant === "b")) {
    throw new CampaignError(
      steps.some((step) => step.position === position && step.variant === "b" && step.retiredAt)
        ? `Step ${position} had a B version that was undone; a step gets one B version. Test another step, or make a new campaign.`
        : "A B variant already exists at that position",
    );
  }
  const channel = stepChannel(original);
  const body = optionalString(params, "body") ?? "";
  if (channel !== "email" && !body) throw new CampaignError("An SMS or WhatsApp step needs body text.");
  return {
    position,
    delayDays: 0,
    subject: channel === "email" ? requiredString(params, "subject") : optionalString(params, "subject") ?? "",
    body,
    htmlBody: null,
    variant: "b",
    channel,
    templateRef: original.templateRef ?? null,
    templateVars: original.templateVars ?? [],
  };
}

/** `create-ab-variant` on an active or paused campaign: live for people enrolled from now; people already enrolled keep their copy. */
export async function addRunningVariant(ctx: PluginContext, companyId: string, campaign: CampaignDraft, params: Record<string, unknown>, actor: CampaignActor | null) {
  if (!isRunning(campaign)) throw new CampaignError("A B version is added to a draft, or to an active or paused campaign");
  // An agent (or an unknown caller) never puts it live here: refused, or a proposal (PAR-9254, change-proposals.ts).
  const route = isGatedCaller(actor) ? await agentVariantRoute(ctx, companyId, campaign, actor) : null;
  if (campaign.winnerVariant) {
    throw new CampaignError(`Version ${campaign.winnerVariant.toUpperCase()} is the declared winner, so new people get only it. A person clears the winner first (clear-ab-winner), then add the B version.`);
  }
  const position = integer(params.position, "position");
  const steps = await listSteps(ctx, campaign.id);
  const step = bVersionStep(steps, position, params);
  if (route) return proposeRunningVariant(ctx, companyId, campaign, steps, step, params, actor, route);
  await insertStep(ctx, { companyId, campaignId: campaign.id, step, live: true });
  await logCampaignActivity(ctx, { companyId, actor, action: "add-variant", summary: `added a live B version of step ${position} to`, campaign, details: { position, running: true } });
  const changeId = await recordCampaignChange(ctx, { companyId, campaignId: campaign.id, kind: "b_version", actor, reason: params.reason, detail: { step: position, subject: step.subject } });
  return { campaignId: campaign.id, step, live: true, reaches: "people enrolled from now on", changeId };
}

/**
 * `undo-ab-variant`: removes a B version added while the campaign ran. New people get A again at that step; people
 * already on B finish on B. Anyone may, in every mode: it only narrows what is sent, like a pause. No time window.
 */
export async function undoRunningVariant(ctx: PluginContext, companyId: string, campaign: CampaignDraft, params: Record<string, unknown>, actor: CampaignActor | null) {
  if (!isRunning(campaign)) throw new CampaignError("Only an active or paused campaign's B version can be undone");
  await assertAgentMay(ctx, companyId, campaign, actor, "stop");
  const position = integer(params.position, "position");
  if (!(await retireRunningBVersion(ctx, companyId, campaign.id, position))) {
    throw new CampaignError(`Step ${position} has no live B version added while the campaign ran. A B version from the approved draft stays; a person declares a winner instead.`);
  }
  const added = (await listCampaignChanges(ctx, companyId, campaign.id, 500).catch(() => []))
    .find((change) => change.kind === "b_version" && change.state === "applied" && change.detail.step === position);
  if (added) await markChangeUndone(ctx, companyId, added.id).catch(() => false);
  await logCampaignActivity(ctx, { companyId, actor, action: "undo-variant", summary: `undid the live B version of step ${position} on`, campaign, details: { position, changeId: added?.id ?? null } });
  const changeId = await recordCampaignChange(ctx, { companyId, campaignId: campaign.id, kind: "b_version", state: "undone", actor, reason: params.reason, detail: { step: position, undoes: added?.id ?? null } });
  return { campaignId: campaign.id, position, undone: true, newPeople: "a", peopleOnB: "finish on B", changeId };
}

/** `clear-ab-winner`: new people are split between A and B again. A person's call in every mode. */
export async function clearWinner(ctx: PluginContext, companyId: string, campaign: CampaignDraft, params: Record<string, unknown>, actor: CampaignActor | null) {
  assertCanDeclareWinner(campaign.status);
  if (isGatedCaller(actor)) throw new CampaignError(`A person clears the A/B winner on the campaign screen; an agent may not, in any mode.${actor ? "" : " (The caller is not known, so it counts as an agent.)"}`);
  const before = campaign.winnerVariant ?? null;
  if (!before) throw new CampaignError("This campaign has no declared winner");
  campaign.winnerVariant = null;
  await saveCampaign(ctx, campaign);
  await logCampaignActivity(ctx, { companyId, actor, action: "clear-winner", summary: `cleared the A/B winner (was ${before.toUpperCase()}) of`, campaign, details: { before } });
  const changeId = await recordCampaignChange(ctx, { companyId, campaignId: campaign.id, kind: "winner", actor, reason: params.reason, detail: { winner: null, before } });
  return { campaignId: campaign.id, winner: null, before, changeId };
}
