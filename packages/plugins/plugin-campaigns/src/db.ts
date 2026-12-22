import { createHash, randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { assertDelivery, audienceSource, campaignSenderKey, matchesAudience, type AudienceMode, type CampaignDraft, type CampaignStepDraft, type CampaignSuppressionReason, type EnrollmentDraft } from "./domain.js";
import { clientWhere, DEFAULT_CAMPAIGN_MODE, listCrmContacts, listCrmContactsAtCompany, parseCampaignMode, suppressionBlocks, textArrayParam, OWN_SENDER, type CampaignMode, type ClientScope } from "@partnersinbiz/pib-plugin-kit";
import type { Channel, MessagingChannel } from "./channels.js";

export function table(ctx: PluginContext, name: string): string {
  if (!/^plugin_[a-z0-9_]+$/.test(ctx.db.namespace)) throw new Error("Unsafe namespace");
  if (!/^[a-z_]+$/.test(name)) throw new Error("Unsafe table");
  return `${ctx.db.namespace}.${name}`;
}

export interface CampaignRow {
  id: string;
  company_id: string;
  name: string;
  description: string;
  status: string;
  from_name: string;
  from_local: string;
  reply_to: string | null;
  audience_tags: unknown;
  start_at: unknown;
  end_at: unknown;
  approval_issue_id: string | null;
  winner_variant: string | null;
  client_kind: string | null;
  client_ref: string | null;
  client_name: string | null;
  audience_mode: string | null;
  delivery?: string | null;
  owner_user_id?: string | null;
  owner_agent_id?: string | null;
  approved_by_user_id?: string | null;
  launched_at?: unknown;
  launch_error?: string | null;
  client_yes_ref?: string | null;
  client_yes_by?: string | null;
  client_yes_at?: unknown;
  approval_audience_count?: number | string | null;
  approval_audience_hash?: string | null;
  autopilot_mode?: string | null;
  paused_by?: string | null;
  icp_id?: string | null;
  pool_policy?: unknown;
  li_assessment?: string | null;
  icp_snapshot?: unknown;
}

const CAMPAIGN_COLUMNS =
  "id, company_id, name, description, status, from_name, from_local, reply_to, audience_tags, start_at, end_at, approval_issue_id, winner_variant, client_kind, client_ref, client_name, audience_mode, delivery, owner_user_id, owner_agent_id, approved_by_user_id, launched_at, launch_error, client_yes_ref, client_yes_by, client_yes_at, approval_audience_count, approval_audience_hash, autopilot_mode, paused_by, icp_id, pool_policy, li_assessment, icp_snapshot";

export interface StepRow {
  id: string;
  company_id: string;
  campaign_id: string;
  position: number;
  delay_days: number;
  subject: string;
  body: string;
  html_body: string | null;
  variant: string;
  channel?: string | null;
  template_ref?: string | null;
  template_vars?: unknown;
  live_from?: unknown;
  retired_at?: unknown;
}

export interface EnrollmentRow {
  id: string;
  company_id: string;
  campaign_id: string;
  contact_id: string;
  status: string;
  step_position: number;
  variant: string;
  next_due_at: unknown;
  open_issue_id: string | null;
  sending_key?: string | null;
  mail_thread_id?: string | null;
  mail_last_message_id?: string | null;
  created_at?: unknown;
}

const ENROLLMENT_COLUMNS =
  "id, company_id, campaign_id, contact_id, status, step_position, variant, next_due_at, open_issue_id, sending_key, mail_thread_id, mail_last_message_id, created_at";

function asStringList(value: unknown): string[] {
  const source = typeof value === "string" ? parseJson(value) : value;
  if (!Array.isArray(source)) return [];
  return source.filter((item): item is string => typeof item === "string");
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

/** A jsonb object column (driver object or JSON text); null when missing or not an object. */
function asObject(value: unknown): Record<string, unknown> | null {
  const source = typeof value === "string" ? parseJson(value) : value;
  return source && typeof source === "object" && !Array.isArray(source) ? (source as Record<string, unknown>) : null;
}

function asIso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/** A driver time (Date, ISO or Postgres text) as ISO; null when missing or unreadable. */
export function isoTime(value: unknown): string | null {
  if (value == null || value === "") return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function mapCampaign(row: CampaignRow): CampaignDraft {
  return {
    id: row.id,
    companyId: row.company_id,
    name: row.name,
    description: row.description,
    status: row.status as CampaignDraft["status"],
    fromName: row.from_name,
    fromLocal: row.from_local,
    replyTo: row.reply_to,
    audienceTags: asStringList(row.audience_tags),
    startAt: asIso(row.start_at),
    endAt: asIso(row.end_at),
    approvalIssueId: row.approval_issue_id,
    winnerVariant: row.winner_variant as "a" | "b" | null,
    clientKind: row.client_ref ? (row.client_kind === "contact" ? "contact" : "company") : null,
    clientRef: row.client_ref ?? null,
    clientName: row.client_name ?? null,
    audienceMode: (row.audience_mode ?? "tags") as AudienceMode,
    delivery: row.delivery === "email" ? "email" : row.delivery === "auto" ? "auto" : "issue",
    ownerUserId: row.owner_user_id ?? null,
    ownerAgentId: row.owner_agent_id ?? null,
    approvedByUserId: row.approved_by_user_id ?? null,
    launchedAt: asIso(row.launched_at),
    launchError: row.launch_error ?? null,
    clientYesRef: row.client_yes_ref ?? null,
    clientYesBy: row.client_yes_by ?? null,
    clientYesAt: asIso(row.client_yes_at),
    approvalAudienceCount: row.approval_audience_count == null ? null : Number(row.approval_audience_count),
    approvalAudienceHash: row.approval_audience_hash ?? null,
    autopilotMode: parseCampaignMode(row.autopilot_mode) ?? DEFAULT_CAMPAIGN_MODE,
    pausedBy: row.paused_by ?? null,
    icpId: row.icp_id ?? null,
    poolPolicy: asObject(row.pool_policy),
    liAssessment: row.li_assessment ?? null,
    icpSnapshot: asObject(row.icp_snapshot),
  };
}

/** Outbound wave 1 (migration 028): an owner override of one country's outreach rule. */
export const OUTREACH_REGIMES = ["consent_required", "corporate_only", "opt_out", "blocked"] as const;
export type OutreachRegime = (typeof OUTREACH_REGIMES)[number];

export interface OutreachRuleRow {
  company_id: string;
  country: string;
  regime: string;
  notes: string | null;
  updated_by: string;
  updated_at: unknown;
}

export interface OutreachRule {
  companyId: string;
  country: string;
  /** An unknown stored value reads as `blocked`: the strictest regime (fail closed). */
  regime: OutreachRegime;
  notes: string | null;
  updatedBy: string;
  updatedAt: string | null;
}

export function mapOutreachRule(row: OutreachRuleRow): OutreachRule {
  return {
    companyId: row.company_id,
    country: row.country,
    regime: (OUTREACH_REGIMES as readonly string[]).includes(row.regime) ? (row.regime as OutreachRegime) : "blocked",
    notes: row.notes ?? null,
    updatedBy: row.updated_by,
    updatedAt: asIso(row.updated_at),
  };
}

export interface OutreachAuditRow {
  id: string;
  company_id: string;
  actor: string;
  change: unknown;
  direction: string;
  ask_ref: string | null;
  status: string;
  at: unknown;
}

export interface OutreachAudit {
  id: string;
  companyId: string;
  actor: string;
  change: Record<string, unknown>;
  direction: "tighten" | "loosen";
  askRef: string | null;
  status: string;
  at: string | null;
}

export function mapOutreachAudit(row: OutreachAuditRow): OutreachAudit {
  return {
    id: row.id,
    companyId: row.company_id,
    actor: row.actor,
    change: asObject(row.change) ?? {},
    direction: row.direction === "tighten" ? "tighten" : "loosen",
    askRef: row.ask_ref ?? null,
    status: row.status,
    at: asIso(row.at),
  };
}

export interface SuppressedDomainRow {
  company_id: string;
  domain: string;
  sender_key: string;
  reason: string;
  source: string;
  created_by: string | null;
  created_at: unknown;
}

export interface SuppressedDomain {
  companyId: string;
  domain: string;
  /** Whose list, as on suppressions; empty is every sender. */
  senderKey: string;
  reason: string;
  source: string;
  createdBy: string | null;
  createdAt: string | null;
}

export function mapSuppressedDomain(row: SuppressedDomainRow): SuppressedDomain {
  return {
    companyId: row.company_id,
    domain: row.domain,
    senderKey: row.sender_key ?? "",
    reason: row.reason,
    source: row.source,
    createdBy: row.created_by ?? null,
    createdAt: asIso(row.created_at),
  };
}

/** The wave 1 compliance columns on a projected CRM contact (migration 028); all null until something sets them. */
export interface ContactBasisRow {
  country: string | null;
  entity_type: string | null;
  lawful_basis: string | null;
  basis_source: string | null;
  icp_id: string | null;
}

export interface ContactBasis {
  country: string | null;
  entityType: string | null;
  lawfulBasis: string | null;
  basisSource: string | null;
  icpId: string | null;
}

/** Where we got a contact's details (`basis_source`), or null: unknown contact, none recorded, or the read failed. Never throws. */
export async function contactBasisSource(ctx: PluginContext, companyId: string, contactId: string): Promise<string | null> {
  try {
    const rows = await ctx.db.query<{ basis_source: string | null }>(`SELECT basis_source FROM ${ctx.db.namespace}.crm_contacts WHERE company_id = $1 AND deleted = false AND id = $2`, [companyId, contactId]);
    return rows[0]?.basis_source?.trim() || null;
  } catch {
    return null;
  }
}

/** The CRM may hold the UK as "GB" (ISO), "UK" or the name; all count as GB. */
const COUNTRY_ALIASES: Record<string, string[]> = { GB: ["GB", "UK", "UNITED KINGDOM", "GREAT BRITAIN"] };

/** How many of these contacts have this country (ISO code; GB also matches UK and the name). Null when the read failed: unknown, never 0. */
export async function countContactsInCountry(ctx: PluginContext, companyId: string, contactIds: readonly string[], country: string): Promise<number | null> {
  if (contactIds.length === 0) return 0;
  try {
    const rows = await ctx.db.query<{ n: string | number }>(`SELECT count(*) AS n FROM ${ctx.db.namespace}.crm_contacts WHERE company_id = $1 AND deleted = false AND upper(trim(country)) = ANY(${textArrayParam(2)}) AND id = ANY(${textArrayParam(3)})`, [companyId, JSON.stringify(COUNTRY_ALIASES[country.toUpperCase()] ?? [country.toUpperCase()]), JSON.stringify([...new Set(contactIds)])]);
    return Number(rows[0]?.n ?? 0);
  } catch {
    return null;
  }
}

export function mapContactBasis(row: ContactBasisRow): ContactBasis {
  return {
    country: row.country ?? null,
    entityType: row.entity_type ?? null,
    lawfulBasis: row.lawful_basis ?? null,
    basisSource: row.basis_source ?? null,
    icpId: row.icp_id ?? null,
  };
}

function mapEnrollment(row: EnrollmentRow): EnrollmentDraft {
  return {
    id: row.id,
    companyId: row.company_id,
    campaignId: row.campaign_id,
    contactId: row.contact_id,
    status: row.status as EnrollmentDraft["status"],
    stepPosition: row.step_position,
    variant: row.variant as "a" | "b",
    nextDueAt: asIso(row.next_due_at),
    openIssueId: row.open_issue_id,
    sendingKey: row.sending_key ?? null,
    mailThreadId: row.mail_thread_id ?? null,
    mailLastMessageId: row.mail_last_message_id ?? null,
    enrolledAt: asIso(row.created_at),
  };
}

/** Campaigns in one scope: `null` is PiB's own work, a client is that client's work only. */
export async function listCampaigns(ctx: PluginContext, companyId: string, scope: ClientScope = null): Promise<CampaignDraft[]> {
  const where = clientWhere(scope, 2);
  const rows = await ctx.db.query<CampaignRow>(
    `SELECT ${CAMPAIGN_COLUMNS}
       FROM ${table(ctx, "campaigns")}
      WHERE company_id = $1 AND ${where.sql}
      ORDER BY created_at DESC`,
    [companyId, ...where.params],
  );
  return rows.map(mapCampaign);
}

/**
 * PiB's own campaigns whose name or status contains `q` (the page's search box: case-insensitive, name or status),
 * newest first. A blank `q` lists them all.
 */
export async function searchCampaigns(ctx: PluginContext, companyId: string, q: string, limit: number): Promise<CampaignDraft[]> {
  const rows = await ctx.db.query<CampaignRow>(
    `SELECT ${CAMPAIGN_COLUMNS}
       FROM ${table(ctx, "campaigns")}
      WHERE company_id = $1 AND client_ref IS NULL
        AND (strpos(lower(name), $2) > 0 OR strpos(lower(status), $2) > 0)
      ORDER BY created_at DESC
      LIMIT $3`,
    [companyId, q.trim().toLowerCase(), limit],
  );
  return rows.map(mapCampaign);
}

export async function getCampaign(ctx: PluginContext, id: string): Promise<CampaignDraft | null> {
  const rows = await ctx.db.query<CampaignRow>(
    `SELECT ${CAMPAIGN_COLUMNS}
       FROM ${table(ctx, "campaigns")} WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows[0] ? mapCampaign(rows[0]) : null;
}

export async function insertCampaign(ctx: PluginContext, campaign: CampaignDraft): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "campaigns")}
      (id, company_id, name, description, status, from_name, from_local, reply_to, audience_tags, start_at, end_at, approval_issue_id, winner_variant,
       client_kind, client_ref, client_name, audience_mode, delivery, owner_user_id, owner_agent_id, feed_url, feed_category, feed_item_keys, autopilot_mode, icp_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23::jsonb, $24, $25)`,
    [
      campaign.id,
      campaign.companyId,
      campaign.name,
      campaign.description,
      campaign.status,
      campaign.fromName,
      campaign.fromLocal,
      campaign.replyTo,
      JSON.stringify(campaign.audienceTags),
      campaign.startAt,
      campaign.endAt,
      campaign.approvalIssueId,
      campaign.winnerVariant,
      campaign.clientRef ? campaign.clientKind : null,
      campaign.clientRef,
      campaign.clientRef ? campaign.clientName : null,
      campaign.audienceMode,
      assertDelivery(campaign.delivery),
      campaign.ownerUserId ?? null,
      campaign.ownerAgentId ?? null,
      campaign.feedUrl ?? null,
      campaign.feedCategory ?? null,
      campaign.feedItemKeys ? JSON.stringify(campaign.feedItemKeys) : null,
      campaign.autopilotMode ?? DEFAULT_CAMPAIGN_MODE,
      campaign.icpId ?? null,
    ],
  );
}

/** The newest draft built from this ICP in this company (W1-14: one ICP gives one draft; a repeated request finds it). */
export async function findIcpDraft(ctx: PluginContext, companyId: string, icpId: string): Promise<CampaignDraft | null> {
  const rows = await ctx.db.query<CampaignRow>(
    `SELECT ${CAMPAIGN_COLUMNS} FROM ${table(ctx, "campaigns")} WHERE company_id = $1 AND icp_id = $2 AND status = 'draft' ORDER BY created_at DESC LIMIT 1`,
    [companyId, icpId],
  );
  return rows[0] ? mapCampaign(rows[0]) : null;
}

export const MAX_TRANCHE_APPROVALS = 500;

export interface TrancheApprovalRow { icpId: string; approvalId: string; clientKind: CampaignDraft["clientKind"]; clientRef: string | null; approved: boolean }

/**
 * The tranche approvals of this company's ICP campaigns that were asked for, not refused (a refusal clears
 * `approval_issue_id`) and not yet answered by a promotion (`markTranchePromoted`). `approved` is for the current
 * approval only. Over the limit it throws: a cut list would read as "not frozen" for the rows left out.
 */
export async function trancheApprovalRows(ctx: PluginContext, companyId: string): Promise<TrancheApprovalRow[]> {
  const rows = await ctx.db.query<{ icp_id: string; approval_issue_id: string; client_kind: CampaignDraft["clientKind"]; client_ref: string | null; approved: boolean }>(
    `SELECT icp_id, approval_issue_id, client_kind, client_ref,
            (icp_snapshot->>'approvedAt' IS NOT NULL AND icp_snapshot->>'approvalIssueId' = approval_issue_id) IS TRUE AS approved
       FROM ${table(ctx, "campaigns")}
      WHERE company_id = $1 AND icp_id IS NOT NULL AND approval_issue_id IS NOT NULL
        AND (icp_snapshot->>'promotedAt' IS NOT NULL AND icp_snapshot->>'approvalIssueId' = approval_issue_id) IS NOT TRUE
        AND (icp_snapshot->'launch'->>'approvalIssueId' = approval_issue_id) IS NOT TRUE
      ORDER BY created_at DESC, id LIMIT ${MAX_TRANCHE_APPROVALS + 1}`,
    [companyId],
  );
  if (rows.length > MAX_TRANCHE_APPROVALS) throw new Error("too_many_approvals");
  return rows.map((r) => ({ icpId: r.icp_id, approvalId: r.approval_issue_id, clientKind: r.client_kind, clientRef: r.client_ref, approved: r.approved }));
}

/** Prospecting answered this approval's promotion: its ICP is no longer frozen, even when every bound row is purged later. */
export async function markTranchePromoted(ctx: PluginContext, campaignId: string, approvalId: string): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "campaigns")} SET icp_snapshot = icp_snapshot || jsonb_build_object('promotedAt', now()::text), updated_at = now()
      WHERE id = $1 AND icp_snapshot->>'approvalIssueId' = $2 AND icp_snapshot->>'promotedAt' IS NULL`,
    [campaignId, approvalId],
  );
}

/** Writes `pool_policy` only (W1-14, S3). The caller checked that a signed-in person asked; nothing else writes it. */
export async function savePoolPolicy(ctx: PluginContext, campaign: Pick<CampaignDraft, "id" | "companyId">, policy: Record<string, unknown>): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "campaigns")} SET pool_policy = $3::jsonb, updated_at = now() WHERE id = $1 AND company_id = $2`,
    [campaign.id, campaign.companyId, JSON.stringify(policy)],
  );
}

/**
 * Status and who paused it, in one statement. A pause names the caller (`agent:<id>`, `user:<id>`, `auto`); a resume
 * clears it, so `paused_by` always belongs to the current pause. saveCampaign leaves both mode and pauser alone.
 */
export async function setCampaignStatus(ctx: PluginContext, campaign: Pick<CampaignDraft, "id" | "companyId">, status: CampaignDraft["status"], pausedBy: string | null): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "campaigns")} SET status = $3, paused_by = $4, updated_at = now() WHERE id = $1 AND company_id = $2`,
    [campaign.id, campaign.companyId, status, pausedBy],
  );
}

/** Sets the mode. Only the caller's rule check (kit `agentMaySetMode`: an agent only lowers) stands in front of it. */
export async function setCampaignMode(ctx: PluginContext, campaign: Pick<CampaignDraft, "id" | "companyId">, mode: CampaignMode): Promise<boolean> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "campaigns")} SET autopilot_mode = $3, updated_at = now() WHERE id = $1 AND company_id = $2`,
    [campaign.id, campaign.companyId, mode],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * The UK legitimate-interest assessment (S5-13); only the company owner writes it (worker.ts). Drafts only, and it
 * counts as an edit of the draft. False when no draft of this company matched.
 */
export async function setLiAssessment(ctx: PluginContext, campaign: Pick<CampaignDraft, "id" | "companyId">, text: string | null): Promise<boolean> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "campaigns")} SET li_assessment = $3, edited_at = now(), updated_at = now() WHERE id = $1 AND company_id = $2 AND status = 'draft'`,
    [campaign.id, campaign.companyId, text],
  );
  return (result.rowCount ?? 0) > 0;
}

/** What a change row records (plan PAR-9192 rev. 2, 5.3; migration 023). `b_version` arrives with Stage 5b. */
export const CHANGE_KINDS = ["b_version", "winner", "pause", "resume", "complete", "mode"] as const;
export const CHANGE_STATES = ["proposed", "applied", "rejected", "undone"] as const;
export type CampaignChangeKind = (typeof CHANGE_KINDS)[number];
export type CampaignChangeState = (typeof CHANGE_STATES)[number];

export interface CampaignChange {
  id: string;
  campaignId: string;
  kind: CampaignChangeKind;
  state: CampaignChangeState;
  /** `agent:<id>`, `user:<id>`, `auto`, or `unknown` when the caller is not known. */
  proposedBy: string;
  decidedBy: string | null;
  /** One sentence. */
  reason: string | null;
  /** The numbers the change rested on, e.g. the A/B suggestion behind a winner. */
  evidence: Record<string, unknown> | null;
  /** What changed, e.g. `{ from, to }` for a mode. */
  detail: Record<string, unknown>;
  createdAt: string | null;
  decidedAt: string | null;
}

interface CampaignChangeRow {
  id: string;
  campaign_id: string;
  kind: string;
  state: string;
  proposed_by: string;
  decided_by: string | null;
  reason: string | null;
  evidence: unknown;
  detail: unknown;
  created_at: unknown;
  decided_at: unknown;
}

const CHANGE_COLUMNS = "id, campaign_id, kind, state, proposed_by, decided_by, reason, evidence, detail, created_at, decided_at";

/** Trims a reason to one line of at most 300 characters; blank is none. */
export function changeReason(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const line = value.replace(/\s+/g, " ").trim();
  return line ? line.slice(0, 300) : null;
}

function jsonObject(value: unknown): Record<string, unknown> | null {
  const parsed = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

/**
 * Writes one change row. An applied change (the only state written before Stage 5b) is decided by its proposer at the
 * same moment; a proposed one has no decider yet.
 */
export async function insertCampaignChange(
  ctx: PluginContext,
  input: {
    /** Given when the caller needs the id first (a proposal's approval issue is named after it). */
    id?: string;
    companyId: string;
    campaignId: string;
    kind: CampaignChangeKind;
    state: CampaignChangeState;
    proposedBy: string;
    reason?: string | null;
    evidence?: Record<string, unknown> | null;
    detail?: Record<string, unknown>;
  },
): Promise<string> {
  const id = input.id ?? randomUUID();
  const decided = input.state === "proposed" ? null : input.proposedBy;
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "campaign_changes")}
       (id, company_id, campaign_id, kind, state, proposed_by, decided_by, reason, evidence, detail, decided_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, ${decided ? "now()" : "NULL"})`,
    [
      id, input.companyId, input.campaignId, input.kind, input.state, input.proposedBy, decided, changeReason(input.reason),
      input.evidence ? JSON.stringify(input.evidence) : null, JSON.stringify(input.detail ?? {}),
    ],
  );
  return id;
}

/** Marks an applied change undone (the undo of a B version added while running). False when it is not applied. */
export async function markChangeUndone(ctx: PluginContext, companyId: string, changeId: string): Promise<boolean> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "campaign_changes")} SET state = 'undone', updated_at = now() WHERE company_id = $1 AND id = $2 AND state = 'applied'`,
    [companyId, changeId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Decides a proposal (Stage 5b): applied or rejected, with who decided and the detail as it now stands. Only a row still
 * `proposed` changes, so two deciders at once get one true and one false.
 */
export async function decideCampaignChange(
  ctx: PluginContext,
  companyId: string,
  changeId: string,
  state: "applied" | "rejected",
  decidedBy: string,
  detail: Record<string, unknown>,
): Promise<boolean> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "campaign_changes")} SET state = $3, decided_by = $4, detail = $5::jsonb, decided_at = now(), updated_at = now()
      WHERE company_id = $1 AND id = $2 AND state = 'proposed'`,
    [companyId, changeId, state, decidedBy, JSON.stringify(detail)],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Puts an applied proposal back to proposed, when its B version could not be written after the decision. */
export async function reopenCampaignChange(ctx: PluginContext, companyId: string, changeId: string): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "campaign_changes")} SET state = 'proposed', decided_by = NULL, decided_at = NULL, updated_at = now()
      WHERE company_id = $1 AND id = $2 AND state = 'applied'`,
    [companyId, changeId],
  );
}

/** Replaces an open proposal's detail (its approval issue, who it waits for). */
export async function setProposedChangeDetail(ctx: PluginContext, companyId: string, changeId: string, detail: Record<string, unknown>): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "campaign_changes")} SET detail = $3::jsonb, updated_at = now() WHERE company_id = $1 AND id = $2 AND state = 'proposed'`,
    [companyId, changeId, JSON.stringify(detail)],
  );
}

/** One campaign's changes in this company, newest first. */
export async function listCampaignChanges(ctx: PluginContext, companyId: string, campaignId: string, limit = 100): Promise<CampaignChange[]> {
  const rows = await ctx.db.query<CampaignChangeRow>(
    `SELECT ${CHANGE_COLUMNS}
       FROM ${table(ctx, "campaign_changes")}
      WHERE company_id = $1 AND campaign_id = $2
      ORDER BY created_at DESC, id DESC
      LIMIT $3`,
    [companyId, campaignId, Math.min(Math.max(Math.trunc(limit) || 100, 1), 500)],
  );
  return rows.map((row) => ({
    id: row.id,
    campaignId: row.campaign_id,
    kind: row.kind as CampaignChangeKind,
    state: row.state as CampaignChangeState,
    proposedBy: row.proposed_by,
    decidedBy: row.decided_by ?? null,
    reason: row.reason ?? null,
    evidence: jsonObject(row.evidence),
    detail: jsonObject(row.detail) ?? {},
    createdAt: isoTime(row.created_at),
    decidedAt: isoTime(row.decided_at),
  }));
}

export async function saveCampaign(ctx: PluginContext, campaign: CampaignDraft): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "campaigns")}
        SET name = $2, description = $3, status = $4, from_name = $5, from_local = $6, reply_to = $7,
            audience_tags = $8::jsonb, start_at = $9, end_at = $10, approval_issue_id = $11, winner_variant = $12,
            client_kind = $13, client_ref = $14, client_name = $15, audience_mode = $16, delivery = $17, updated_at = now()
      WHERE id = $1`,
    [
      campaign.id,
      campaign.name,
      campaign.description,
      campaign.status,
      campaign.fromName,
      campaign.fromLocal,
      campaign.replyTo,
      JSON.stringify(campaign.audienceTags),
      campaign.startAt,
      campaign.endAt,
      campaign.approvalIssueId,
      campaign.winnerVariant,
      campaign.clientRef ? campaign.clientKind : null,
      campaign.clientRef,
      campaign.clientRef ? campaign.clientName : null,
      campaign.audienceMode,
      assertDelivery(campaign.delivery),
    ],
  );
}

/**
 * Moves a draft to another client scope (our own work or one of our own brands). Only while it is still a draft: a
 * launch that landed meanwhile keeps its sender. Returns false when nothing changed.
 */
export async function moveDraft(ctx: PluginContext, campaign: Pick<CampaignDraft, "id" | "companyId" | "clientKind" | "clientRef" | "clientName" | "audienceMode">): Promise<boolean> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "campaigns")}
        SET client_kind = $3, client_ref = $4, client_name = $5, audience_mode = $6, updated_at = now()
      WHERE id = $1 AND company_id = $2 AND status = 'draft'`,
    [campaign.id, campaign.companyId, campaign.clientRef ? campaign.clientKind : null, campaign.clientRef, campaign.clientRef ? campaign.clientName : null, campaign.audienceMode],
  );
  return (result.rowCount ?? 0) > 0;
}

/** The draft (or launched) campaign an approval issue belongs to. */
export async function campaignByApprovalIssue(ctx: PluginContext, issueId: string): Promise<CampaignDraft | null> {
  const rows = await ctx.db.query<CampaignRow>(
    `SELECT ${CAMPAIGN_COLUMNS}
       FROM ${table(ctx, "campaigns")} WHERE approval_issue_id = $1 LIMIT 1`,
    [issueId],
  );
  return rows[0] ? mapCampaign(rows[0]) : null;
}

/**
 * Moves the campaign from `fromStatus` to active. False when another launch
 * got there first (the status changed meanwhile), so enrollment runs once.
 */
export async function claimLaunch(ctx: PluginContext, campaign: Pick<CampaignDraft, "id" | "approvedByUserId">, fromStatus: string, approvedByUserId: string | null): Promise<boolean> {
  const res = await ctx.db.execute(
    `UPDATE ${table(ctx, "campaigns")}
        SET status = 'active', launched_at = now(), launch_error = NULL, paused_by = NULL, approved_by_user_id = $3, updated_at = now()
      WHERE id = $1 AND status = $2`,
    [campaign.id, fromStatus, approvedByUserId ?? campaign.approvedByUserId ?? null],
  );
  return (res?.rowCount ?? 0) > 0;
}

/**
 * `claimLaunch` for an ICP campaign (S5-07): only while its launch approval is still the current one, so an edit that
 * cancelled it meanwhile stops the launch. Writes who approved it, and when, on the plan in the same statement.
 */
export async function claimColdLaunch(ctx: PluginContext, campaign: Pick<CampaignDraft, "id" | "approvedByUserId">, fromStatus: string, approvalIssueId: string, approvedByUserId: string | null): Promise<boolean> {
  const by = approvedByUserId ?? campaign.approvedByUserId ?? null;
  const res = await ctx.db.execute(
    `UPDATE ${table(ctx, "campaigns")}
        SET status = 'active', launched_at = now(), launch_error = NULL, paused_by = NULL, approved_by_user_id = $3, updated_at = now(),
            icp_snapshot = CASE WHEN icp_snapshot->'launch'->>'approvedAt' IS NOT NULL THEN icp_snapshot
              ELSE jsonb_set(icp_snapshot, '{launch}', (icp_snapshot->'launch') || jsonb_build_object('approvedAt', now()::text, 'approvedByUserId', $3::text)) END
      WHERE id = $1 AND status = $2 AND approval_issue_id = $4 AND icp_snapshot->'launch'->>'approvalIssueId' = $4`,
    [campaign.id, fromStatus, by, approvalIssueId],
  );
  return (res?.rowCount ?? 0) > 0;
}

/** Why the last launch on approval failed; null clears it. */
export async function setLaunchError(ctx: PluginContext, campaignId: string, error: string | null): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "campaigns")} SET launch_error = $2, updated_at = now() WHERE id = $1`,
    [campaignId, error ? error.slice(0, 500) : null],
  );
}

/**
 * Forgets the approval issue so the draft can be sent for approval again. The
 * client's yes goes with it: it was for the copy that approval showed.
 */
export async function clearApproval(ctx: PluginContext, campaignId: string): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "campaigns")}
        SET approval_issue_id = NULL, launch_error = NULL, client_yes_ref = NULL, client_yes_by = NULL, client_yes_at = NULL, updated_at = now()
      WHERE id = $1`,
    [campaignId],
  );
}

/** Who a launch would have enrolled when approval was requested (see `approval-audience.ts`). */
export async function setApprovalAudience(ctx: PluginContext, campaignId: string, audience: { count: number; hash: string }): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "campaigns")} SET approval_audience_count = $2, approval_audience_hash = $3, updated_at = now() WHERE id = $1`,
    [campaignId, audience.count, audience.hash],
  );
}

/** The ICP criteria and tranche an ICP campaign's approval was asked for with (W1-21, `tranche-approval.ts`). */
export async function setIcpSnapshot(ctx: PluginContext, campaignId: string, snapshot: Record<string, unknown> | null): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "campaigns")} SET icp_snapshot = $2::jsonb, updated_at = now() WHERE id = $1`,
    [campaignId, snapshot ? JSON.stringify(snapshot) : null],
  );
}

/**
 * A launch approval was asked for (S5-07): the approval issue, the audience it showed and the plan, in one statement, so
 * the new issue is never read as a tranche approval. The tranche approval in the same column stays. False when that
 * tranche approval is no longer the stored one, or the campaign is not a draft any more.
 */
export async function setLaunchApproval(ctx: PluginContext, campaignId: string, input: { approvalIssueId: string; trancheApprovalId: string; plan: Record<string, unknown>; audience: { count: number; hash: string } }): Promise<boolean> {
  const res = await ctx.db.execute(
    `UPDATE ${table(ctx, "campaigns")}
        SET approval_issue_id = $2, approval_audience_count = $3, approval_audience_hash = $4, launch_error = NULL,
            icp_snapshot = icp_snapshot || jsonb_build_object('launch', $5::jsonb), updated_at = now()
      WHERE id = $1 AND status = 'draft' AND icp_snapshot->>'approvalIssueId' = $6 AND icp_snapshot->>'approvedAt' IS NOT NULL`,
    [campaignId, input.approvalIssueId, input.audience.count, input.audience.hash, JSON.stringify(input.plan), input.trancheApprovalId],
  );
  return (res?.rowCount ?? 0) > 0;
}

/** Records where the client said yes to this copy and who recorded it; null `ref` clears it. */
export async function setClientYes(ctx: PluginContext, campaignId: string, yes: { ref: string; by: string } | null): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "campaigns")}
        SET client_yes_ref = $2, client_yes_by = $3, client_yes_at = ${yes ? "now()" : "NULL"}, updated_at = now()
      WHERE id = $1`,
    [campaignId, yes?.ref.slice(0, 500) ?? null, yes?.by ?? null],
  );
}

export interface ApprovalIssueRow extends CampaignRow {
  issue_status: string;
  issue_agent_id: string | null;
  issue_user_id: string | null;
}

/** Drafts whose approval issue is done: the launch event may have been missed (events are at-most-once). */
export async function approvedDrafts(ctx: PluginContext, limit = 50): Promise<Array<{ campaign: CampaignDraft; issueAgentId: string | null; issueUserId: string | null }>> {
  const rows = await ctx.db.query<ApprovalIssueRow>(
    `SELECT c.${CAMPAIGN_COLUMNS.split(", ").join(", c.")}, i.status AS issue_status, i.assignee_agent_id AS issue_agent_id, i.assignee_user_id AS issue_user_id
       FROM ${table(ctx, "campaigns")} c JOIN public.issues i ON i.id::text = c.approval_issue_id
      WHERE c.status = 'draft' AND i.status = 'done'
        AND ((c.icp_snapshot->>'approvedAt') IS NULL OR c.icp_snapshot->'launch'->>'approvalIssueId' = c.approval_issue_id)
      ORDER BY c.updated_at
      LIMIT ${Math.max(1, Math.min(limit, 200))}`,
  );
  return rows.map((row) => ({ campaign: mapCampaign(row), issueAgentId: row.issue_agent_id ?? null, issueUserId: row.issue_user_id ?? null }));
}

/** Running enrollments whose step issue was closed without us hearing about it. */
export async function closedStepIssues(ctx: PluginContext, limit = 200): Promise<Array<EnrollmentDraft & { issueStatus: string }>> {
  const rows = await ctx.db.query<EnrollmentRow & { issue_status: string }>(
    `SELECT e.id, e.company_id, e.campaign_id, e.contact_id, e.status, e.step_position, e.variant, e.next_due_at, e.open_issue_id,
            e.sending_key, e.mail_thread_id, e.mail_last_message_id, e.created_at, i.status AS issue_status
       FROM ${table(ctx, "campaign_enrollments")} e JOIN public.issues i ON i.id::text = e.open_issue_id
      WHERE e.status = 'running' AND i.status IN ('done', 'cancelled')
      LIMIT ${Math.max(1, Math.min(limit, 500))}`,
  );
  return rows.map((row) => ({ ...mapEnrollment(row), issueStatus: row.issue_status }));
}

export async function listSteps(ctx: PluginContext, campaignId: string): Promise<CampaignStepDraft[]> {
  const rows = await ctx.db.query<StepRow>(
    `SELECT id, company_id, campaign_id, position, delay_days, subject, body, html_body, variant, channel, template_ref, template_vars, live_from, retired_at
       FROM ${table(ctx, "campaign_steps")} WHERE campaign_id = $1 ORDER BY position, variant`,
    [campaignId],
  );
  return rows.map((row) => ({
    position: row.position,
    delayDays: row.delay_days,
    subject: row.subject,
    body: row.body,
    htmlBody: row.html_body,
    variant: row.variant as "a" | "b",
    channel: row.channel === "sms" || row.channel === "whatsapp" ? row.channel : "email",
    templateRef: row.template_ref ?? null,
    templateVars: asStringList(row.template_vars),
    liveFrom: asIso(row.live_from),
    retiredAt: asIso(row.retired_at),
  }));
}

/** Removes a campaign row by id; used only to undo an insert whose steps could not be written (the host has no multi-statement transaction). */
export async function deleteCampaignRow(ctx: PluginContext, companyId: string, campaignId: string): Promise<void> {
  await ctx.db.execute(`DELETE FROM ${table(ctx, "campaigns")} WHERE company_id = $1 AND id = $2`, [companyId, campaignId]);
}

/** `live`: a B version added to a running campaign, which reaches only people enrolled from now (`live_from`, Stage 5b). */
export async function insertStep(
  ctx: PluginContext,
  input: { companyId: string; campaignId: string; step: CampaignStepDraft; live?: boolean },
): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "campaign_steps")}
      (id, company_id, campaign_id, position, delay_days, subject, body, html_body, variant, channel, template_ref, template_vars, live_from)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, ${input.live ? "now()" : "NULL"})`,
    [
      randomUUID(), input.companyId, input.campaignId, input.step.position, input.step.delayDays, input.step.subject, input.step.body, input.step.htmlBody, input.step.variant,
      input.step.channel ?? "email", input.step.templateRef ?? null, JSON.stringify(input.step.templateVars ?? []),
    ],
  );
}

/**
 * The undo of a B version added while running: from now new people get A at this step, people already on B finish on
 * B (`bVersionReaches`). The row stays for them. False when the step has no such live B version.
 */
export async function retireRunningBVersion(ctx: PluginContext, companyId: string, campaignId: string, position: number): Promise<boolean> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "campaign_steps")} SET retired_at = now()
      WHERE company_id = $1 AND campaign_id = $2 AND position = $3 AND variant = 'b' AND live_from IS NOT NULL AND retired_at IS NULL`,
    [companyId, campaignId, position],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function enrollmentsForContact(ctx: PluginContext, campaignId: string, contactId: string): Promise<EnrollmentDraft[]> {
  const rows = await ctx.db.query<EnrollmentRow>(
    `SELECT ${ENROLLMENT_COLUMNS}
       FROM ${table(ctx, "campaign_enrollments")}
      WHERE campaign_id = $1 AND contact_id = $2`,
    [campaignId, contactId],
  );
  return rows.map(mapEnrollment);
}

export async function insertEnrollment(ctx: PluginContext, enrollment: EnrollmentDraft): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "campaign_enrollments")}
      (id, company_id, campaign_id, contact_id, status, step_position, variant, next_due_at, open_issue_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      enrollment.id,
      enrollment.companyId,
      enrollment.campaignId,
      enrollment.contactId,
      enrollment.status,
      enrollment.stepPosition,
      enrollment.variant,
      enrollment.nextDueAt,
      enrollment.openIssueId,
    ],
  );
}

export async function saveEnrollment(ctx: PluginContext, enrollment: EnrollmentDraft): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "campaign_enrollments")}
        SET status = $2, step_position = $3, variant = $4, next_due_at = $5, open_issue_id = $6, sending_key = $7,
            mail_thread_id = $8, mail_last_message_id = $9, updated_at = now()
      WHERE id = $1`,
    [
      enrollment.id,
      enrollment.status,
      enrollment.stepPosition,
      enrollment.variant,
      enrollment.nextDueAt,
      enrollment.openIssueId,
      enrollment.sendingKey ?? null,
      enrollment.mailThreadId ?? null,
      enrollment.mailLastMessageId ?? null,
    ],
  );
}

export async function dueEnrollments(ctx: PluginContext): Promise<EnrollmentDraft[]> {
  const rows = await ctx.db.query<EnrollmentRow>(
    `SELECT ${ENROLLMENT_COLUMNS}
       FROM ${table(ctx, "campaign_enrollments")}
      WHERE status = 'running' AND open_issue_id IS NULL AND sending_key IS NULL AND next_due_at IS NOT NULL AND next_due_at <= now()
        AND campaign_id IN (SELECT id FROM ${table(ctx, "campaigns")} WHERE status = 'active')`,
  );
  return rows.map(mapEnrollment);
}

// ---------------------------------------------------------------------------
// Cold steps (S5-06, PAR-22265). Each write is one guarded statement: a result can arrive while the request is still being
// queued, so a cold step is never saved from an enrollment that was read earlier.
// ---------------------------------------------------------------------------

/** Marks a due cold step as being sent, before it is requested. False when it moved on meanwhile (stopped, sent, claimed): request nothing. */
export async function claimColdStep(ctx: PluginContext, enrollment: Pick<EnrollmentDraft, "id" | "stepPosition">, key: string): Promise<boolean> {
  const res = await ctx.db.execute(
    `UPDATE ${table(ctx, "campaign_enrollments")} SET sending_key = $2, updated_at = now()
      WHERE id = $1 AND status = 'running' AND step_position = $3 AND sending_key IS NULL AND open_issue_id IS NULL`,
    [enrollment.id, key, enrollment.stepPosition],
  );
  return (res.rowCount ?? 0) > 0;
}

/** The Mailbox cannot send it yet: due again at `retryAt`. An enrollment that stopped meanwhile stays stopped. False when it is not waiting on this key. */
export async function deferColdStep(ctx: PluginContext, enrollmentId: string, key: string, retryAt: string): Promise<boolean> {
  const res = await ctx.db.execute(
    `UPDATE ${table(ctx, "campaign_enrollments")}
        SET sending_key = NULL, next_due_at = CASE WHEN status = 'running' THEN $3::timestamptz ELSE next_due_at END, updated_at = now()
      WHERE id = $1 AND sending_key = $2`,
    [enrollmentId, key, retryAt],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Stops a running enrollment on this step and clears its request. False when it had already moved on. */
export async function stopColdEnrollment(ctx: PluginContext, enrollment: Pick<EnrollmentDraft, "id" | "stepPosition">): Promise<boolean> {
  const res = await ctx.db.execute(
    `UPDATE ${table(ctx, "campaign_enrollments")} SET status = 'stopped', next_due_at = NULL, sending_key = NULL, updated_at = now()
      WHERE id = $1 AND status = 'running' AND step_position = $2`,
    [enrollment.id, enrollment.stepPosition],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Removes a send request that was not sent, so the next attempt is a fresh one with its own checks and attempts. */
export async function dropUnsentRequest(ctx: PluginContext, key: string): Promise<void> {
  await ctx.db.execute(`DELETE FROM ${table(ctx, "outbox")} WHERE key = $1 AND status <> 'done'`, [key]);
}

/**
 * The sweep: an email step marked as being sent for 10 minutes with no request behind it (a crash between the two
 * writes) is due again. Only email keys: an SMS or WhatsApp step keeps its key in the same column and never has an
 * outbox row, so clearing it could send the message twice.
 */
export async function releaseStrandedSteps(ctx: PluginContext): Promise<number> {
  const res = await ctx.db.execute(
    `UPDATE ${table(ctx, "campaign_enrollments")} SET sending_key = NULL, updated_at = now()
      WHERE sending_key LIKE 'campaigns:step:%' AND updated_at < now() - interval '10 minutes'
        AND NOT EXISTS (SELECT 1 FROM ${table(ctx, "outbox")} o WHERE o.key = sending_key)`,
  );
  return res.rowCount ?? 0;
}

/** Cold sends answered `sent` 10 minutes ago whose enrollment never moved on (a crash between the two writes). */
export async function unappliedColdKeys(ctx: PluginContext): Promise<string[]> {
  const rows = await ctx.db.query<{ key: string }>(
    `SELECT o.key
       FROM ${table(ctx, "campaign_enrollments")} e
       JOIN ${table(ctx, "outbox")} o ON o.key = e.sending_key
      WHERE o.status = 'done' AND o.payload->>'cold' = 'true' AND o.settled_at < now() - interval '10 minutes'
      ORDER BY o.settled_at, o.key
      LIMIT 200`,
  );
  return rows.map((row) => row.key);
}

/** Whether this enrollment was ever sent a step: its next one is then a follow-up. */
export async function hasSentStep(ctx: PluginContext, enrollmentId: string): Promise<boolean> {
  const rows = await ctx.db.query<{ id: string }>(`SELECT id FROM ${table(ctx, "campaign_step_events")} WHERE enrollment_id = $1 AND event_type = 'sent' LIMIT 1`, [enrollmentId]);
  return rows.length > 0;
}

/** The company's cold follow-ups due before `before`, in flight or not, oldest first. Throws when the read fails: a first step then waits. */
export async function coldFollowUpsDue(ctx: PluginContext, companyId: string, before: string): Promise<Array<{ enrollmentId: string; stepPosition: number }>> {
  const rows = await ctx.db.query<{ id: string; step_position: number | string }>(
    `SELECT e.id, e.step_position
       FROM ${table(ctx, "campaign_enrollments")} e
       JOIN ${table(ctx, "campaigns")} c ON c.id = e.campaign_id
       LEFT JOIN ${table(ctx, "crm_contacts")} p ON p.id = e.contact_id AND p.company_id = e.company_id
      WHERE e.company_id = $1 AND e.status = 'running' AND e.open_issue_id IS NULL AND e.next_due_at < $2::timestamptz AND c.status = 'active'
        AND (trim(COALESCE(c.icp_id, '')) <> '' OR EXISTS (SELECT 1 FROM unnest(p.tags) AS t(tag) WHERE lower(trim(t.tag)) LIKE 'outbound:%'))
        AND EXISTS (SELECT 1 FROM ${table(ctx, "campaign_steps")} s WHERE s.campaign_id = e.campaign_id AND s.position = e.step_position AND s.channel = 'email')
        AND EXISTS (SELECT 1 FROM ${table(ctx, "campaign_step_events")} v WHERE v.enrollment_id = e.id AND v.event_type = 'sent')
      ORDER BY e.next_due_at, e.id
      LIMIT 1000`,
    [companyId, before],
  );
  return rows.map((row) => ({ enrollmentId: row.id, stepPosition: Number(row.step_position) }));
}

/** The CRM country of a contact, as a code where the CRM holds a known name for it. Throws when the read fails. */
export async function contactCountry(ctx: PluginContext, companyId: string, contactId: string): Promise<string | null> {
  const rows = await ctx.db.query<{ country: string | null }>(`SELECT country FROM ${table(ctx, "crm_contacts")} WHERE company_id = $1 AND deleted = false AND id = $2`, [companyId, contactId]);
  const country = (rows[0]?.country ?? "").trim().toUpperCase();
  if (!country) return null;
  return Object.keys(COUNTRY_ALIASES).find((code) => COUNTRY_ALIASES[code]!.includes(country)) ?? country;
}

export async function enrollmentByIssue(ctx: PluginContext, issueId: string): Promise<EnrollmentDraft | null> {
  const rows = await ctx.db.query<EnrollmentRow>(
    `SELECT ${ENROLLMENT_COLUMNS}
       FROM ${table(ctx, "campaign_enrollments")}
      WHERE open_issue_id = $1 AND status = 'running' LIMIT 1`,
    [issueId],
  );
  return rows[0] ? mapEnrollment(rows[0]) : null;
}

export async function enrollmentById(ctx: PluginContext, id: string): Promise<EnrollmentDraft | null> {
  const rows = await ctx.db.query<EnrollmentRow>(
    `SELECT ${ENROLLMENT_COLUMNS}
       FROM ${table(ctx, "campaign_enrollments")} WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows[0] ? mapEnrollment(rows[0]) : null;
}

/** Moves only the next due time of a running enrollment (never touches a send in flight). */
export async function pushEnrollmentDue(ctx: PluginContext, id: string, nextDueAt: string): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "campaign_enrollments")} SET next_due_at = $2, updated_at = now() WHERE id = $1 AND status = 'running'`,
    [id, nextDueAt],
  );
}

/** Stops one running enrollment. */
export async function stopEnrollment(ctx: PluginContext, id: string): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "campaign_enrollments")} SET status = 'stopped', next_due_at = NULL, updated_at = now() WHERE id = $1 AND status = 'running'`,
    [id],
  );
}

export async function stopEnrollmentsForContact(ctx: PluginContext, companyId: string, contactId: string): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "campaign_enrollments")}
        SET status = 'stopped', updated_at = now()
      WHERE company_id = $1 AND contact_id = $2 AND status = 'running'`,
    [companyId, contactId],
  );
}

export async function campaignStats(ctx: PluginContext, campaignId: string): Promise<{ enrolled: number; running: number; done: number }> {
  const rows = await ctx.db.query<{ status: string; count: string | number }>(
    `SELECT status, count(*) AS count
       FROM ${table(ctx, "campaign_enrollments")}
      WHERE campaign_id = $1
      GROUP BY status`,
    [campaignId],
  );
  const stats = { enrolled: 0, running: 0, done: 0 };
  for (const row of rows) {
    const count = Number(row.count ?? 0);
    stats.enrolled += count;
    if (row.status === "running") stats.running = count;
    if (row.status === "done") stats.done = count;
  }
  return stats;
}

export interface EnrollmentView {
  contactId: string;
  /** From the CRM projection; null when the contact is no longer there. */
  name: string | null;
  status: string;
  stepPosition: number;
  variant: string;
  nextDueAt: string | null;
  /** A step task is open and waits for the agent. */
  waiting: boolean;
  /** The Mailbox is sending the step email now. */
  sending: boolean;
}

/** A campaign's enrollments for the detail view: running ones first, soonest due first. */
export async function enrollmentViews(ctx: PluginContext, campaignId: string, limit = 500): Promise<EnrollmentView[]> {
  const rows = await ctx.db.query<{
    contact_id: string; status: string; step_position: number; variant: string | null; next_due_at: unknown;
    open_issue_id: string | null; sending_key: string | null; name: string | null;
  }>(
    `SELECT e.contact_id, e.status, e.step_position, e.variant, e.next_due_at, e.open_issue_id, e.sending_key, c.name
       FROM ${table(ctx, "campaign_enrollments")} e
       LEFT JOIN ${table(ctx, "crm_contacts")} c ON c.id = e.contact_id
      WHERE e.campaign_id = $1
      ORDER BY (e.status = 'running') DESC, e.next_due_at ASC NULLS LAST, e.created_at
      LIMIT ${Math.max(1, Math.min(limit, 1000))}`,
    [campaignId],
  );
  return rows.map((row) => ({
    contactId: row.contact_id,
    name: row.name ?? null,
    status: row.status,
    stepPosition: Number(row.step_position),
    variant: row.variant ?? "a",
    nextDueAt: isoTime(row.next_due_at),
    waiting: Boolean(row.open_issue_id),
    sending: Boolean(row.sending_key),
  }));
}

/**
 * Contacts from the local CRM projection (fed by CRM events). A plugin may not
 * read the CRM schema directly. Tag matching is case-insensitive; an empty tag
 * list means every contact.
 */
export async function crmContactsByTags(
  ctx: PluginContext,
  companyId: string,
  tags: string[],
): Promise<AudienceContact[]> {
  const rows = await listCrmContacts(ctx, ctx.db.namespace, companyId);
  const wanted = new Set(tags.map((tag) => tag.toLowerCase()));
  return rows
    .map((row) => ({ id: row.id, name: row.name, tags: row.tags ?? [], emails: row.emails ?? [], phones: row.phones ?? [] }))
    .filter((contact) => wanted.size === 0 || contact.tags.some((tag) => wanted.has(tag.toLowerCase())));
}

export async function crmContactsByIds(
  ctx: PluginContext,
  companyId: string,
  ids: string[],
): Promise<AudienceContact[]> {
  const rows = await listCrmContacts(ctx, ctx.db.namespace, companyId, { ids });
  return rows.map((row) => ({ id: row.id, name: row.name, tags: row.tags ?? [], emails: row.emails ?? [], phones: row.phones ?? [] }));
}

export interface AudienceContact {
  id: string;
  name: string;
  tags: string[];
  emails: string[];
  phones: string[];
}

/**
 * The contacts a launch enrolls, from the campaign's audience mode: tagged CRM
 * contacts, the contacts at the client company (narrowed by tags when set),
 * or the client contact alone.
 */
export async function audienceContacts(ctx: PluginContext, companyId: string, campaign: CampaignDraft): Promise<AudienceContact[]> {
  const source = audienceSource(campaign);
  // A client list is never our CRM contacts: its members, as `member:<id>`, and nobody without a client (F16).
  if (source.kind === "list") return source.client ? audienceMemberContacts(ctx, companyId, source.client) : [];
  if (source.kind === "contact") return crmContactsByIds(ctx, companyId, [source.contactId]);
  if (source.kind === "company-contacts") {
    const rows = await listCrmContactsAtCompany(ctx, ctx.db.namespace, companyId, source.crmCompanyId);
    return rows
      .map((row) => ({ id: row.id, name: row.name, tags: row.tags ?? [], emails: row.emails ?? [], phones: row.phones ?? [] }))
      .filter((contact) => matchesAudience(contact.tags, source.tags));
  }
  return crmContactsByTags(ctx, companyId, source.tags);
}

export interface ClientCampaignCounts {
  total: number;
  active: number;
  enrolledContacts: number;
  dueSteps: number;
}

/** Counts for the CRM client workspace: campaigns, distinct enrolled contacts, and steps due now. */
export async function clientCampaignCounts(ctx: PluginContext, companyId: string, scope: ClientScope): Promise<ClientCampaignCounts> {
  const campaignWhere = clientWhere(scope, 2);
  const campaigns = await ctx.db.query<{ total: string | number; active: string | number }>(
    `SELECT count(*) AS total, count(*) FILTER (WHERE status = 'active') AS active
       FROM ${table(ctx, "campaigns")}
      WHERE company_id = $1 AND ${campaignWhere.sql}`,
    [companyId, ...campaignWhere.params],
  );
  const enrollmentWhere = clientWhere(scope, 2, "c");
  const enrollments = await ctx.db.query<{ enrolled: string | number; due: string | number }>(
    `SELECT count(DISTINCT e.contact_id) AS enrolled,
            count(*) FILTER (WHERE e.status = 'running' AND e.next_due_at IS NOT NULL AND e.next_due_at <= now()) AS due
       FROM ${table(ctx, "campaign_enrollments")} e
       JOIN ${table(ctx, "campaigns")} c ON c.id = e.campaign_id
      WHERE c.company_id = $1 AND ${enrollmentWhere.sql}`,
    [companyId, ...enrollmentWhere.params],
  );
  return {
    total: Number(campaigns[0]?.total ?? 0),
    active: Number(campaigns[0]?.active ?? 0),
    enrolledContacts: Number(enrollments[0]?.enrolled ?? 0),
    dueSteps: Number(enrollments[0]?.due ?? 0),
  };
}

export async function campaignFunnel(ctx: PluginContext, campaignId: string): Promise<{ byStep: Array<{ stepPosition: number; variant: string; count: number }>; completed: number; stopped: number }> {
  const rows = await ctx.db.query<{ step_position: number; variant: string; count: string | number }>(
    `SELECT step_position, variant, count(*) AS count
       FROM ${table(ctx, "campaign_enrollments")}
      WHERE campaign_id = $1 AND status = 'running'
      GROUP BY step_position, variant
      ORDER BY step_position, variant`,
    [campaignId],
  );
  const done = await ctx.db.query<{ count: string | number }>(
    `SELECT count(*) AS count FROM ${table(ctx, "campaign_enrollments")} WHERE campaign_id = $1 AND status = 'done'`,
    [campaignId],
  );
  const stopped = await ctx.db.query<{ count: string | number }>(
    `SELECT count(*) AS count FROM ${table(ctx, "campaign_enrollments")} WHERE campaign_id = $1 AND status = 'stopped'`,
    [campaignId],
  );
  return {
    byStep: rows.map((row) => ({ stepPosition: row.step_position, variant: row.variant, count: Number(row.count ?? 0) })),
    completed: Number(done[0]?.count ?? 0),
    stopped: Number(stopped[0]?.count ?? 0),
  };
}

export async function insertStepEvent(
  ctx: PluginContext,
  input: { companyId: string; campaignId: string; enrollmentId: string; stepPosition: number; eventType: string },
): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "campaign_step_events")}
      (id, company_id, campaign_id, enrollment_id, step_position, event_type)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [randomUUID(), input.companyId, input.campaignId, input.enrollmentId, input.stepPosition, input.eventType],
  );
}

/** What happened at one step: counts of each kind of step event. Opens and clicks exist only when tracking is on at the provider (or a person recorded them). */
export interface StepStats {
  stepPosition: number;
  opens: number;
  clicks: number;
  sent: number;
  delivered: number;
  replies: number;
  /** Hard bounces (a soft bounce is counted apart: the address may well work next time). */
  bounces: number;
  softBounces: number;
  complaints: number;
  unsubscribes: number;
}

/** One step version's counts. `variant` is the step version: "a" (the original; events with no version recorded count here) or "b". */
export interface StepVersionStats extends StepStats {
  variant: string;
}

export interface StepStatsRange {
  /** Only events at or after this time (ISO date or timestamp). */
  from?: string;
  /** Only events before this time (ISO date or timestamp). */
  to?: string;
}

function emptyStats(stepPosition: number): StepStats {
  return { stepPosition, opens: 0, clicks: 0, sent: 0, delivered: 0, replies: 0, bounces: 0, softBounces: 0, complaints: 0, unsubscribes: 0 };
}

function addEventCount(step: StepStats, eventType: string, count: number): void {
  if (eventType === "open") step.opens += count;
  if (eventType === "click") step.clicks += count;
  if (eventType === "sent") step.sent += count;
  if (eventType === "delivered") step.delivered += count;
  if (eventType === "reply") step.replies += count;
  if (eventType === "bounce") step.bounces += count;
  if (eventType === "soft_bounce") step.softBounces += count;
  if (eventType === "complaint") step.complaints += count;
  if (eventType === "unsubscribe") step.unsubscribes += count;
}

export function rangeSql(range: StepStatsRange | undefined, first: number): { sql: string; params: string[] } {
  const params: string[] = [];
  let sql = "";
  for (const [key, op] of [["from", ">="], ["to", "<"]] as const) {
    const value = range?.[key];
    if (value == null || value === "") continue;
    if (Number.isNaN(Date.parse(value))) throw new Error(`${key} is not a valid date`);
    // A bare date is midnight UTC, whatever the database session timezone is.
    params.push(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
    sql += ` AND occurred_at ${op} $${first + params.length - 1}::timestamptz`;
  }
  return { sql, params };
}

export async function stepEventStats(ctx: PluginContext, campaignId: string, range?: StepStatsRange): Promise<Array<StepStats>> {
  const when = rangeSql(range, 2);
  const rows = await ctx.db.query<{ step_position: number; event_type: string; count: string | number }>(
    `SELECT step_position, event_type, count(*) AS count
       FROM ${table(ctx, "campaign_step_events")}
      WHERE campaign_id = $1${when.sql}
      GROUP BY step_position, event_type
      ORDER BY step_position`,
    [campaignId, ...when.params],
  );
  const byStep = new Map<number, StepStats>();
  for (const row of rows) {
    const step = byStep.get(row.step_position) ?? emptyStats(row.step_position);
    addEventCount(step, row.event_type, Number(row.count ?? 0));
    byStep.set(row.step_position, step);
  }
  return [...byStep.values()];
}

/** The same counts split by step version (A and B), optionally inside a date range. Summing both versions of a step gives `stepEventStats`. */
export async function stepEventStatsByVersion(ctx: PluginContext, campaignId: string, range?: StepStatsRange): Promise<Array<StepVersionStats>> {
  const when = rangeSql(range, 2);
  const rows = await ctx.db.query<{ step_position: number; variant: string; event_type: string; count: string | number }>(
    `SELECT step_position, coalesce(variant, 'a') AS variant, event_type, count(*) AS count
       FROM ${table(ctx, "campaign_step_events")}
      WHERE campaign_id = $1${when.sql}
      GROUP BY step_position, coalesce(variant, 'a'), event_type
      ORDER BY step_position, 2`,
    [campaignId, ...when.params],
  );
  const byKey = new Map<string, StepVersionStats>();
  for (const row of rows) {
    const key = `${row.step_position}:${row.variant}`;
    const step = byKey.get(key) ?? { ...emptyStats(row.step_position), variant: row.variant };
    addEventCount(step, row.event_type, Number(row.count ?? 0));
    byKey.set(key, step);
  }
  return [...byKey.values()];
}

export async function setStepHtml(
  ctx: PluginContext,
  input: { companyId: string; campaignId: string; position: number; variant: string; html: string },
): Promise<boolean> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "campaign_steps")}
        SET html_body = $5
      WHERE company_id = $1 AND campaign_id = $2 AND position = $3 AND variant = $4`,
    [input.companyId, input.campaignId, input.position, input.variant, input.html],
  );
  return result != null;
}

export async function updateStepText(
  ctx: PluginContext,
  input: { companyId: string; campaignId: string; position: number; variant: string; subject?: string; body?: string },
): Promise<boolean> {
  const sets: string[] = [];
  const values: unknown[] = [input.companyId, input.campaignId, input.position, input.variant];
  if (input.subject !== undefined) { values.push(input.subject); sets.push(`subject = $${values.length}`); }
  if (input.body !== undefined) { values.push(input.body); sets.push(`body = $${values.length}`); }
  if (sets.length === 0) return false;
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "campaign_steps")}
        SET ${sets.join(", ")}
      WHERE company_id = $1 AND campaign_id = $2 AND position = $3 AND variant = $4`,
    values,
  );
  return result != null;
}

export interface CampaignTemplateRow {
  id: string;
  company_id: string;
  name: string;
  description: string;
  steps: unknown;
}

export async function insertCampaignTemplate(ctx: PluginContext, row: CampaignTemplateRow): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "campaign_templates")} (id, company_id, name, description, steps)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [row.id, row.company_id, row.name, row.description, JSON.stringify(row.steps ?? [])],
  );
}

export async function listCampaignTemplates(ctx: PluginContext, companyId: string): Promise<CampaignTemplateRow[]> {
  return ctx.db.query<CampaignTemplateRow>(
    `SELECT id, company_id, name, description, steps
       FROM ${table(ctx, "campaign_templates")} WHERE company_id = $1 ORDER BY name`,
    [companyId],
  );
}

export async function getCampaignTemplate(ctx: PluginContext, id: string): Promise<CampaignTemplateRow | null> {
  const rows = await ctx.db.query<CampaignTemplateRow>(
    `SELECT id, company_id, name, description, steps
       FROM ${table(ctx, "campaign_templates")} WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Mailbox sends and replies
// ---------------------------------------------------------------------------

/** What a step event can be (the table's check, widened in 014 for the provider's complaint and soft bounce). */
export type StepEventType = "open" | "click" | "sent" | "reply" | "bounce" | "unsubscribe" | "skipped" | "delivered" | "failed" | "soft_bounce" | "complaint";

/** A step event recorded once per source (a Mailbox result or message may arrive twice). */
export async function insertStepEventOnce(
  ctx: PluginContext,
  input: {
    companyId: string;
    campaignId: string;
    enrollmentId: string;
    stepPosition: number;
    eventType: StepEventType;
    variant: string;
    sourceKey: string;
    meta?: Record<string, unknown> | null;
  },
): Promise<boolean> {
  const res = await ctx.db.execute(
    `INSERT INTO ${table(ctx, "campaign_step_events")}
      (id, company_id, campaign_id, enrollment_id, step_position, event_type, variant, source_key, meta)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
     ON CONFLICT (source_key) WHERE source_key IS NOT NULL DO NOTHING`,
    [
      randomUUID(),
      input.companyId,
      input.campaignId,
      input.enrollmentId,
      input.stepPosition,
      input.eventType,
      input.variant,
      input.sourceKey,
      input.meta ? JSON.stringify(input.meta) : null,
    ],
  );
  return (res?.rowCount ?? 0) > 0;
}

export interface SentEvent {
  enrollmentId: string;
  stepPosition: number;
  variant: string;
  occurredAt: string;
  meta: Record<string, unknown>;
}

interface SentRow { enrollment_id: string; step_position: number; variant: string | null; occurred_at: unknown; meta: unknown }

function sentEvent(row: SentRow): SentEvent {
  return {
    enrollmentId: row.enrollment_id,
    stepPosition: Number(row.step_position),
    variant: row.variant ?? "a",
    occurredAt: asIso(row.occurred_at) ?? "",
    meta: row.meta && typeof row.meta === "object" ? (row.meta as Record<string, unknown>) : typeof row.meta === "string" ? ((parseJson(row.meta) as Record<string, unknown>) ?? {}) : {},
  };
}

/** The latest step each of these enrollments was emailed, newest first. */
export async function latestSends(ctx: PluginContext, companyId: string, enrollmentIds: string[]): Promise<SentEvent[]> {
  if (enrollmentIds.length === 0) return [];
  const rows = await ctx.db.query<SentRow>(
    `SELECT enrollment_id, step_position, variant, occurred_at, meta
       FROM ${table(ctx, "campaign_step_events")}
      WHERE company_id = $1 AND event_type = 'sent' AND enrollment_id = ANY(${textArrayParam(2)})
      ORDER BY occurred_at DESC
      LIMIT 50`,
    [companyId, JSON.stringify(enrollmentIds)],
  );
  return rows.map(sentEvent);
}

/**
 * The campaign emails sent to one address since `sinceIso`, newest first. A reply to a provider send has no thread to find its campaign by, so it is
 * matched against these (their Reply-To and subject are in each event's `meta`).
 */
export async function sendsToAddress(ctx: PluginContext, companyId: string, email: string, sinceIso: string, limit = 20): Promise<SentEvent[]> {
  const rows = await ctx.db.query<SentRow>(
    `SELECT enrollment_id, step_position, variant, occurred_at, meta
       FROM ${table(ctx, "campaign_step_events")}
      WHERE company_id = $1 AND event_type = 'sent' AND lower(meta ->> 'to') = $2 AND occurred_at >= $3::timestamptz
      ORDER BY occurred_at DESC
      LIMIT ${Math.max(1, Math.min(limit, 100))}`,
    [companyId, email.trim().toLowerCase(), sinceIso],
  );
  return rows.map(sentEvent);
}

/** The `sent` event of one send (by the send's key), for the address and variant it went out with. */
export async function sentEventByKey(ctx: PluginContext, companyId: string, sendKey: string): Promise<SentEvent | null> {
  const rows = await ctx.db.query<SentRow>(
    `SELECT enrollment_id, step_position, variant, occurred_at, meta
       FROM ${table(ctx, "campaign_step_events")}
      WHERE company_id = $1 AND source_key = $2 LIMIT 1`,
    [companyId, `sent:${sendKey}`],
  );
  return rows[0] ? sentEvent(rows[0]) : null;
}

/** Projected CRM contacts with this address (case-insensitive). */
export async function crmContactsByEmail(ctx: PluginContext, companyId: string, email: string): Promise<Array<{ id: string; name: string; emails: string[] }>> {
  return ctx.db.query<{ id: string; name: string; emails: string[] }>(
    `SELECT id, name, emails
       FROM ${table(ctx, "crm_contacts")}
      WHERE company_id = $1 AND deleted = false
        AND EXISTS (SELECT 1 FROM unnest(emails) AS e(value) WHERE lower(trim(e.value)) = $2)
      ORDER BY updated_at, id
      LIMIT 10`,
    [companyId, email.trim().toLowerCase()],
  );
}

/** Every enrollment (any status) of these contacts. */
export async function enrollmentsForContacts(ctx: PluginContext, companyId: string, contactIds: string[]): Promise<EnrollmentDraft[]> {
  if (contactIds.length === 0) return [];
  const rows = await ctx.db.query<EnrollmentRow>(
    `SELECT ${ENROLLMENT_COLUMNS}
       FROM ${table(ctx, "campaign_enrollments")}
      WHERE company_id = $1 AND contact_id = ANY(${textArrayParam(2)})
      ORDER BY updated_at DESC
      LIMIT 50`,
    [companyId, JSON.stringify(contactIds)],
  );
  return rows.map(mapEnrollment);
}

/** A stable stand-in for an address after an erasure: the plain address is gone, the opt-out still holds. */
export function addressHash(address: string): string {
  return `sha256:${createHash("sha256").update(address.trim().toLowerCase()).digest("hex")}`;
}

/**
 * Which of these addresses may not get a campaign from this sender. A hard bounce
 * (`all`) stops every sender; an unsubscribe or complaint stops the sender it was
 * on, and every sender when the row has no sender (a row from before 0.6). An
 * address erased on request is found by its hash.
 */
export async function suppressedEmails(ctx: PluginContext, companyId: string, emails: string[], senderKey: string): Promise<Set<string>> {
  const wanted = [...new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean))];
  if (wanted.length === 0) return new Set();
  const origin = new Map<string, string>();
  for (const email of wanted) {
    origin.set(email, email);
    origin.set(addressHash(email), email);
  }
  const rows = await ctx.db.query<{ email: string; scope: string; sender_key: string | null }>(
    `SELECT email, scope, sender_key FROM ${table(ctx, "suppressions")} WHERE company_id = $1 AND email = ANY(${textArrayParam(2)})`,
    [companyId, JSON.stringify([...origin.keys()])],
  );
  const blocked = new Set<string>();
  for (const row of rows) {
    if (!suppressionBlocks({ scope: row.scope === "all" ? "all" : "marketing", senderKey: row.sender_key || null }, { marketing: true, senderKey })) continue;
    const email = origin.get(row.email);
    if (email) blocked.add(email);
  }
  return blocked;
}

/**
 * For an icp (cold) campaign (B3): an address on ANY sender's list, in any scope, is out. That covers an unsubscribe
 * from another sender, a CRM opt-out (it arrives as `contact.suppressed`) and an erasure (kept as the address hash).
 * Throws on a failed read: the caller fails closed (S6).
 */
export async function suppressedEmailsAnySender(ctx: PluginContext, companyId: string, emails: string[]): Promise<Set<string>> {
  const wanted = [...new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean))];
  if (wanted.length === 0) return new Set();
  const origin = new Map<string, string>();
  for (const email of wanted) {
    origin.set(email, email);
    origin.set(addressHash(email), email);
  }
  const rows = await ctx.db.query<{ email: string }>(
    `SELECT DISTINCT email FROM ${table(ctx, "suppressions")} WHERE company_id = $1 AND email = ANY(${textArrayParam(2)})`,
    [companyId, JSON.stringify([...origin.keys()])],
  );
  const blocked = new Set<string>();
  for (const row of rows) {
    const email = origin.get(row.email);
    if (email) blocked.add(email);
  }
  return blocked;
}

/** The suppressed-domain rows a send for `senderKey` must honour (empty sender = every sender), or every row when `senderKey` is null (an icp campaign: any sender, B3). */
export async function suppressedDomainRows(ctx: PluginContext, companyId: string, senderKey: string | null): Promise<SuppressedDomain[]> {
  const rows = senderKey === null
    ? await ctx.db.query<SuppressedDomainRow>(`SELECT company_id, domain, sender_key, reason, source, created_by, created_at FROM ${table(ctx, "suppressed_domains")} WHERE company_id = $1 ORDER BY domain, sender_key`, [companyId])
    : await ctx.db.query<SuppressedDomainRow>(`SELECT company_id, domain, sender_key, reason, source, created_by, created_at FROM ${table(ctx, "suppressed_domains")} WHERE company_id = $1 AND sender_key IN ('', $2) ORDER BY domain, sender_key`, [companyId, senderKey]);
  return rows.map(mapSuppressedDomain);
}

/** Adds a domain row; false when the domain was already on that sender's list. */
export async function addSuppressedDomain(ctx: PluginContext, input: { companyId: string; domain: string; senderKey: string; reason: string; source: string; createdBy: string | null }): Promise<boolean> {
  const res = await ctx.db.execute(
    `INSERT INTO ${table(ctx, "suppressed_domains")} (company_id, domain, sender_key, reason, source, created_by) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (company_id, domain, sender_key) DO NOTHING`,
    [input.companyId, input.domain, input.senderKey, input.reason, input.source, input.createdBy],
  );
  return (res?.rowCount ?? 0) > 0;
}

export async function removeSuppressedDomain(ctx: PluginContext, companyId: string, domain: string, senderKey: string): Promise<boolean> {
  const res = await ctx.db.execute(`DELETE FROM ${table(ctx, "suppressed_domains")} WHERE company_id = $1 AND domain = $2 AND sender_key = $3`, [companyId, domain, senderKey]);
  return (res?.rowCount ?? 0) > 0;
}

/** Domain rows made since `sinceIso` by `source`, for the hourly re-announce. */
export async function ownSuppressedDomainsSince(ctx: PluginContext, source: string, sinceIso: string, limit = 200): Promise<SuppressedDomain[]> {
  const rows = await ctx.db.query<SuppressedDomainRow>(
    `SELECT company_id, domain, sender_key, reason, source, created_by, created_at FROM ${table(ctx, "suppressed_domains")} WHERE source = $1 AND created_at >= $2::timestamptz ORDER BY created_at LIMIT ${Math.max(1, Math.min(limit, 1000))}`,
    [source, sinceIso],
  );
  return rows.map(mapSuppressedDomain);
}

/** The domains of the CRM companies each contact is linked to (`account_ids`), by contact id. Deleted companies and empty domains are left out. */
export async function companyDomainsByContact(ctx: PluginContext, companyId: string, contactIds: string[]): Promise<Map<string, string[]>> {
  const ids = [...new Set(contactIds.filter((id) => !id.startsWith("member:")))];
  const out = new Map<string, string[]>();
  if (ids.length === 0) return out;
  const rows = await ctx.db.query<{ id: string; domain: string }>(
    `SELECT c.id, co.domain FROM ${table(ctx, "crm_contacts")} c JOIN ${table(ctx, "crm_companies")} co ON co.id = ANY(c.account_ids) AND co.company_id = c.company_id
      WHERE c.company_id = $1 AND c.deleted = false AND co.deleted = false AND co.domain IS NOT NULL AND co.domain <> '' AND c.id = ANY(${textArrayParam(2)})`,
    [companyId, JSON.stringify(ids)],
  );
  for (const row of rows) out.set(row.id, [...(out.get(row.id) ?? []), row.domain]);
  return out;
}

export async function isSuppressed(ctx: PluginContext, companyId: string, email: string, senderKey: string): Promise<boolean> {
  return (await suppressedEmails(ctx, companyId, [email], senderKey)).has(email.trim().toLowerCase());
}

export interface SuppressionInput {
  companyId: string;
  email: string;
  reason: CampaignSuppressionReason;
  /** marketing: campaigns and sequences only; all: a hard bounce stops every email. */
  scope: "marketing" | "all";
  /** The plugin that saw it. */
  source: string;
  contactId: string | null;
  campaignId: string | null;
  /** Whose list: `own`, `company:<id>`, `contact:<id>`; empty is every sender (the old company-wide row). */
  senderKey: string;
}

/**
 * Stores a suppression once per address and sender. A later hard bounce widens a
 * marketing-only row to all mail. True when the address was new for that sender.
 */
export async function addSuppression(ctx: PluginContext, input: SuppressionInput): Promise<boolean> {
  const email = input.email.trim().toLowerCase();
  const res = await ctx.db.execute(
    `INSERT INTO ${table(ctx, "suppressions")} (company_id, email, reason, scope, source, contact_id, campaign_id, sender_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (company_id, email, sender_key) DO NOTHING`,
    [input.companyId, email, input.reason, input.scope, input.source, input.contactId, input.campaignId, input.senderKey],
  );
  const created = (res?.rowCount ?? 0) > 0;
  if (input.scope === "all") {
    await ctx.db.execute(
      `UPDATE ${table(ctx, "suppressions")} SET scope = 'all', updated_at = now() WHERE company_id = $1 AND email = $2 AND scope = 'marketing'`,
      [input.companyId, email],
    );
  }
  return created;
}

export interface SuppressionRow {
  company_id: string;
  email: string;
  reason: CampaignSuppressionReason;
  scope: "marketing" | "all";
  source: string;
  contact_id: string | null;
  sender_key?: string | null;
  created_at: unknown;
}

/** Suppressions this plugin found since `sinceIso`, re-announced hourly because events are at-most-once. */
export async function ownSuppressionsSince(ctx: PluginContext, source: string, sinceIso: string, limit = 200): Promise<SuppressionRow[]> {
  return ctx.db.query<SuppressionRow>(
    `SELECT company_id, email, reason, scope, source, contact_id, sender_key, created_at
       FROM ${table(ctx, "suppressions")}
      WHERE source = $1 AND created_at >= $2::timestamptz
      ORDER BY created_at
      LIMIT ${Math.max(1, Math.min(limit, 1000))}`,
    [source, sinceIso],
  );
}

/**
 * How many addresses may not get this page's campaigns: that sender's rows, rows with no
 * sender (legacy, block every sender) and hard bounces (`scope = 'all'`), as the kit's
 * `suppressionBlocks` decides. Another sender's unsubscribe is not counted.
 */
export async function suppressionCount(ctx: PluginContext, companyId: string, senderKey: string = OWN_SENDER): Promise<number> {
  const rows = await ctx.db.query<{ n: string | number }>(
    `SELECT count(DISTINCT email)::text AS n FROM ${table(ctx, "suppressions")}
      WHERE company_id = $1 AND (scope = 'all' OR sender_key IS NULL OR sender_key = '' OR sender_key = $2)`,
    [companyId, senderKey],
  );
  return Number(rows[0]?.n ?? 0);
}

/** The same count for SMS and WhatsApp numbers ("Do not contact"), per channel, for this sender. */
export async function channelSuppressionCount(ctx: PluginContext, companyId: string, senderKey: string = OWN_SENDER): Promise<{ sms: number; whatsapp: number }> {
  const rows = await ctx.db.query<{ channel: string; n: string | number }>(
    `SELECT channel, count(DISTINCT address)::text AS n FROM ${table(ctx, "channel_suppressions")}
      WHERE company_id = $1 AND (scope = 'all' OR sender_key IS NULL OR sender_key = '' OR sender_key = $2)
      GROUP BY channel`,
    [companyId, senderKey],
  );
  const by = (channel: string) => Number(rows.find((row) => row.channel === channel)?.n ?? 0);
  return { sms: by("sms"), whatsapp: by("whatsapp") };
}

/** Running enrollments of a contact that still wait on a step issue. */
export async function openStepIssuesForContact(ctx: PluginContext, companyId: string, contactId: string): Promise<Array<{ id: string; open_issue_id: string }>> {
  return ctx.db.query<{ id: string; open_issue_id: string }>(
    `SELECT id, open_issue_id FROM ${table(ctx, "campaign_enrollments")}
      WHERE company_id = $1 AND contact_id = $2 AND status = 'running' AND open_issue_id IS NOT NULL`,
    [companyId, contactId],
  );
}

/** Sends and replies per variant, in send order, for the A/B suggestion. */
export async function abEvents(
  ctx: PluginContext,
  campaignId: string,
): Promise<Array<{ enrollment_id: string; step_position: number; event_type: string; variant: string | null; occurred_at: unknown }>> {
  return ctx.db.query(
    `SELECT enrollment_id, step_position, event_type, variant, occurred_at
       FROM ${table(ctx, "campaign_step_events")}
      WHERE campaign_id = $1 AND event_type = ANY(${textArrayParam(2)})
      ORDER BY occurred_at
      LIMIT 20000`,
    [campaignId, JSON.stringify(["sent", "reply"])],
  );
}

/** Running enrollments whose step email the outbox gave up on. */
export async function enrollmentsWithFailedSend(ctx: PluginContext): Promise<Array<EnrollmentDraft & { lastError: string | null; cold: boolean }>> {
  const rows = await ctx.db.query<EnrollmentRow & { last_error: string | null; cold?: string | null }>(
    `SELECT e.id, e.company_id, e.campaign_id, e.contact_id, e.status, e.step_position, e.variant, e.next_due_at, e.open_issue_id,
            e.sending_key, e.mail_thread_id, e.mail_last_message_id, e.created_at, o.last_error,
            o.payload->>'cold' AS cold
       FROM ${table(ctx, "campaign_enrollments")} e
       JOIN ${table(ctx, "outbox")} o ON o.key = e.sending_key
      WHERE e.status = 'running' AND o.status = 'failed'
      LIMIT 200`,
  );
  return rows.map((row) => ({ ...mapEnrollment(row), lastError: row.last_error ?? null, cold: row.cold === "true" }));
}

export async function markDecisionActed(ctx: PluginContext, decisionId: string): Promise<void> {
  await ctx.db.execute(`UPDATE ${table(ctx, "decisions")} SET acted = true WHERE id = $1`, [decisionId]);
}

export async function noteOutboxError(ctx: PluginContext, key: string, error: string): Promise<void> {
  await ctx.db.execute(`UPDATE ${table(ctx, "outbox")} SET last_error = $2 WHERE key = $1 AND status = 'pending'`, [key, error.slice(0, 500)]);
}

// ---------------------------------------------------------------------------
// Overview charts (read only)
// ---------------------------------------------------------------------------

/** Step events per campaign, type and variant, all time. */
export async function eventCounts(
  ctx: PluginContext,
  companyId: string,
): Promise<Array<{ campaign_id: string; event_type: string; variant: string | null; count: string | number }>> {
  return ctx.db.query(
    `SELECT campaign_id, event_type, variant, count(*) AS count
       FROM ${table(ctx, "campaign_step_events")}
      WHERE company_id = $1
      GROUP BY campaign_id, event_type, variant`,
    [companyId],
  );
}

/** Sends, replies and bounces per campaign and UTC day since `sinceIso`. */
export async function eventDays(
  ctx: PluginContext,
  companyId: string,
  sinceIso: string,
): Promise<Array<{ campaign_id: string; event_type: string; day: string; count: string | number }>> {
  return ctx.db.query(
    `SELECT campaign_id, event_type, to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*) AS count
       FROM ${table(ctx, "campaign_step_events")}
      WHERE company_id = $1 AND event_type IN ('sent', 'reply', 'bounce') AND occurred_at >= $2::timestamptz
      GROUP BY campaign_id, event_type, to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')`,
    [companyId, sinceIso],
  );
}

// ---------------------------------------------------------------------------
// Done checks: edits, replies handled
// ---------------------------------------------------------------------------

/** A draft's content changed (steps, HTML, audience, sender, dates, description): a refused campaign must change before it is asked again. */
export async function markEdited(ctx: PluginContext, campaignId: string): Promise<void> {
  await ctx.db.execute(`UPDATE ${table(ctx, "campaigns")} SET edited_at = now() WHERE id = $1`, [campaignId]);
}

/** When the draft's content last changed (null when never since 0.5). */
export async function campaignEditedAt(ctx: PluginContext, campaignId: string): Promise<string | null> {
  const rows = await ctx.db.query<{ edited_at: unknown }>(`SELECT edited_at FROM ${table(ctx, "campaigns")} WHERE id = $1 LIMIT 1`, [campaignId]);
  return isoTime(rows[0]?.edited_at);
}

/** One enrollment's state with when it last changed (for the reply check). */
export async function enrollmentState(ctx: PluginContext, id: string): Promise<{ id: string; companyId: string; campaignId: string; contactId: string; status: string; updatedAt: string | null } | null> {
  const rows = await ctx.db.query<{ id: string; company_id: string; campaign_id: string; contact_id: string; status: string; updated_at: unknown }>(
    `SELECT id, company_id, campaign_id, contact_id, status, updated_at FROM ${table(ctx, "campaign_enrollments")} WHERE id = $1 LIMIT 1`,
    [id],
  );
  const row = rows[0];
  return row ? { id: row.id, companyId: row.company_id, campaignId: row.campaign_id, contactId: row.contact_id, status: row.status, updatedAt: isoTime(row.updated_at) } : null;
}

/** The reply event a Mailbox message recorded (its enrollment and campaign), or null. */
export async function replyEvent(ctx: PluginContext, companyId: string, messageId: string): Promise<{ enrollmentId: string; campaignId: string } | null> {
  const rows = await ctx.db.query<{ enrollment_id: string; campaign_id: string }>(
    `SELECT enrollment_id, campaign_id FROM ${table(ctx, "campaign_step_events")} WHERE company_id = $1 AND source_key = $2 LIMIT 1`,
    [companyId, `reply:${messageId}`],
  );
  return rows[0] ? { enrollmentId: rows[0].enrollment_id, campaignId: rows[0].campaign_id } : null;
}

export type ReplyOutcome = "answered" | "no-reply-needed";
export const REPLY_OUTCOMES: ReplyOutcome[] = ["answered", "no-reply-needed"];

export async function insertReplyLog(
  ctx: PluginContext,
  input: { companyId: string; messageId: string; campaignId: string | null; enrollmentId: string | null; outcome: ReplyOutcome; note: string; mailDraftId: string | null; createdBy: string | null },
): Promise<string> {
  const id = randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "reply_log")} (id, company_id, message_id, campaign_id, enrollment_id, outcome, note, mail_draft_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, input.companyId, input.messageId, input.campaignId, input.enrollmentId, input.outcome, input.note, input.mailDraftId, input.createdBy],
  );
  return id;
}

/** True when an agent or person logged what was done about this reply. */
export async function replyLogged(ctx: PluginContext, companyId: string, messageId: string): Promise<boolean> {
  const rows = await ctx.db.query<{ id: string }>(`SELECT id FROM ${table(ctx, "reply_log")} WHERE company_id = $1 AND message_id = $2 LIMIT 1`, [companyId, messageId]);
  return rows.length > 0;
}

/** True when this contact (or one of these addresses) is on the do-not-email list. */
export async function contactSuppressed(ctx: PluginContext, companyId: string, contactId: string, emails: string[]): Promise<boolean> {
  const byContact = await ctx.db.query<{ email: string }>(`SELECT email FROM ${table(ctx, "suppressions")} WHERE company_id = $1 AND contact_id = $2 LIMIT 1`, [companyId, contactId]);
  if (byContact.length > 0) return true;
  const wanted = [...new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean))];
  if (wanted.length === 0) return false;
  // On any sender's list counts: the person asked not to be emailed, which is what a reply issue wants to know.
  const rows = await ctx.db.query<{ email: string }>(
    `SELECT email FROM ${table(ctx, "suppressions")} WHERE company_id = $1 AND email = ANY(${textArrayParam(2)})`,
    [companyId, JSON.stringify(wanted)],
  );
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// Running enrollments of a contact, by sender
// ---------------------------------------------------------------------------

/** The campaigns' senders by campaign id (own work is `own`). */
async function sendersOfCampaigns(ctx: PluginContext, campaignIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const id of new Set(campaignIds)) {
    const campaign = await getCampaign(ctx, id);
    if (campaign) out.set(id, campaignSenderKey(campaign));
  }
  return out;
}

/**
 * Stops the contact's running enrollments in campaigns of this sender (every
 * campaign when `senderKey` is empty) and returns what it stopped with the step
 * issue each was waiting on, so the caller can cancel those.
 */
export async function stopEnrollmentsForSender(
  ctx: PluginContext,
  companyId: string,
  contactId: string,
  senderKey: string,
): Promise<Array<{ id: string; campaign_id: string; open_issue_id: string | null }>> {
  const rows = await ctx.db.query<{ id: string; campaign_id: string; open_issue_id: string | null }>(
    `SELECT id, campaign_id, open_issue_id FROM ${table(ctx, "campaign_enrollments")}
      WHERE company_id = $1 AND contact_id = $2 AND status = 'running'`,
    [companyId, contactId],
  );
  if (rows.length === 0) return [];
  const senders = senderKey ? await sendersOfCampaigns(ctx, rows.map((row) => row.campaign_id)) : new Map<string, string>();
  const stopped: typeof rows = [];
  for (const row of rows) {
    if (senderKey && senders.get(row.campaign_id) !== senderKey) continue;
    await stopEnrollment(ctx, row.id);
    stopped.push(row);
  }
  return stopped;
}

// ---------------------------------------------------------------------------
// Sender identities
// ---------------------------------------------------------------------------

export interface SenderIdentityRow {
  company_id: string;
  sender_key: string;
  from_address: string | null;
  from_name: string | null;
  reply_to: string | null;
  sms_from: string | null;
  whatsapp_from: string | null;
  updated_by?: string | null;
  updated_at?: unknown;
}

export async function listSenderIdentityRows(ctx: PluginContext, companyId: string): Promise<SenderIdentityRow[]> {
  return ctx.db.query<SenderIdentityRow>(
    `SELECT company_id, sender_key, from_address, from_name, reply_to, sms_from, whatsapp_from, updated_by, updated_at
       FROM ${table(ctx, "sender_identities")} WHERE company_id = $1 ORDER BY sender_key`,
    [companyId],
  );
}

export async function upsertSenderIdentity(ctx: PluginContext, row: SenderIdentityRow): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "sender_identities")} (company_id, sender_key, from_address, from_name, reply_to, sms_from, whatsapp_from, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (company_id, sender_key) DO UPDATE SET from_address = EXCLUDED.from_address, from_name = EXCLUDED.from_name,
       reply_to = EXCLUDED.reply_to, sms_from = EXCLUDED.sms_from, whatsapp_from = EXCLUDED.whatsapp_from, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [row.company_id, row.sender_key, row.from_address, row.from_name, row.reply_to, row.sms_from, row.whatsapp_from, row.updated_by ?? null],
  );
}

export async function deleteSenderIdentity(ctx: PluginContext, companyId: string, senderKey: string): Promise<boolean> {
  const res = await ctx.db.execute(`DELETE FROM ${table(ctx, "sender_identities")} WHERE company_id = $1 AND sender_key = $2`, [companyId, senderKey]);
  return (res?.rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// SMS and WhatsApp: do-not-contact list, consent, messages
// ---------------------------------------------------------------------------

export type ChannelSuppressionReason = "stop_keyword" | "provider_opt_out" | "manual" | "consent_withdrawn" | "invalid_number";

export interface ChannelSuppressionInput {
  companyId: string;
  channel: MessagingChannel;
  /** E.164. */
  address: string;
  senderKey: string;
  reason: ChannelSuppressionReason;
  scope: "marketing" | "all";
  source: string;
  contactId?: string | null;
  campaignId?: string | null;
}

/** Stores an SMS or WhatsApp opt-out once per number and sender. True when it was new. */
export async function addChannelSuppression(ctx: PluginContext, input: ChannelSuppressionInput): Promise<boolean> {
  const res = await ctx.db.execute(
    `INSERT INTO ${table(ctx, "channel_suppressions")} (company_id, channel, address, sender_key, reason, scope, source, contact_id, campaign_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (company_id, channel, address, sender_key) DO NOTHING`,
    [input.companyId, input.channel, input.address, input.senderKey, input.reason, input.scope, input.source, input.contactId ?? null, input.campaignId ?? null],
  );
  return (res?.rowCount ?? 0) > 0;
}

/**
 * Which of these numbers may not be messaged by this sender on this channel. A
 * `marketing` row blocks its own sender (and every sender when it has none); an
 * `all` row (a number that cannot be reached at all) blocks every sender.
 */
export async function blockedAddresses(ctx: PluginContext, companyId: string, channel: MessagingChannel, addresses: string[], senderKey: string): Promise<Set<string>> {
  const wanted = [...new Set(addresses.filter(Boolean))];
  if (wanted.length === 0) return new Set();
  const origin = new Map<string, string>();
  for (const address of wanted) {
    origin.set(address, address);
    origin.set(addressHash(address), address);
  }
  const rows = await ctx.db.query<{ address: string; scope: string; sender_key: string | null }>(
    `SELECT address, scope, sender_key FROM ${table(ctx, "channel_suppressions")}
      WHERE company_id = $1 AND channel = $2 AND address = ANY(${textArrayParam(3)})`,
    [companyId, channel, JSON.stringify([...origin.keys()])],
  );
  const blocked = new Set<string>();
  for (const row of rows) {
    if (!suppressionBlocks({ scope: row.scope === "all" ? "all" : "marketing", senderKey: row.sender_key || null }, { marketing: true, senderKey })) continue;
    const address = origin.get(row.address);
    if (address) blocked.add(address);
  }
  return blocked;
}

/** START or UNSTOP: the person asked to hear from this sender again. Only their own opt-out words are lifted, never one a person added. */
export async function liftChannelSuppression(ctx: PluginContext, companyId: string, channel: MessagingChannel, address: string, senderKey: string): Promise<number> {
  const res = await ctx.db.execute(
    `DELETE FROM ${table(ctx, "channel_suppressions")}
      WHERE company_id = $1 AND channel = $2 AND address = $3 AND sender_key = $4 AND reason = ANY(${textArrayParam(5)})`,
    [companyId, channel, address, senderKey, JSON.stringify(["stop_keyword", "provider_opt_out"])],
  );
  return res?.rowCount ?? 0;
}

export interface ConsentInput {
  companyId: string;
  channel: Channel;
  address: string;
  senderKey: string;
  granted: boolean;
  basis: string;
  source: string;
  evidence?: string | null;
  contactId?: string | null;
  recordedAt: string;
  recordedBy?: string | null;
}

export interface ConsentRow {
  company_id: string;
  channel: string;
  address: string;
  sender_key: string;
  granted: boolean;
  basis: string;
  source: string;
  evidence: string | null;
  contact_id: string | null;
  recorded_at: unknown;
  recorded_by: string | null;
}

/** Stores a consent record; a record older than the one held is ignored. True when it was stored. */
export async function upsertConsent(ctx: PluginContext, input: ConsentInput): Promise<boolean> {
  const held = await ctx.db.query<{ recorded_at: unknown }>(
    `SELECT recorded_at FROM ${table(ctx, "channel_consents")} WHERE company_id = $1 AND channel = $2 AND address = $3 AND sender_key = $4`,
    [input.companyId, input.channel, input.address, input.senderKey],
  );
  const have = held[0] ? Date.parse(String(held[0].recorded_at instanceof Date ? held[0].recorded_at.toISOString() : held[0].recorded_at)) : Number.NaN;
  const next = Date.parse(input.recordedAt);
  if (Number.isFinite(have) && Number.isFinite(next) && next < have) return false;
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "channel_consents")} (company_id, channel, address, sender_key, granted, basis, source, evidence, contact_id, recorded_at, recorded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (company_id, channel, address, sender_key) DO UPDATE SET granted = EXCLUDED.granted, basis = EXCLUDED.basis,
       source = EXCLUDED.source, evidence = EXCLUDED.evidence, contact_id = EXCLUDED.contact_id, recorded_at = EXCLUDED.recorded_at, recorded_by = EXCLUDED.recorded_by`,
    [input.companyId, input.channel, input.address, input.senderKey, input.granted, input.basis, input.source, input.evidence?.slice(0, 500) ?? null, input.contactId ?? null, input.recordedAt, input.recordedBy ?? null],
  );
  return true;
}

/** Which of these numbers have a granted opt-in on file for this sender and channel. */
export async function consentedAddresses(ctx: PluginContext, companyId: string, channel: Channel, addresses: string[], senderKey: string): Promise<Set<string>> {
  const wanted = [...new Set(addresses.filter(Boolean))];
  if (wanted.length === 0) return new Set();
  const rows = await ctx.db.query<{ address: string }>(
    `SELECT address FROM ${table(ctx, "channel_consents")}
      WHERE company_id = $1 AND channel = $2 AND sender_key = $3 AND granted = true AND address = ANY(${textArrayParam(4)})`,
    [companyId, channel, senderKey, JSON.stringify(wanted)],
  );
  return new Set(rows.map((row) => row.address));
}

/** How many of these numbers have their granted opt-in recorded by an agent (`recorded_by` is `agent:<id>`), not from a form, import or the person. */
export async function agentRecordedConsents(ctx: PluginContext, companyId: string, channel: Channel, addresses: string[], senderKey: string): Promise<number> {
  const wanted = [...new Set(addresses.filter(Boolean))];
  if (wanted.length === 0) return 0;
  const rows = await ctx.db.query<{ address: string; recorded_by: string | null }>(
    `SELECT address, recorded_by FROM ${table(ctx, "channel_consents")}
      WHERE company_id = $1 AND channel = $2 AND sender_key = $3 AND granted = true AND address = ANY(${textArrayParam(4)})`,
    [companyId, channel, senderKey, JSON.stringify(wanted)],
  );
  return rows.filter((row) => typeof row.recorded_by === "string" && row.recorded_by.startsWith("agent:")).length;
}

export type MessageStatusValue = "sending" | "pending" | "sent" | "delivered" | "failed" | "unknown";

export interface ChannelMessageRow {
  key: string;
  company_id: string;
  campaign_id: string;
  enrollment_id: string;
  step_position: number;
  channel: MessagingChannel;
  to_address: string;
  contact_id: string | null;
  sender_key: string;
  body: string;
  segments: number | null;
  status: MessageStatusValue;
  provider_id: string | null;
  provider_status: string | null;
  error_code: string | null;
  error: string | null;
  attempts: number;
  updated_at?: unknown;
}

const MESSAGE_COLUMNS =
  "key, company_id, campaign_id, enrollment_id, step_position, channel, to_address, contact_id, sender_key, body, segments, status, provider_id, provider_status, error_code, error, attempts, updated_at";

/** Writes the message row before the provider is called. False when the step was already attempted. */
export async function claimMessage(
  ctx: PluginContext,
  input: Pick<ChannelMessageRow, "key" | "company_id" | "campaign_id" | "enrollment_id" | "step_position" | "channel" | "to_address" | "contact_id" | "sender_key" | "body" | "segments">,
): Promise<boolean> {
  const res = await ctx.db.execute(
    `INSERT INTO ${table(ctx, "channel_messages")} (key, company_id, campaign_id, enrollment_id, step_position, channel, to_address, contact_id, sender_key, body, segments, status, attempts)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'sending', 1)
     ON CONFLICT (key) DO NOTHING`,
    [input.key, input.company_id, input.campaign_id, input.enrollment_id, input.step_position, input.channel, input.to_address, input.contact_id, input.sender_key, input.body, input.segments],
  );
  return (res?.rowCount ?? 0) > 0;
}

export async function getMessage(ctx: PluginContext, key: string): Promise<ChannelMessageRow | null> {
  const rows = await ctx.db.query<ChannelMessageRow>(`SELECT ${MESSAGE_COLUMNS} FROM ${table(ctx, "channel_messages")} WHERE key = $1`, [key]);
  return rows[0] ?? null;
}

/** Changes the fields named in `patch`; the rest stay. */
export async function updateMessage(
  ctx: PluginContext,
  key: string,
  patch: Partial<Pick<ChannelMessageRow, "status" | "provider_id" | "provider_status" | "error_code" | "error" | "segments" | "attempts">>,
): Promise<void> {
  const row = await getMessage(ctx, key);
  if (!row) return;
  const next = { ...row, ...patch };
  await ctx.db.execute(
    `UPDATE ${table(ctx, "channel_messages")}
        SET status = $2, provider_id = $3, provider_status = $4, error_code = $5, error = $6, segments = $7, attempts = $8, updated_at = now()
      WHERE key = $1`,
    [key, next.status, next.provider_id ?? null, next.provider_status ?? null, next.error_code ?? null, next.error ? next.error.slice(0, 500) : null, next.segments ?? null, next.attempts ?? 1],
  );
}

/**
 * Sent messages whose delivery status the provider has not confirmed yet, newest first.
 * Newest first so messages a carrier never confirms (they stay `sent` until they age out of
 * the lookback) cannot crowd newer ones out of the batch and delay their delivery results
 * and the provider's STOP block (21610).
 */
export async function messagesAwaitingStatus(ctx: PluginContext, companyId: string, sinceIso: string, limit = 50): Promise<ChannelMessageRow[]> {
  return ctx.db.query<ChannelMessageRow>(
    `SELECT ${MESSAGE_COLUMNS} FROM ${table(ctx, "channel_messages")}
      WHERE company_id = $1 AND status = 'sent' AND provider_id IS NOT NULL AND created_at >= $2::timestamptz
      ORDER BY created_at DESC
      LIMIT ${Math.max(1, Math.min(limit, 200))}`,
    [companyId, sinceIso],
  );
}

/** Contacts whose projected phone numbers match an E.164 number (compared on the last nine digits, then exactly). */
export async function crmContactsByPhone(ctx: PluginContext, companyId: string, tail: string): Promise<Array<{ id: string; name: string; emails: string[]; phones: string[] }>> {
  return ctx.db.query<{ id: string; name: string; emails: string[]; phones: string[] }>(
    `SELECT id, name, emails, phones
       FROM ${table(ctx, "crm_contacts")}
      WHERE company_id = $1 AND deleted = false
        AND EXISTS (SELECT 1 FROM unnest(phones) AS p(value) WHERE right(regexp_replace(p.value, '[^0-9]', '', 'g'), 9) = $2)
      ORDER BY updated_at, id
      LIMIT 10`,
    [companyId, tail],
  );
}

/**
 * The newest SMS or WhatsApp message we sent to this number. With a `senderKey` only
 * messages sent for that sender count: a person who got a client's text and answers PiB's
 * own number (or the reverse) is not answering the other sender's campaign.
 */
export async function latestMessageFor(ctx: PluginContext, companyId: string, toAddress: string, channel: MessagingChannel, senderKey?: string | null): Promise<ChannelMessageRow | null> {
  const rows = await ctx.db.query<ChannelMessageRow>(
    `SELECT ${MESSAGE_COLUMNS} FROM ${table(ctx, "channel_messages")}
      WHERE company_id = $1 AND channel = $2 AND to_address = $3${senderKey ? " AND sender_key = $4" : ""}
      ORDER BY created_at DESC
      LIMIT 1`,
    senderKey ? [companyId, channel, toAddress, senderKey] : [companyId, channel, toAddress],
  );
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Client lists (audience_members, Stage 4c)
// ---------------------------------------------------------------------------

/** How a list member may be contacted at all (the kit's lawful bases). */
export const LAWFUL_BASES = ["consent", "contract", "legitimate_interest", "legal_obligation"] as const;
export type LawfulBasisValue = (typeof LAWFUL_BASES)[number];

/** One person on a client's list. Never one of our CRM contacts. */
export interface AudienceMember {
  id: string;
  companyId: string;
  client: { kind: "company" | "contact"; id: string };
  listName: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  source: string;
  lawfulBasis: LawfulBasisValue;
  addedBy: string | null;
  addedAt: string | null;
  crmLeadId: string | null;
}

interface AudienceMemberRow {
  id: string;
  company_id: string;
  client_kind: "company" | "contact";
  client_ref: string;
  list_name: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  source: string;
  lawful_basis: LawfulBasisValue;
  added_by: string | null;
  added_at: unknown;
  crm_lead_id: string | null;
}

const MEMBER_COLUMNS = "id, company_id, client_kind, client_ref, list_name, name, email, phone, source, lawful_basis, added_by, added_at, crm_lead_id";

function toMember(row: AudienceMemberRow): AudienceMember {
  return {
    id: row.id,
    companyId: row.company_id,
    client: { kind: row.client_kind, id: row.client_ref },
    listName: row.list_name,
    name: row.name,
    email: row.email,
    phone: row.phone,
    source: row.source,
    lawfulBasis: row.lawful_basis,
    addedBy: row.added_by,
    addedAt: isoTime(row.added_at),
    crmLeadId: row.crm_lead_id,
  };
}

export interface AudienceMemberInput {
  companyId: string;
  client: { kind: "company" | "contact"; id: string };
  listName: string;
  name?: string | null;
  /** Lower-cased here. */
  email?: string | null;
  /** Already in international form (`normalizePhone`). */
  phone?: string | null;
  source: string;
  lawfulBasis: LawfulBasisValue;
  addedBy?: string | null;
  crmLeadId?: string | null;
}

/**
 * Adds one person to a client's list. A person already on that list (same email, or same phone when there is
 * no email) is left as it is: returns null.
 */
export async function addAudienceMember(ctx: PluginContext, input: AudienceMemberInput): Promise<AudienceMember | null> {
  const email = input.email?.trim().toLowerCase() || null;
  const phone = input.phone?.trim() || null;
  if (!email && !phone) throw new Error("A list member needs an email or a phone number");
  if (!input.client?.id || (input.client.kind !== "company" && input.client.kind !== "contact")) throw new Error("A list belongs to one client");
  if (!input.listName?.trim() || !input.source?.trim()) throw new Error("A list member needs a list name and a source");
  if (!LAWFUL_BASES.includes(input.lawfulBasis)) throw new Error(`lawfulBasis must be one of ${LAWFUL_BASES.join(", ")}`);
  const id = randomUUID();
  const res = await ctx.db.execute(
    `INSERT INTO ${table(ctx, "audience_members")} (id, company_id, client_kind, client_ref, list_name, name, email, phone, source, lawful_basis, added_by, crm_lead_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (company_id, client_kind, client_ref, list_name, (coalesce(email, phone))) DO NOTHING`,
    [id, input.companyId, input.client.kind, input.client.id, input.listName.trim(), input.name?.trim() || null, email, phone, input.source.trim(), input.lawfulBasis, input.addedBy ?? null, input.crmLeadId ?? null],
  );
  if (res.rowCount === 0) return null;
  const rows = await ctx.db.query<AudienceMemberRow>(`SELECT ${MEMBER_COLUMNS} FROM ${table(ctx, "audience_members")} WHERE company_id = $1 AND id = $2`, [input.companyId, id]);
  return rows[0] ? toMember(rows[0]) : null;
}

/** The people on one client's lists (one list when `listName` is given), oldest first. */
export async function listAudienceMembers(ctx: PluginContext, companyId: string, client: { kind: "company" | "contact"; id: string }, listName?: string | null, limit = 500): Promise<AudienceMember[]> {
  const rows = await ctx.db.query<AudienceMemberRow>(
    `SELECT ${MEMBER_COLUMNS} FROM ${table(ctx, "audience_members")}
      WHERE company_id = $1 AND client_kind = $2 AND client_ref = $3${listName ? " AND list_name = $5" : ""}
      ORDER BY added_at, id
      LIMIT $4`,
    listName ? [companyId, client.kind, client.id, Math.min(Math.max(limit, 1), 5000), listName] : [companyId, client.kind, client.id, Math.min(Math.max(limit, 1), 5000)],
  );
  return rows.map(toMember);
}

/**
 * The list rows of one person, for a privacy export or erasure: matched by email and by phone. With `client` only
 * that client's lists; without it every client list in this company (a data subject request is about the person).
 */
export async function audienceMembersOf(
  ctx: PluginContext,
  companyId: string,
  person: { emails: string[]; phones: string[] },
  client?: { kind: "company" | "contact"; id: string } | null,
): Promise<AudienceMember[]> {
  const found = new Map<string, AudienceMember>();
  const scoped = client ? " AND client_kind = $3 AND client_ref = $4" : "";
  const lookups: Array<["email" | "phone", string]> = [
    ...person.emails.map((email) => ["email", email.trim().toLowerCase()] as ["email", string]),
    ...person.phones.map((phone) => ["phone", phone.trim()] as ["phone", string]),
  ];
  for (const [column, value] of lookups) {
    if (!value) continue;
    const rows = await ctx.db.query<AudienceMemberRow>(
      `SELECT ${MEMBER_COLUMNS} FROM ${table(ctx, "audience_members")} WHERE company_id = $1 AND ${column} = $2${scoped} ORDER BY added_at, id LIMIT 500`,
      client ? [companyId, value, client.kind, client.id] : [companyId, value],
    );
    for (const row of rows) found.set(row.id, toMember(row));
  }
  return [...found.values()];
}

/** One list row of this company by its id, or null. */
export async function audienceMemberById(ctx: PluginContext, companyId: string, id: string): Promise<AudienceMember | null> {
  const rows = await ctx.db.query<AudienceMemberRow>(`SELECT ${MEMBER_COLUMNS} FROM ${table(ctx, "audience_members")} WHERE company_id = $1 AND id = $2`, [companyId, id]);
  return rows[0] ? toMember(rows[0]) : null;
}

/** The people on one client's lists (every list), as launch enrolls them: `member:<id>`, never a CRM contact. */
export async function audienceMemberContacts(ctx: PluginContext, companyId: string, client: { kind: "company" | "contact"; id: string }): Promise<AudienceContact[]> {
  const members = await listAudienceMembers(ctx, companyId, client, null, 5000);
  return members.map((member) => ({ id: `member:${member.id}`, name: member.name ?? "", tags: [], emails: member.email ? [member.email] : [], phones: member.phone ? [member.phone] : [] }));
}

/** Deletes one list row of this company. True when it was there. */
export async function deleteAudienceMember(ctx: PluginContext, companyId: string, id: string): Promise<boolean> {
  const res = await ctx.db.execute(`DELETE FROM ${table(ctx, "audience_members")} WHERE company_id = $1 AND id = $2`, [companyId, id]);
  return res.rowCount > 0;
}

/** Every contact with an enrollment (any status) in this campaign. */
export async function enrolledContactIds(ctx: PluginContext, campaignId: string): Promise<Set<string>> {
  const rows = await ctx.db.query<{ contact_id: string }>(`SELECT DISTINCT contact_id FROM ${table(ctx, "campaign_enrollments")} WHERE campaign_id = $1`, [campaignId]);
  return new Set(rows.map((row) => row.contact_id));
}

/** The enrollments of one campaign with one status (`running`: who may still be sent a step). */
export async function enrollmentsWithStatus(ctx: PluginContext, campaignId: string, status: EnrollmentDraft["status"]): Promise<EnrollmentDraft[]> {
  const rows = await ctx.db.query<EnrollmentRow>(
    `SELECT ${ENROLLMENT_COLUMNS} FROM ${table(ctx, "campaign_enrollments")} WHERE campaign_id = $1 AND status = $2`,
    [campaignId, status],
  );
  return rows.map(mapEnrollment);
}

export function runningEnrollments(ctx: PluginContext, campaignId: string): Promise<EnrollmentDraft[]> {
  return enrollmentsWithStatus(ctx, campaignId, "running");
}

// ---------------------------------------------------------------------------
// A campaign's own merge fields (`campaign_merge_values`, migration 024)
// ---------------------------------------------------------------------------

export interface MergeValueRow {
  field_key: string;
  email: string;
  value: string;
}

/** The values of one campaign (one field, or every field), sorted by field and email. */
export async function mergeValueRows(ctx: PluginContext, companyId: string, campaignId: string, field?: string): Promise<MergeValueRow[]> {
  const rows = field
    ? await ctx.db.query<MergeValueRow>(
      `SELECT field_key, email, value FROM ${table(ctx, "campaign_merge_values")} WHERE company_id = $1 AND campaign_id = $2 AND field_key = $3 ORDER BY field_key, email`,
      [companyId, campaignId, field],
    )
    : await ctx.db.query<MergeValueRow>(
      `SELECT field_key, email, value FROM ${table(ctx, "campaign_merge_values")} WHERE company_id = $1 AND campaign_id = $2 ORDER BY field_key, email`,
      [companyId, campaignId],
    );
  return [...rows].sort((a, b) => a.field_key.localeCompare(b.field_key) || a.email.localeCompare(b.email));
}

/** field -> email -> value for one campaign. */
export async function campaignMergeValues(ctx: PluginContext, companyId: string, campaignId: string): Promise<Map<string, Map<string, string>>> {
  const values = new Map<string, Map<string, string>>();
  for (const row of await mergeValueRows(ctx, companyId, campaignId)) {
    if (!values.has(row.field_key)) values.set(row.field_key, new Map());
    values.get(row.field_key)!.set(row.email, row.value);
  }
  return values;
}

/** One contact's values in one campaign, by their (lower-cased) address. */
export async function mergeValuesForEmail(ctx: PluginContext, companyId: string, campaignId: string, email: string): Promise<Record<string, string>> {
  const rows = await ctx.db.query<{ field_key: string; value: string }>(
    `SELECT field_key, value FROM ${table(ctx, "campaign_merge_values")} WHERE company_id = $1 AND campaign_id = $2 AND email = $3`,
    [companyId, campaignId, email.trim().toLowerCase()],
  );
  return Object.fromEntries(rows.map((row) => [row.field_key, row.value]));
}

/** One statement for every row: insert, or change the value when it differs. Returns how many rows were written. */
export async function upsertMergeValues(ctx: PluginContext, input: { companyId: string; campaignId: string; field: string; rows: Array<{ email: string; value: string }>; setBy: string | null }): Promise<number> {
  if (input.rows.length === 0) return 0;
  const res = await ctx.db.execute(
    `INSERT INTO ${table(ctx, "campaign_merge_values")} AS m (company_id, campaign_id, field_key, email, value, set_by)
     SELECT $1, $2, $3, r.email, r.value, $4 FROM jsonb_to_recordset($5::jsonb) AS r(email text, value text)
     ON CONFLICT (campaign_id, field_key, email) DO UPDATE SET value = EXCLUDED.value, set_by = EXCLUDED.set_by, updated_at = now()
     WHERE m.value <> EXCLUDED.value`,
    [input.companyId, input.campaignId, input.field, input.setBy, JSON.stringify(input.rows)],
  );
  return res.rowCount;
}

/** Removes the named emails' values of one field. */
export async function deleteMergeValues(ctx: PluginContext, companyId: string, campaignId: string, field: string, emails: string[]): Promise<number> {
  if (emails.length === 0) return 0;
  const res = await ctx.db.execute(
    `DELETE FROM ${table(ctx, "campaign_merge_values")} WHERE company_id = $1 AND campaign_id = $2 AND field_key = $3 AND email = ANY(${textArrayParam(4)})`,
    [companyId, campaignId, field, JSON.stringify(emails)],
  );
  return res.rowCount;
}

/** `replace`: after the upsert, removes the field's values whose email is not in the set (never delete first: no transaction). */
export async function deleteMergeValuesNotIn(ctx: PluginContext, companyId: string, campaignId: string, field: string, keep: string[]): Promise<number> {
  const res = await ctx.db.execute(
    `DELETE FROM ${table(ctx, "campaign_merge_values")} WHERE company_id = $1 AND campaign_id = $2 AND field_key = $3 AND email <> ALL(${textArrayParam(4)})`,
    [companyId, campaignId, field, JSON.stringify(keep)],
  );
  return res.rowCount;
}
