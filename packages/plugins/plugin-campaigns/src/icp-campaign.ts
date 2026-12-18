/**
 * A campaign built from an ICP (plan PAR-20807 rev 3, 5.1 and 5.5; W1-14, proof S3).
 *
 * - Creation: `icpId` makes the campaign cold. It starts as a draft in Safe (no other mode), takes email steps only,
 *   and is never launched here. Campaigns does not read Prospecting's tables, so the id is checked for shape only: a
 *   wrong id only makes a campaign stricter (cold rules apply), never looser.
 * - `pool_policy` (minimum fit, tranche size, daily intake cap, allowed countries) is written by a signed-in person
 *   only, through the page action `campaigns.pool-policy-save`. An agent (agent key or run JWT: the host sets an
 *   agent id) is refused before anything is read, and no tool writes it.
 * - Allowed countries are stored as the intersection with the outreach rules (`outreach_rules` over the kit
 *   defaults): a country whose effective rule is `blocked` is dropped and reported, never added. A reader must still
 *   apply the rules as they stand at use, since the owner may tighten them later.
 */
import type { PluginContext, PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import { HARD_BLOCKED_COUNTRIES, regimeFor, type OutreachRegime } from "@partnersinbiz/pib-plugin-kit";
import { logCampaignActivity } from "./activity.js";
import { getCampaign, savePoolPolicy } from "./db.js";
import type { Channel } from "./channels.js";
import { CampaignError, type CampaignDraft } from "./domain.js";
import { readRegimeOverrides } from "./outreach-rules.js";

const ICP_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The `icpId` of a create call: undefined when absent, else a checked id. */
export function readIcpId(params: Record<string, unknown>): string | undefined {
  const value = params.icpId;
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !ICP_ID.test(value.trim())) throw new CampaignError("icpId must be an ICP id from Prospecting (letters, digits, - and _).");
  return value.trim();
}

export const ICP_SAFE_ONLY = "A campaign built from an ICP starts in Safe. A person changes the mode later on the campaign screen.";
export const ICP_EMAIL_ONLY = "A campaign built from an ICP has email steps only.";
export const POOL_POLICY_PERSON_ONLY = "Only a signed-in person can set the lead pool policy (minimum fit, tranche size, daily cap, countries), on the campaign screen. An agent cannot.";

/** A cold (ICP) campaign takes email steps only. */
export function assertIcpChannel(campaign: Pick<CampaignDraft, "icpId">, channel: Channel): void {
  if (campaign.icpId && channel !== "email") throw new CampaignError(ICP_EMAIL_ONLY);
}

/** Create and edit never carry `poolPolicy`: it has its own person-only action. */
export function refusePoolPolicyParam(params: Record<string, unknown>): void {
  if (params.poolPolicy !== undefined || params.pool_policy !== undefined) throw new CampaignError(POOL_POLICY_PERSON_ONLY);
}

export interface PoolPolicy {
  minFit: number | null;
  trancheSize: number | null;
  dailyCap: number | null;
  allowedCountries: string[];
}

/** The countries the rules allow (effective regime not `blocked`), and the ones dropped. Never adds a country. */
export function intersectWithRules(countries: readonly string[], overrides: Readonly<Record<string, OutreachRegime>>): { kept: string[]; dropped: string[] } {
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const country of countries) {
    const open = !HARD_BLOCKED_COUNTRIES.has(country) && regimeFor(country, overrides) !== "blocked";
    (open ? kept : dropped).push(country);
  }
  return { kept, dropped };
}

function whole(value: unknown, name: string, min: number, max: number): number | null {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max) throw new CampaignError(`${name} must be a whole number from ${min} to ${max}.`);
  return n;
}

/** The policy a person asked for, merged over the current one (an omitted field stays). Countries are not yet intersected. */
export function parsePoolPolicy(params: Record<string, unknown>, current: Record<string, unknown> | null): PoolPolicy {
  const pick = (key: keyof PoolPolicy, min: number, max: number) =>
    params[key] === undefined ? whole(current?.[key], key, min, max) : whole(params[key], key, min, max);
  let countries: string[];
  if (params.allowedCountries === undefined) {
    countries = Array.isArray(current?.allowedCountries) ? (current!.allowedCountries as unknown[]).filter((c): c is string => typeof c === "string") : [];
  } else {
    if (!Array.isArray(params.allowedCountries)) throw new CampaignError("allowedCountries must be a list of two-letter country codes, e.g. [\"ZA\"].");
    countries = params.allowedCountries.map((c) => {
      const code = typeof c === "string" ? c.trim().toUpperCase() : "";
      if (!/^[A-Z]{2}$/.test(code)) throw new CampaignError("allowedCountries must be a list of two-letter country codes, e.g. [\"ZA\"].");
      return code;
    });
  }
  return {
    minFit: pick("minFit", 0, 100),
    trancheSize: pick("trancheSize", 1, 500),
    dailyCap: pick("dailyCap", 1, 1000),
    allowedCountries: [...new Set(countries)].sort(),
  };
}

/** The signed-in person behind a page action, or null (an agent key, a run JWT, the system, or nobody). */
function signedInPerson(context: PluginPerformActionContext): string | null {
  const actor = context.actor;
  if (!actor || actor.type !== "user" || actor.agentId) return null;
  return typeof actor.userId === "string" && actor.userId.trim() ? actor.userId.trim() : null;
}

/**
 * Page action `campaigns.pool-policy-save` (S3). A signed-in person only; refused for every agent before any read.
 * Returns the stored policy and the countries the rules dropped.
 */
export async function savePoolPolicyAction(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const userId = signedInPerson(context);
  if (!userId) throw new CampaignError(POOL_POLICY_PERSON_ONLY);
  const companyId = typeof context.companyId === "string" ? context.companyId : "";
  if (!companyId) throw new CampaignError("Company is required");
  const campaignId = typeof params.campaignId === "string" ? params.campaignId.trim() : "";
  const campaign = campaignId ? await getCampaign(ctx, campaignId) : null;
  if (!campaign || campaign.companyId !== companyId) throw new CampaignError("Campaign was not found");
  if (!campaign.icpId) throw new CampaignError("Only a campaign built from an ICP has a lead pool policy.");
  if (campaign.status === "completed") throw new CampaignError("A completed campaign's policy cannot change.");
  const asked = parsePoolPolicy(params, campaign.poolPolicy ?? null);
  const { kept, dropped } = intersectWithRules(asked.allowedCountries, await readRegimeOverrides(ctx, companyId));
  const policy = { ...asked, allowedCountries: kept, setBy: `user:${userId}`, setAt: new Date().toISOString() };
  await savePoolPolicy(ctx, campaign, policy);
  await logCampaignActivity(ctx, {
    companyId,
    actor: { kind: "user", id: userId },
    action: "pool-policy",
    summary: "set the lead pool policy of",
    campaign,
    details: { poolPolicy: policy, droppedCountries: dropped },
  });
  return { campaignId: campaign.id, poolPolicy: policy, droppedCountries: dropped };
}
