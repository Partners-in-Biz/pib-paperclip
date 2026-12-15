/**
 * One record of changes per campaign (plan PAR-9192 rev. 2, 5.3, Stage 5a; table `campaign_changes`, migration 023).
 * Pause, resume, complete, a mode change and a declared winner each write one applied row; Stage 5b adds B versions and
 * proposals. `campaigns.changes` reads a campaign's list for the Stage 6 timeline.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { actorRef, type CampaignActor } from "./activity.js";
import { getCampaign, insertCampaignChange, listCampaignChanges, type CampaignChangeKind } from "./db.js";
import { CampaignError } from "./domain.js";
import { integer, requiredString } from "./params.js";

export interface ChangeRecord {
  companyId: string;
  campaignId: string;
  kind: CampaignChangeKind;
  actor: CampaignActor | null;
  reason?: unknown;
  evidence?: Record<string, unknown> | null;
  detail?: Record<string, unknown>;
  /** Default applied. The undo of a B version writes its own row as undone (Stage 5b). */
  state?: "applied" | "undone";
}

/**
 * Writes one applied (or undone) change row. Never throws: a pause or a lowered mode must not look failed because the record could
 * not be written, so a failure is logged and reported as `null`.
 */
export async function recordCampaignChange(ctx: PluginContext, change: ChangeRecord): Promise<string | null> {
  try {
    return await insertCampaignChange(ctx, {
      companyId: change.companyId,
      campaignId: change.campaignId,
      kind: change.kind,
      state: change.state ?? "applied",
      proposedBy: change.actor ? actorRef(change.actor) : "unknown",
      reason: typeof change.reason === "string" ? change.reason : null,
      evidence: change.evidence ?? null,
      detail: change.detail ?? {},
    });
  } catch (error) {
    ctx.logger.warn("Could not write the campaign change row", { campaignId: change.campaignId, kind: change.kind, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** `campaigns.changes`: one campaign's changes, newest first. Another company's campaign reads as not found. */
export async function campaignChangesAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>) {
  const campaignId = requiredString(params, "campaignId");
  const campaign = await getCampaign(ctx, campaignId);
  if (!campaign || campaign.companyId !== companyId) throw new CampaignError("Campaign was not found");
  const changes = await listCampaignChanges(ctx, companyId, campaign.id, params.limit == null ? 100 : integer(params.limit, "limit"));
  return { campaignId: campaign.id, changes };
}
