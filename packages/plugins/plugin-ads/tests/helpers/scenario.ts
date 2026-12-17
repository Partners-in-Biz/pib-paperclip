/** Shared scenario helpers for the governance tests: a synced account with campaigns, proposals, and a person or an agent closing an issue. */
import { randomUUID } from "node:crypto";
import { getAccount, getProposal, listApprovals, table } from "../../src/db.js";
import { createProposal } from "../../src/proposals.js";
import { syncAccount } from "../../src/sync.js";
import type { ProposalRow } from "../../src/db.js";
import { ADS_AGENT, COMPANY, OWNER, type World } from "./world.js";

export const campaign = (id: string, status: "active" | "paused" = "active", daily: number | null = 10_000, channel: string = "mock") => ({ externalId: id, name: `Campaign ${id}`, status, rawStatus: status.toUpperCase(), objective: "OUTCOME_LEADS", channel, dailyBudgetMinor: daily, lifetimeBudgetMinor: null });

/** An account with two campaigns, a week of spend, synced once. `spend` is per day for c1. */
export async function syncedAccount(w: World, options: { scope?: string; externalId?: string; cap?: number | null; allowWrites?: boolean; signoffs?: "owner" | "owner_client"; canWrite?: boolean; spend?: number; currency?: string; platform?: "mock" | "meta" | "google"; connectionPlatform?: "mock" | "meta" | "google"; campaignCaps?: boolean } = {}) {
  const ext = options.externalId ?? "ext-1";
  const platform = options.platform ?? "mock";
  const made = await w.account({ scope: options.scope ?? "own", externalId: ext, cap: options.cap === undefined ? 500_000 : options.cap, allowWrites: options.allowWrites ?? true, ...(options.signoffs ? { signoffs: options.signoffs } : {}), ...(options.canWrite !== undefined ? { canWrite: options.canWrite } : {}), ...(options.currency ? { currency: options.currency } : {}), ...(platform ? { platform } : {}), ...(options.connectionPlatform ? { connectionPlatform: options.connectionPlatform } : {}) });
  w.mock.campaigns[ext] = [campaign("c1", "active", 10_000, platform), campaign("c2", "paused", 5000, platform), campaign("c3", "active", 10_000, platform)];
  const spend = options.spend ?? 8000;
  const days = ["2026-10-09", "2026-10-10", "2026-10-11", "2026-10-12", "2026-10-13", "2026-10-14"];
  w.mock.insightRows[ext] = [
    ...days.map((day) => ({ campaignExternalId: "c1", campaignName: "Campaign c1", day, spendMinor: spend, impressions: 2000, clicks: 80, conversions: 3, valueMinor: 30_000 })),
    ...days.map((day) => ({ campaignExternalId: "c3", campaignName: "Campaign c3", day, spendMinor: 2000, impressions: 500, clicks: 20, conversions: 1, valueMinor: 8000 })),
  ];
  await syncAccount(w.rt(), (await getAccount(w.ctx, COMPANY, made.accountId))!);
  if (options.campaignCaps !== false) for (const id of ["c1", "c2", "c3"]) await seedCampaignCap(w, platform, id, BIG_CAP);
  return made;
}

/** A generous cap, so tests about other rules are not refused by the per-campaign cap. */
export const BIG_CAP = 10_000_000;

/** Writes (or replaces) a campaign's cap row with a fixed start of its spend window (the row's own default is the real clock, not the test's). */
export async function seedCampaignCap(w: World, platform: string, externalCampaignId: string, capMinor: number, createdAt = "2026-10-01T00:00:00Z"): Promise<void> {
  await w.ctx.db.execute(
    `INSERT INTO ${table(w.ctx, "campaign_caps")} (id, company_id, platform, external_campaign_id, cap_minor, set_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (company_id, platform, external_campaign_id) DO UPDATE SET cap_minor = EXCLUDED.cap_minor, created_at = EXCLUDED.created_at`,
    [randomUUID(), COMPANY, platform, externalCampaignId, capMinor, `user:${OWNER}`, createdAt],
  );
}

export const CREATE = (accountId: string, extra: Record<string, unknown> = {}) => ({ kind: "create_campaign", scopeKey: "own", accountId, name: "Spring leads", objective: "OUTCOME_LEADS", dailyBudgetMinor: 5000, reason: "The last campaign returned 3x.", ...extra });

/** An ad set under c1, a campaign with its own daily budget (CBO): no ad-set budget (PAR-20655). */
export const CREATE_AD_SET = (accountId: string, extra: Record<string, unknown> = {}) => ({ kind: "create_ad_set", scopeKey: "own", accountId, campaignExternalId: "c1", name: "Q4 audiences", startDate: "2026-10-18", endDate: "2026-10-31", optimizationGoal: "REACH", billingEvent: "IMPRESSIONS", targeting: { countries: ["ZA"], ageMin: 18, ageMax: 65, interests: [{ id: "coffee-int", name: "Coffee" }] }, reason: "New targeting experiment.", ...extra });

/** An ad set with its own lifetime budget under c4, a campaign without a budget (no CBO; see `addAboCampaign`). */
export const CREATE_AD_SET_ABO = (accountId: string, extra: Record<string, unknown> = {}) => CREATE_AD_SET(accountId, { campaignExternalId: "c4", lifetimeBudgetMinor: 10_000, ...extra });

/** Adds c4, a paused campaign with no budget of its own (its ad sets carry the budget), to a synced account, with a campaign cap. */
export async function addAboCampaign(w: World, accountId: string, platform = "meta"): Promise<void> {
  const account = (await getAccount(w.ctx, COMPANY, accountId))!;
  (w.mock.campaigns[account.external_id] ??= []).push(campaign("c4", "paused", null, platform));
  await syncAccount(w.rt(), account);
  await seedCampaignCap(w, platform, "c4", BIG_CAP);
}

export const CREATE_AD_CREATIVE = (accountId: string, extra: Record<string, unknown> = {}) => ({ kind: "create_ad_creative", scopeKey: "own", accountId, name: "Q4 creative", pageId: "1234567890", imageHash: "abc123hash", link: "https://example.com/offer", headline: "Q4 Sale", body: "Get 30% off this October.", cta: "LEARN_MORE", reason: "New creative for Q4.", ...extra });

export const CREATE_AD = (accountId: string, extra: Record<string, unknown> = {}) => ({ kind: "create_ad", scopeKey: "own", accountId, name: "Q4 ad", adSetExternalId: "as1", creativeExternalId: "cr1", reason: "Create ad from approved set and creative.", ...extra });

export const CHANGE_BUDGET = (accountId: string, campaignExternalId: string, newDailyBudgetMinor: number, extra: Record<string, unknown> = {}) => ({ kind: "change_budget", scopeKey: "own", accountId, campaignExternalId, newDailyBudgetMinor, reason: "Adjusting spend", ...extra });

export const PAUSE = (scopeKey: string, accountId: string, campaignExternalId: string, extra: Record<string, unknown> = {}) => ({ kind: "pause_campaign", scopeKey, targets: [{ accountId, campaignExternalId }], reason: "Pausing", ...extra });
export async function propose(w: World, input: Record<string, unknown>, actor: { userId?: string | null; agentId?: string | null } = { agentId: ADS_AGENT }): Promise<ProposalRow> {
  const result = await createProposal(w.rt(), actor, input);
  return (await getProposal(w.ctx, COMPANY, result.proposalId))!;
}

/** A person (or an agent) changes an issue's status; the host then tells the plugin with an `issue.updated` event. */
export async function closeIssueAs(w: World, issueId: string, status: "done" | "cancelled", by: { type: "user" | "agent"; id: string }): Promise<void> {
  await w.asHost(() => w.ctx.issues.update(issueId, { status }, COMPANY));
  await w.harness.emit("issue.updated", { status }, { companyId: COMPANY, entityId: issueId, entityType: "issue", actorType: by.type, actorId: by.id });
}

export const person = { type: "user" as const, id: OWNER };

export async function approvalsOf(w: World, proposalId: string) {
  return listApprovals(w.ctx, COMPANY, proposalId);
}
