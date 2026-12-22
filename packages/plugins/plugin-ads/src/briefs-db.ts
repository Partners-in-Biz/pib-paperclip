/**
 * SQL for briefs, their sources and the learnings (tables of migration 014). Every read of learnings names the exact scope key: there is no
 * "all learnings of the company" query on purpose, so one client's learnings cannot reach another's brief.
 * No update here takes a scope: a brief's scope is set by `insertBrief` and never again.
 * Content and sources change only while a brief is a draft, so a proposal moves it out of draft first and reads the sources after that.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { dayOf, isoTime } from "./dates.js";
import { table } from "./db.js";
import { toInt } from "./money.js";
import type { ScopeKey } from "./platforms.js";

export type BriefStatus = "draft" | "proposed" | "built" | "archived";
export type SourceType = "buyer_question" | "competitor_ad" | "own_material";
export type SourceState = "checked" | "not_checked";
export type LearningKind = "winner" | "preference";

/** What the campaign will be built from. A key left out is not decided yet. Money is in minor units. */
export interface BriefInputs {
  totalBudgetMinor?: number;
  campaignCapMinor?: number;
  startDate?: string;
  endDate?: string;
  pageId?: string;
  pixelId?: string;
  event?: string;
  landingUrl?: string;
  countries?: string[];
  ageMin?: number;
  ageMax?: number;
  specialAdCategories?: string[];
}

export interface DraftAd {
  angle: string;
  headline: string;
  body: string;
  cta?: string;
  studioAssetId?: string;
  imageHash?: string;
}

export interface UsedLearning {
  id: string;
  kind: LearningKind;
  text: string;
}

export interface BriefRow {
  id: string;
  scope_key: ScopeKey;
  title: string;
  goal: string;
  account_id: string | null;
  inputs: BriefInputs;
  angles: string[];
  draft_ads: DraftAd[];
  /** The learnings that were active for this scope when the brief was made. */
  learnings: UsedLearning[];
  status: BriefStatus;
  proposal_id: string | null;
  campaign_external_id: string | null;
  revision: number;
  created_by: string;
  created_at: string | null;
  updated_at: string | null;
}

export interface NewSource {
  type: SourceType;
  state: SourceState;
  claim: string | null;
  note: string | null;
  link: string | null;
  seenOn: string | null;
  reason: string | null;
}

export interface SourceRow extends NewSource {
  id: string;
  addedBy: string;
}

export interface LearningRow {
  id: string;
  scope_key: ScopeKey;
  kind: LearningKind;
  text: string;
  evidence: Record<string, unknown>;
  status: "active" | "removed";
  created_by: string;
  created_at: string | null;
}

type Raw = Record<string, unknown>;
const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const list = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const object = <T>(v: unknown): T => (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as T;

export function briefRow(r: Raw): BriefRow {
  return {
    id: String(r.id),
    scope_key: String(r.scope_key),
    title: String(r.title),
    goal: String(r.goal),
    account_id: text(r.account_id),
    inputs: object<BriefInputs>(r.inputs),
    angles: list<string>(r.angles),
    draft_ads: list<DraftAd>(r.draft_ads),
    learnings: list<UsedLearning>(r.learnings),
    status: r.status as BriefStatus,
    proposal_id: text(r.proposal_id),
    campaign_external_id: text(r.campaign_external_id),
    revision: toInt(r.revision),
    created_by: String(r.created_by),
    created_at: isoTime(r.created_at),
    updated_at: isoTime(r.updated_at),
  };
}

function learningRow(r: Raw): LearningRow {
  return {
    id: String(r.id),
    scope_key: String(r.scope_key),
    kind: r.kind as LearningKind,
    text: String(r.text),
    evidence: object<Record<string, unknown>>(r.evidence),
    status: r.status === "removed" ? "removed" : "active",
    created_by: String(r.created_by),
    created_at: isoTime(r.created_at),
  };
}

export type BriefContent = Pick<BriefRow, "title" | "goal" | "account_id" | "inputs" | "angles" | "draft_ads">;

export async function insertBrief(ctx: PluginContext, companyId: string, scopeKey: ScopeKey, b: BriefContent & { learnings: UsedLearning[]; createdBy: string }): Promise<string> {
  const id = randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "ad_briefs")} (id, company_id, scope_key, title, goal, account_id, inputs, angles, draft_ads, learnings, created_by)
     VALUES ($1, $2, $3, $4, $5, $6::text, $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb, $11)`,
    [id, companyId, scopeKey, b.title, b.goal, b.account_id, JSON.stringify(b.inputs), JSON.stringify(b.angles), JSON.stringify(b.draft_ads), JSON.stringify(b.learnings), b.createdBy],
  );
  return id;
}

export async function getBrief(ctx: PluginContext, companyId: string, id: string): Promise<BriefRow | null> {
  const rows = await ctx.db.query<Raw>(`SELECT * FROM ${table(ctx, "ad_briefs")} WHERE company_id = $1 AND id = $2 LIMIT 1`, [companyId, id]);
  return rows[0] ? briefRow(rows[0]) : null;
}

export async function listBriefs(ctx: PluginContext, companyId: string, scopeKey: ScopeKey, options: { status?: BriefStatus; limit: number }): Promise<BriefRow[]> {
  const params: unknown[] = [companyId, scopeKey];
  let where = "company_id = $1 AND scope_key = $2";
  if (options.status) {
    params.push(options.status);
    where += ` AND status = $${params.length}`;
  }
  params.push(options.limit);
  const rows = await ctx.db.query<Raw>(`SELECT * FROM ${table(ctx, "ad_briefs")} WHERE ${where} ORDER BY created_at DESC, id LIMIT $${params.length}::int`, params);
  return rows.map(briefRow);
}

/**
 * Saves a draft's content. False when it is no longer the draft that was read: somebody saved in between, or it went to a proposal
 * (an approval covers the full contents, so those must not move under it).
 */
export async function saveBrief(ctx: PluginContext, companyId: string, read: BriefRow, next: BriefContent & { status: "draft" | "archived" }): Promise<boolean> {
  const res = await ctx.db.execute(
    `UPDATE ${table(ctx, "ad_briefs")} SET title = $4, goal = $5, account_id = $6::text, inputs = $7::jsonb, angles = $8::jsonb, draft_ads = $9::jsonb, status = $10, revision = revision + 1, updated_at = now()
     WHERE company_id = $1 AND id = $2 AND revision = $3::int AND status = 'draft'`,
    [companyId, read.id, read.revision, next.title, next.goal, next.account_id, JSON.stringify(next.inputs), JSON.stringify(next.angles), JSON.stringify(next.draft_ads), next.status],
  );
  return res.rowCount > 0;
}

/** Hands a draft to a proposal, so its content and sources stop moving. False when it is no longer the draft that was read. */
export async function claimBrief(ctx: PluginContext, companyId: string, read: BriefRow, proposalId: string): Promise<boolean> {
  const res = await ctx.db.execute(
    `UPDATE ${table(ctx, "ad_briefs")} SET status = 'proposed', proposal_id = $4, revision = revision + 1, updated_at = now()
     WHERE company_id = $1 AND id = $2 AND revision = $3::int AND status = 'draft' AND campaign_external_id IS NULL`,
    [companyId, read.id, read.revision, proposalId],
  );
  return res.rowCount > 0;
}

/** Saves a revision's changes to the brief its proposal holds. False when it changed since it was read. */
export async function saveProposedBrief(ctx: PluginContext, companyId: string, read: BriefRow, proposalId: string, next: BriefContent): Promise<boolean> {
  const res = await ctx.db.execute(
    `UPDATE ${table(ctx, "ad_briefs")} SET title = $5, goal = $6, account_id = $7::text, inputs = $8::jsonb, angles = $9::jsonb, draft_ads = $10::jsonb, revision = revision + 1, updated_at = now()
     WHERE company_id = $1 AND id = $2 AND revision = $3::int AND proposal_id = $4 AND status = 'proposed'`,
    [companyId, read.id, read.revision, proposalId, next.title, next.goal, next.account_id, JSON.stringify(next.inputs), JSON.stringify(next.angles), JSON.stringify(next.draft_ads)],
  );
  return res.rowCount > 0;
}

/** Gives one brief back when its proposal could not be saved. */
export async function unclaimBrief(ctx: PluginContext, companyId: string, briefId: string, proposalId: string): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "ad_briefs")} SET status = 'draft', proposal_id = NULL, revision = revision + 1, updated_at = now() WHERE company_id = $1 AND id = $2 AND proposal_id = $3 AND status = 'proposed'`,
    [companyId, briefId, proposalId],
  );
}

/**
 * Briefs whose proposal ended without running, or failed before it recorded a campaign, are drafts again (a campaign made without an answer is found by name
 * when the brief is proposed again). Also run hourly, so a stop between the two writes does not strand a brief; one whose
 * proposal was never saved is freed after an hour.
 */
export async function releaseEndedBriefs(ctx: PluginContext, companyId: string): Promise<number> {
  const res = await ctx.db.execute(
    `UPDATE ${table(ctx, "ad_briefs")} AS b SET status = 'draft', proposal_id = NULL, revision = b.revision + 1, updated_at = now()
     WHERE b.company_id = $1 AND b.status = 'proposed' AND b.campaign_external_id IS NULL AND (
       EXISTS (SELECT 1 FROM ${table(ctx, "proposals")} p WHERE p.company_id = b.company_id AND p.id = b.proposal_id AND (p.status IN ('rejected', 'cancelled', 'expired') OR (p.status = 'failed' AND p.execution->'created'->>'campaignId' IS NULL)))
       OR (b.updated_at < now() - interval '1 hour' AND NOT EXISTS (SELECT 1 FROM ${table(ctx, "proposals")} p WHERE p.company_id = b.company_id AND p.id = b.proposal_id)))`,
    [companyId],
  );
  return res.rowCount;
}

/** A person made the campaign by hand from this proposal: the brief has its campaign. */
export async function markBriefBuilt(ctx: PluginContext, companyId: string, proposalId: string): Promise<void> {
  await ctx.db.execute(`UPDATE ${table(ctx, "ad_briefs")} SET status = 'built', revision = revision + 1, updated_at = now() WHERE company_id = $1 AND proposal_id = $2 AND status = 'proposed'`, [companyId, proposalId]);
}

/** The run made this campaign for the brief its proposal holds. */
export async function linkBriefCampaign(ctx: PluginContext, companyId: string, proposalId: string, campaignExternalId: string): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "ad_briefs")} SET status = 'built', campaign_external_id = $3, revision = revision + 1, updated_at = now() WHERE company_id = $1 AND proposal_id = $2 AND status = 'proposed'`,
    [companyId, proposalId, campaignExternalId],
  );
}

/** Whether another proposal that can still run asks for a campaign with this name on the account. */
export async function activeProposalNamed(ctx: PluginContext, companyId: string, accountId: string, name: string, exceptProposalId: string | null): Promise<boolean> {
  const rows = await ctx.db.query<Raw>(
    `SELECT 1 AS one FROM ${table(ctx, "proposals")} WHERE company_id = $1 AND account_id = $2 AND kind IN ('create_campaign', 'create_campaign_set') AND status IN ('needs_changes', 'in_review', 'approved', 'executing')
     AND lower(payload->>'name') = lower($3) AND id <> COALESCE($4::text, '') LIMIT 1`,
    [companyId, accountId, name, exceptProposalId],
  );
  return rows.length > 0;
}

/** Adds a source under the brief's own scope, while the brief is still a draft. Null when it no longer is. */
export async function insertSource(ctx: PluginContext, companyId: string, briefId: string, s: NewSource, addedBy: string): Promise<string | null> {
  const id = randomUUID();
  const res = await ctx.db.execute(
    `INSERT INTO ${table(ctx, "brief_sources")} (id, company_id, scope_key, brief_id, type, state, claim, note, link, seen_on, reason, added_by)
     SELECT $3::text, b.company_id, b.scope_key, b.id, $4::text, $5::text, $6::text, $7::text, $8::text, $9::date, $10::text, $11::text
     FROM ${table(ctx, "ad_briefs")} b WHERE b.company_id = $1 AND b.id = $2 AND b.status = 'draft'`,
    [companyId, briefId, id, s.type, s.state, s.claim, s.note, s.link, s.seenOn, s.reason, addedBy],
  );
  return res.rowCount > 0 ? id : null;
}

export async function listSources(ctx: PluginContext, companyId: string, brief: Pick<BriefRow, "id" | "scope_key">): Promise<SourceRow[]> {
  const rows = await ctx.db.query<Raw>(
    `SELECT id, type, state, claim, note, link, seen_on::text AS seen_on, reason, added_by FROM ${table(ctx, "brief_sources")} WHERE company_id = $1 AND scope_key = $2 AND brief_id = $3 ORDER BY created_at, id`,
    [companyId, brief.scope_key, brief.id],
  );
  return rows.map((r) => ({
    id: String(r.id),
    type: r.type as SourceType,
    state: r.state as SourceState,
    claim: text(r.claim),
    note: text(r.note),
    link: text(r.link),
    seenOn: dayOf(r.seen_on),
    reason: text(r.reason),
    addedBy: String(r.added_by),
  }));
}

/** Takes a source off a draft. */
export async function deleteSource(ctx: PluginContext, companyId: string, briefId: string, sourceId: string): Promise<boolean> {
  const res = await ctx.db.execute(
    `DELETE FROM ${table(ctx, "brief_sources")} WHERE company_id = $1 AND brief_id = $2 AND id = $3 AND EXISTS (SELECT 1 FROM ${table(ctx, "ad_briefs")} b WHERE b.company_id = $4 AND b.id = $5 AND b.status = 'draft')`,
    [companyId, briefId, sourceId, companyId, briefId],
  );
  return res.rowCount > 0;
}

/** The active learnings of exactly this scope, newest first. */
export async function activeLearnings(ctx: PluginContext, companyId: string, scopeKey: ScopeKey): Promise<LearningRow[]> {
  const rows = await ctx.db.query<Raw>(`SELECT * FROM ${table(ctx, "ad_learnings")} WHERE company_id = $1 AND scope_key = $2 AND status = 'active' ORDER BY created_at DESC, id`, [companyId, scopeKey]);
  return rows.map(learningRow);
}

export async function getLearning(ctx: PluginContext, companyId: string, id: string): Promise<LearningRow | null> {
  const rows = await ctx.db.query<Raw>(`SELECT * FROM ${table(ctx, "ad_learnings")} WHERE company_id = $1 AND id = $2 LIMIT 1`, [companyId, id]);
  return rows[0] ? learningRow(rows[0]) : null;
}

/** Saves a learning for one scope. Null when the same preference is already active there, or the given id was used before. */
export async function insertLearning(ctx: PluginContext, companyId: string, scopeKey: ScopeKey, l: { id?: string; kind: LearningKind; text: string; evidence: Record<string, unknown>; createdBy: string }): Promise<string | null> {
  const id = l.id ?? randomUUID();
  const res = await ctx.db.execute(
    `INSERT INTO ${table(ctx, "ad_learnings")} (id, company_id, scope_key, kind, text, evidence, created_by) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7) ON CONFLICT DO NOTHING`,
    [id, companyId, scopeKey, l.kind, l.text, JSON.stringify(l.evidence), l.createdBy],
  );
  return res.rowCount > 0 ? id : null;
}

export async function markLearningRemoved(ctx: PluginContext, companyId: string, id: string, removedBy: string): Promise<boolean> {
  const res = await ctx.db.execute(
    `UPDATE ${table(ctx, "ad_learnings")} SET status = 'removed', removed_by = $3, removed_at = now() WHERE company_id = $1 AND id = $2 AND status = 'active'`,
    [companyId, id, removedBy],
  );
  return res.rowCount > 0;
}
