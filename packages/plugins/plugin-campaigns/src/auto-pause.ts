/**
 * Automatic pause (plan PAR-9192 rev. 2, 5.3, Stage 5a; thresholds from Peet's Q6 answer, in Preferences).
 *
 * Two measures, each only after the minimum number of sends:
 * - per campaign since its launch;
 * - per sender key over the last 7 days, across every campaign of that sender.
 * A rate is hard bounces (a bounce event marked `bounceKind = soft` is not one), complaints or opt-outs (each counted
 * once per enrollment) divided by sends in the same window,
 * read from the same step events as `campaign-step-analytics`. A rate above its threshold trips.
 *
 * The check runs when a bounce, complaint or opt-out is recorded (a late webhook still trips it) and before each send
 * batch. A campaign trip pauses that campaign; a sender trip pauses every active campaign of that sender. Each pause sets
 * `paused_by = auto`, writes a change row and an activity entry, and shows in "Waiting on you" (cockpit). Resuming it is
 * `resume-other-pause`: a person's, in every mode.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { logCampaignActivity, type CampaignActor } from "./activity.js";
import { recordCampaignChange } from "./changes.js";
import { enrollmentById, getCampaign, insertStepEventOnce } from "./db.js";
import { campaignSenderKey, type CampaignDraft } from "./domain.js";
import { readCampaignPreferences } from "./preferences.js";

const AUTO: CampaignActor = { kind: "auto" };
const SENDER_WINDOW_DAYS = 7;

/** Thresholds in hundredths of a percent (500 = 5%). */
export interface AutoPauseThresholds {
  minSends: number;
  hardBounceBp: number;
  complaintBp: number;
  optOutBp: number;
}

/** Q6 defaults: hard bounces 5%, complaints 0.3%, opt-outs 2%, after 50 sends. */
export const DEFAULT_AUTO_PAUSE: AutoPauseThresholds = { minSends: 50, hardBounceBp: 500, complaintBp: 30, optOutBp: 200 };

export interface NegativeCounts {
  sent: number;
  hardBounces: number;
  complaints: number;
  optOuts: number;
}

export interface Breach {
  measure: "hard_bounces" | "complaints" | "opt_outs";
  count: number;
  sent: number;
  /** Basis points (hundredths of a percent). */
  rateBp: number;
  thresholdBp: number;
}

const LABEL: Record<Breach["measure"], string> = { hard_bounces: "hard bounces", complaints: "complaints", opt_outs: "opt-outs" };

function pct(bp: number): string {
  return `${Math.round(bp) / 100}%`;
}

/** The measures above their threshold; none before `minSends` sends. Pure. */
export function breaches(counts: NegativeCounts, t: AutoPauseThresholds): Breach[] {
  if (counts.sent < t.minSends || counts.sent <= 0) return [];
  const out: Breach[] = [];
  const rows: Array<[Breach["measure"], number, number]> = [
    ["hard_bounces", counts.hardBounces, t.hardBounceBp],
    ["complaints", counts.complaints, t.complaintBp],
    ["opt_outs", counts.optOuts, t.optOutBp],
  ];
  for (const [measure, count, thresholdBp] of rows) {
    const rateBp = (count / counts.sent) * 10_000;
    if (rateBp > thresholdBp) out.push({ measure, count, sent: counts.sent, rateBp: Math.round(rateBp * 100) / 100, thresholdBp });
  }
  return out;
}

export function breachSentence(scope: string, list: Breach[]): string {
  const parts = list.map((b) => `${LABEL[b.measure]} ${b.count} of ${b.sent} sends (${pct(b.rateBp)}, limit ${pct(b.thresholdBp)})`);
  return `Paused automatically: ${scope}: ${parts.join("; ")}. Only a person can resume it.`;
}

export async function autoPauseThresholds(ctx: PluginContext, companyId: string): Promise<AutoPauseThresholds> {
  try {
    const v = await readCampaignPreferences(ctx, companyId);
    const num = (key: string, fallback: number) => (typeof v[key] === "number" ? (v[key] as number) : fallback);
    return {
      minSends: num("autoPauseMinSends", DEFAULT_AUTO_PAUSE.minSends),
      hardBounceBp: num("autoPauseHardBounceBp", DEFAULT_AUTO_PAUSE.hardBounceBp),
      complaintBp: num("autoPauseComplaintBp", DEFAULT_AUTO_PAUSE.complaintBp),
      optOutBp: num("autoPauseOptOutBp", DEFAULT_AUTO_PAUSE.optOutBp),
    };
  } catch {
    return DEFAULT_AUTO_PAUSE;
  }
}

function t(ctx: PluginContext, name: string): string {
  const ns = ctx.db.namespace;
  if (!/^plugin_[a-z0-9_]+$/.test(ns) || !/^[a-z_]+$/.test(name)) throw new Error("Unsafe identifier");
  return `${ns}.${name}`;
}

/** The sender key in SQL, as `senderKeyOf` computes it. */
const SENDER_SQL = `CASE WHEN coalesce(btrim(client_ref), '') = '' THEN 'own' WHEN client_kind = 'contact' THEN 'contact:' || btrim(client_ref) ELSE 'company:' || btrim(client_ref) END`;

async function countEvents(ctx: PluginContext, companyId: string, campaignFilter: string, filterParam: string, since: string | null): Promise<NegativeCounts> {
  const rows = await ctx.db.query<{ sent: string | number; hard: string | number; complaints: string | number; optouts: string | number }>(
    `SELECT count(*) FILTER (WHERE event_type = 'sent') AS sent,
            count(DISTINCT enrollment_id) FILTER (WHERE event_type = 'bounce' AND coalesce(meta ->> 'bounceKind', '') <> 'soft') AS hard,
            count(DISTINCT enrollment_id) FILTER (WHERE event_type = 'complaint') AS complaints,
            count(DISTINCT enrollment_id) FILTER (WHERE event_type = 'unsubscribe') AS optouts
       FROM ${t(ctx, "campaign_step_events")}
      WHERE company_id = $1 AND ${campaignFilter}${since ? " AND occurred_at >= $3::timestamptz" : ""}`,
    since ? [companyId, filterParam, since] : [companyId, filterParam],
  );
  const r = rows[0];
  return { sent: Number(r?.sent ?? 0), hardBounces: Number(r?.hard ?? 0), complaints: Number(r?.complaints ?? 0), optOuts: Number(r?.optouts ?? 0) };
}

export function campaignCounts(ctx: PluginContext, campaign: Pick<CampaignDraft, "id" | "companyId" | "launchedAt">): Promise<NegativeCounts> {
  return countEvents(ctx, campaign.companyId, "campaign_id = $2", campaign.id, campaign.launchedAt ?? null);
}

export function senderCounts(ctx: PluginContext, companyId: string, senderKey: string, now = new Date()): Promise<NegativeCounts> {
  const since = new Date(now.getTime() - SENDER_WINDOW_DAYS * 86_400_000).toISOString();
  return countEvents(ctx, companyId, `campaign_id IN (SELECT id FROM ${t(ctx, "campaigns")} WHERE company_id = $1 AND ${SENDER_SQL} = $2)`, senderKey, since);
}

/**
 * Pauses one campaign as `auto`, only while it is still active: the conditional update makes two checks that trip at
 * the same moment (a webhook and the send job) pause it once, with one change row and one activity entry.
 */
async function pauseAuto(ctx: PluginContext, campaign: Pick<CampaignDraft, "id" | "companyId" | "name" | "autopilotMode">, reason: string, evidence: Record<string, unknown>): Promise<boolean> {
  const res = await ctx.db.execute(
    `UPDATE ${t(ctx, "campaigns")} SET status = 'paused', paused_by = 'auto', updated_at = now()
      WHERE id = $1 AND company_id = $2 AND status = 'active'`,
    [campaign.id, campaign.companyId],
  );
  if ((res?.rowCount ?? 0) === 0) return false;
  await recordCampaignChange(ctx, { companyId: campaign.companyId, campaignId: campaign.id, kind: "pause", actor: AUTO, reason, evidence, detail: { from: "active", to: "paused", automatic: true } });
  await logCampaignActivity(ctx, { companyId: campaign.companyId, actor: AUTO, action: "auto-pause", summary: "paused (automatic pause)", campaign, details: { from: "active", reason, ...evidence } });
  return true;
}

export interface AutoPauseOutcome {
  /** Campaign ids paused by this check. */
  paused: string[];
  campaign: Breach[];
  sender: Breach[];
}

/** Runs both measures for one campaign and its sender, and pauses what tripped. */
export async function checkAutoPause(ctx: PluginContext, companyId: string, campaignId: string): Promise<AutoPauseOutcome> {
  const out: AutoPauseOutcome = { paused: [], campaign: [], sender: [] };
  const campaign = await getCampaign(ctx, campaignId);
  if (!campaign || campaign.companyId !== companyId) return out;
  const thresholds = await autoPauseThresholds(ctx, companyId);
  if (campaign.status === "active") {
    const counts = await campaignCounts(ctx, campaign);
    out.campaign = breaches(counts, thresholds);
    if (out.campaign.length > 0) {
      const reason = breachSentence("this campaign since launch", out.campaign);
      if (await pauseAuto(ctx, campaign, reason, { measure: "campaign", counts, thresholds })) out.paused.push(campaign.id);
    }
  }
  // A late event on a finished campaign still counts for its sender.
  const senderKey = campaignSenderKey(campaign);
  const counts = await senderCounts(ctx, companyId, senderKey);
  out.sender = breaches(counts, thresholds);
  if (out.sender.length > 0) {
    const reason = breachSentence(`sender ${senderKey} over the last ${SENDER_WINDOW_DAYS} days`, out.sender);
    const running = await ctx.db.query<{ id: string; name: string; autopilot_mode: string | null }>(
      `SELECT id, name, autopilot_mode FROM ${t(ctx, "campaigns")} WHERE company_id = $1 AND status = 'active' AND ${SENDER_SQL} = $2`,
      [companyId, senderKey],
    );
    for (const row of running) {
      const target = { id: row.id, companyId, name: row.name, autopilotMode: (row.autopilot_mode ?? undefined) as CampaignDraft["autopilotMode"] };
      if (await pauseAuto(ctx, target, reason, { measure: "sender", senderKey, counts, thresholds })) out.paused.push(row.id);
    }
  }
  return out;
}

/** After a bounce, complaint or opt-out was recorded. Never throws: the event itself is already saved. */
export async function afterNegativeEvent(ctx: PluginContext, companyId: string, campaignId: string): Promise<void> {
  try {
    await checkAutoPause(ctx, companyId, campaignId);
  } catch (error) {
    ctx.logger.warn("Automatic pause check failed", { campaignId, error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Before a send batch: true when the campaign is still active after the check. Re-read, not taken from the outcome: a
 * sender trip found by an earlier campaign's check in the same batch has already paused this one. Fails closed: when
 * the check cannot run, nothing is sent this tick (the steps stay due and the next tick checks again).
 */
export async function mayStillSend(ctx: PluginContext, companyId: string, campaignId: string): Promise<boolean> {
  try {
    await checkAutoPause(ctx, companyId, campaignId);
    return (await getCampaign(ctx, campaignId))?.status === "active";
  } catch (error) {
    ctx.logger.warn("Automatic pause check before sending failed; the campaign sends nothing this tick", { campaignId, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/**
 * An opt-out that came without a step event (unsubscribe link, SMS stop word): recorded once per enrollment as an
 * `unsubscribe` event on the step last sent to them, so Results and the automatic pause both count it.
 */
export async function recordOptOutEvent(
  ctx: PluginContext,
  input: { companyId: string; enrollmentId: string; stepPosition: number; via: "link" | "stop_word"; meta?: Record<string, unknown> },
): Promise<void> {
  try {
    const enrollment = await enrollmentById(ctx, input.enrollmentId);
    if (!enrollment || enrollment.companyId !== input.companyId) return;
    const added = await insertStepEventOnce(ctx, {
      companyId: input.companyId,
      campaignId: enrollment.campaignId,
      enrollmentId: enrollment.id,
      stepPosition: input.stepPosition,
      eventType: "unsubscribe",
      variant: enrollment.variant,
      sourceKey: `optout:${enrollment.id}`,
      meta: { via: input.via, ...input.meta },
    });
    if (added) await afterNegativeEvent(ctx, input.companyId, enrollment.campaignId);
  } catch (error) {
    ctx.logger.warn("Could not record the opt-out step event", { enrollmentId: input.enrollmentId, error: error instanceof Error ? error.message : String(error) });
  }
}
