/**
 * The mode gates in the shared functions (plan PAR-9192 rev. 2, 5.2): what an agent may do on a campaign without a
 * person, checked inside `launch`, `launchCampaign`, `setStatus`, `enroll`, `declareWinner`, the draft edits and the
 * results reads, so the tool and the page action meet the same rule.
 *
 * Who is gated: an agent, and a caller nobody knows (a tool call without an agent, a page action without a signed-in
 * person). A person passes, and so does the plugin itself (`auto`) when it acts on a person's approval.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { agentMay, CAMPAIGN_MODE_LABELS, DEFAULT_CAMPAIGN_MODE, type CampaignAgentAction, type CampaignMode, type CampaignScope } from "@partnersinbiz/pib-plugin-kit";
import { actorRef, type CampaignActor } from "./activity.js";
import { customerCount } from "./approval-audience.js";
import { launchAudience } from "./audience.js";
import { isClientCampaign } from "./brands.js";
import { isColdCampaign } from "./client-exclusion.js";
import { campaignStats, enrolledContactIds, listSteps } from "./db.js";
import { CampaignError, type CampaignDraft } from "./domain.js";
import { abSuggestionFor } from "./mail.js";

export function isGatedCaller(actor: CampaignActor | null): boolean {
  return !actor || actor.kind === "agent";
}

/**
 * Cold campaigns (one built from an ICP, `icp_id`) stay out of Auto until Stage 7 (plan PAR-20807 rev 3, 5.5; W1-23,
 * B5). This guard lives here, not in the kit: nobody raises one to Auto, and a B version on it or a resume after an
 * agent's own pause is a person's step.
 */
export const COLD_AUTO_REFUSED = "A cold campaign (built from an ICP) cannot run in Auto mode yet: it stays in Safe or Off until autopilot outbound is switched on (Stage 7). Choose Safe or Off.";
const COLD_PERSON_ONLY: ReadonlySet<CampaignAgentAction> = new Set<CampaignAgentAction>(["add-running-variant", "resume-own-pause"]);

/** Refuses Auto on a cold campaign, for a person and an agent alike. Changes nothing. */
export function assertModeAllowed(campaign: Pick<CampaignDraft, "icpId">, mode: CampaignMode): void {
  if (mode === "full" && isColdCampaign(campaign)) throw new CampaignError(COLD_AUTO_REFUSED);
}

/** The mode the gates read: a cold campaign stored as Auto (older data) is gated as Safe. */
export function gateMode(campaign: Pick<CampaignDraft, "icpId" | "autopilotMode">): CampaignMode {
  const mode = campaign.autopilotMode ?? DEFAULT_CAMPAIGN_MODE;
  return mode === "full" && isColdCampaign(campaign) ? "safe" : mode;
}

/** The refusal for an agent's person-only step on a cold campaign, or null. */
export function coldPersonOnlyReason(campaign: Pick<CampaignDraft, "icpId">, action: CampaignAgentAction): string | null {
  if (!isColdCampaign(campaign) || !COLD_PERSON_ONLY.has(action)) return null;
  const what = action === "add-running-variant" ? "add a B version to a running cold campaign" : "resume a cold campaign, even after its own pause";
  return `An agent may not ${what} (built from an ICP) until autopilot outbound is switched on (Stage 7). Say so on the campaign's task; a person does it on the campaign screen.`;
}

/** Resume after the caller's own pause, or after someone else's (a person, the automatic pause, or unknown). */
export function resumeRule(campaign: Pick<CampaignDraft, "pausedBy">, actor: CampaignActor | null): CampaignAgentAction {
  return actor && campaign.pausedBy && campaign.pausedBy === actorRef(actor) ? "resume-own-pause" : "resume-other-pause";
}

/**
 * Client campaign, and whether an own campaign reaches a current client (Q7): anyone in its audience now, or already
 * enrolled, with CRM lifecycle `customer`. A read that fails counts as reaching clients, the stricter answer, for a new
 * version of a running campaign (it must never go live by itself on a doubt); for a launch it keeps the earlier answer.
 */
export async function campaignScope(ctx: PluginContext, companyId: string, campaign: CampaignDraft, onDoubt = false): Promise<CampaignScope> {
  const isClient = await isClientCampaign(ctx, companyId, campaign).catch(() => onDoubt);
  if (isClient) return { isClient, reachesClients: false };
  const reachesClients = await (async () => {
    const steps = await listSteps(ctx, campaign.id);
    const { eligible } = await launchAudience(ctx, companyId, campaign, steps, []);
    const ids = new Set(eligible.map((contact) => contact.id));
    if (campaign.status !== "draft") for (const id of await enrolledContactIds(ctx, campaign.id)) ids.add(id);
    // Unknown (a failed read) is the doubt answer below.
    const count = await customerCount(ctx, companyId, [...ids]);
    return count === null ? onDoubt : count > 0;
  })().catch(() => onDoubt);
  return { isClient, reachesClients };
}

/** Only the launch and new-version rows name the approver from the scope (person, or the owner); the others do not read it. */
async function scopeFor(ctx: PluginContext, companyId: string, campaign: CampaignDraft, action: CampaignAgentAction): Promise<CampaignScope> {
  if (action === "first-launch") return campaignScope(ctx, companyId, campaign);
  if (action === "add-running-variant") return campaignScope(ctx, companyId, campaign, true);
  return { isClient: await isClientCampaign(ctx, companyId, campaign).catch(() => false), reachesClients: false };
}

/**
 * Refuses an agent (or an unknown caller) what the campaign's mode does not allow, with the sentence that tells it to
 * ask a person on the campaign's task. A "yes" with a condition checks the condition here. Changes nothing.
 */
export async function assertAgentMay(
  ctx: PluginContext,
  companyId: string,
  campaign: CampaignDraft,
  actor: CampaignActor | null,
  action: CampaignAgentAction,
  detail: { winner?: "a" | "b" } = {},
): Promise<void> {
  if (!isGatedCaller(actor)) return;
  const cold = coldPersonOnlyReason(campaign, action);
  if (cold) throw new CampaignError(actor ? cold : `${cold} (The caller is not known, so it counts as an agent.)`);
  const mode = gateMode(campaign);
  const decision = agentMay(mode, action, await scopeFor(ctx, companyId, campaign, action));
  if (!decision.allowed) throw new CampaignError(actor ? decision.reason : `${decision.reason} (The caller is not known, so it counts as an agent.)`);
  if (decision.condition === "significance") {
    // The existing rule (suggest-ab-winner): a clear verdict, and the agent picks the version it names.
    const suggestion = await abSuggestionFor(ctx, campaign.id);
    if (!suggestion.suggestion || suggestion.suggestion !== detail.winner) {
      throw new CampaignError(
        `In ${CAMPAIGN_MODE_LABELS[mode]} mode an agent picks the A/B winner only when suggest-ab-winner names that version; now: ${suggestion.reason} Wait for more sends, or a person picks it on the campaign screen.`,
      );
    }
  }
  if (decision.condition === "variant-limits") {
    // Q2's limits (the mechanical check, the Reviewer's pass) run in change-proposals.ts: `addRunningVariant` sends an
    // agent there. Any other path that names this action is refused, so nothing goes live by itself around them.
    throw new CampaignError(
      `In ${CAMPAIGN_MODE_LABELS[mode]} mode an agent's B version on a running campaign goes through the mechanical check and the Reviewer's pass: use create-ab-variant.`,
    );
  }
  if (decision.condition === "all-enrollments-finished") {
    const { running } = await campaignStats(ctx, campaign.id);
    if (running > 0) {
      throw new CampaignError(
        `In ${CAMPAIGN_MODE_LABELS[mode]} mode an agent completes a campaign only when every enrollment is finished; ${running} still running. Wait, or say so on the campaign's task and a person completes it on the campaign screen.`,
      );
    }
  }
}
