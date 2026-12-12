/**
 * Review outcomes: the ledger behind approval sign-offs and the inputs a later
 * autonomy ladder needs (Q10-10).
 *
 * Every verdict on a post in review is one row: the Reviewer's pass or changes
 * (`record-review-verdict`), the owner's approval or return, the client's
 * approval or change request. Rows carry the post's TYPE (where it came from and
 * its format: `original:image`, `repurpose:text`, `rss:text`, `reply:text`) and
 * the scope, so first-pass rates and approval streaks can be read per type and per
 * client. `content_hash` ties a sign-off to the exact version that was checked:
 * a sign-off on older content no longer counts (`currentSignoffs`).
 *
 * Nothing here approves anything; `autonomy.ts` holds the one narrow rule that
 * does (low-risk posts with a clean owner streak) and `approval-flow.ts` applies it.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { clientWhere, type ClientScope, formatOf } from "@partnersinbiz/pib-plugin-kit";
import { scopeOfRow } from "./clients.js";
import { ladderDelegation } from "./approval-delegate.js";
import { getPolicy } from "./approval-policy.js";
import { AUTO_APPROVE_STREAK, autoApprovalDecision } from "./autonomy.js";
import { postMedia, table, type PostRow } from "./db.js";

export const STAGES = ["reviewer", "owner", "client"] as const;
export type Stage = (typeof STAGES)[number];
export type Outcome = "approved" | "changes";

/** Where a post came from, as far as risk goes: our own writing, a repurposed SEO page, an RSS item, a reply. */
export type PostKind = "original" | "repurpose" | "rss" | "reply";

export function postKind(source: string | null | undefined): PostKind {
  if (source === "repurpose") return "repurpose";
  if (source === "rss") return "rss";
  if (source === "inbox_reply") return "reply";
  return "original";
}

export interface PostType {
  kind: PostKind;
  format: string;
  /** `<kind>:<format>`, e.g. `repurpose:text`. */
  type: string;
}

/** The type of a post: its source class and its format (text, image, carousel, video). Pure. */
export function postTypeOf(post: Pick<PostRow, "source" | "media">): PostType {
  const kind = postKind(post.source);
  const format = formatOf(postMedia(post));
  return { kind, format, type: `${kind}:${format}` };
}

export interface OutcomeActor {
  userId?: string | null;
  agentId?: string | null;
  /** A name to show: the client's own name from the approval page, or the person's. */
  name?: string | null;
}

export interface RecordOutcomeInput {
  companyId: string;
  post: Pick<PostRow, "id" | "source" | "media" | "client_kind" | "client_ref">;
  platforms: string[];
  stage: Stage;
  outcome: Outcome;
  contentHash: string | null;
  /** The content version (the hash without the time, `contentVersionOf`); null when unknown. */
  contentVersion?: string | null;
  /** How it was recorded: `tool` (an agent), `ui` (a person on the page), `link` (the client's approval page), `recorded` (a person on the client's behalf). */
  via: "tool" | "ui" | "link" | "recorded" | "auto" | "delegate" | "unscored";
  actor?: OutcomeActor;
  note?: string | null;
}

function clipNote(note: string | null | undefined): string | null {
  const text = typeof note === "string" ? note.trim() : "";
  return text ? text.slice(0, 1000) : null;
}

/**
 * Records one verdict. The round counts the post's earlier verdicts at the same
 * stage, so a post sent back and forth has rounds 1, 2, 3 (first-pass rates read
 * round 1). A race on the same round retries once with the next one; a repeat of
 * the same call is harmless because the (post, stage, round) key is unique.
 */
export async function recordOutcome(ctx: PluginContext, input: RecordOutcomeInput): Promise<{ recorded: boolean; round: number }> {
  const outcomes = table(ctx, "review_outcomes");
  const { format, type } = postTypeOf(input.post);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const rows = await ctx.db.query<{ n: string | number | null }>(
      `SELECT COALESCE(MAX(round), 0) AS n FROM ${outcomes} WHERE post_id = $1 AND company_id = $2 AND stage = $3`,
      [input.post.id, input.companyId, input.stage],
    );
    const round = Number(rows[0]?.n ?? 0) + 1;
    const result = await ctx.db.execute(
      `INSERT INTO ${outcomes}
        (id, company_id, post_id, stage, outcome, round, content_hash, post_type, format, source, platforms, client_kind, client_ref, via,
         actor_user_id, actor_agent_id, actor_name, note, content_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14, $15, $16, $17, $18, $19)
       ON CONFLICT (post_id, stage, round) DO NOTHING`,
      [
        randomUUID(), input.companyId, input.post.id, input.stage, input.outcome, round, input.contentHash, type, format, input.post.source ?? null,
        JSON.stringify(Array.from(new Set(input.platforms)).sort()), input.post.client_ref ? input.post.client_kind ?? "company" : null, input.post.client_ref ?? null,
        input.via, input.actor?.userId ?? null, input.actor?.agentId ?? null, input.actor?.name ? input.actor.name.slice(0, 120) : null, clipNote(input.note),
        input.contentVersion ?? null,
      ],
    );
    if (result.rowCount === 1) return { recorded: true, round };
  }
  return { recorded: false, round: 0 };
}

export interface OutcomeRow {
  stage: Stage;
  outcome: Outcome;
  round: number;
  content_hash: string | null;
  /** Null on rows written before PAR-18527: the checks then compare `content_hash`. */
  content_version?: string | null;
  note: string | null;
  via: string;
  actor_agent_id: string | null;
  actor_name: string | null;
  created_at: unknown;
}

/** A post's verdicts, newest first. */
export async function outcomesForPost(ctx: PluginContext, companyId: string, postId: string): Promise<OutcomeRow[]> {
  return ctx.db.query<OutcomeRow>(
    `SELECT stage, outcome, round, content_hash, content_version, note, via, actor_agent_id, actor_name, created_at FROM ${table(ctx, "review_outcomes")}
      WHERE post_id = $1 AND company_id = $2 ORDER BY created_at DESC, round DESC LIMIT 60`,
    [postId, companyId],
  );
}

/** `approved`: the latest verdict at the stage approved THIS version; `changes`: it asked for changes; `stale`: it approved an older version; `none`: no verdict yet. */
export type StageState = "approved" | "changes" | "stale" | "none";

type LedgerRow = Pick<OutcomeRow, "stage" | "outcome" | "round" | "content_hash" | "created_at"> & Partial<Pick<OutcomeRow, "content_version" | "via" | "actor_agent_id">>;

/** Milliseconds of a ledger time (a Date from the database, an ISO string elsewhere); NaN when unreadable. */
export function stampOf(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  return typeof value === "string" && value ? Date.parse(value) : Number.NaN;
}

/** The latest verdict at one stage: the highest round, then the newest. */
export function latestAt<R extends LedgerRow>(rows: R[], stage: Stage): R | undefined {
  return rows.filter((row) => row.stage === stage).sort((a, b) => b.round - a.round || String(b.created_at).localeCompare(String(a.created_at)))[0];
}

/**
 * The newest "changes" verdict, at any stage, given after `approval` (PAR-18527): a pass or approval it follows no longer counts,
 * even on the same version (a return, then an unchanged resubmit). An unreadable time counts as later (fail closed).
 */
export function laterReturn<R extends LedgerRow>(rows: R[], approval: LedgerRow): R | undefined {
  const at = stampOf(approval.created_at);
  return rows
    .filter((row) => row.outcome === "changes" && row !== approval && (row.stage !== approval.stage || row.round > approval.round))
    .filter((row) => {
      const when = stampOf(row.created_at);
      return !Number.isFinite(at) || !Number.isFinite(when) || when > at;
    })
    .sort((a, b) => stampOf(b.created_at) - stampOf(a.created_at))[0];
}

/**
 * Where each sign-off stands for the content with `hash`. The latest verdict at a
 * stage wins; an approval counts only for the version it was given on, and only while
 * no stage asked for changes after it (PAR-18527). Pure.
 */
export function currentSignoffs(rows: LedgerRow[], hash: string): Record<Stage, StageState> {
  const out: Record<Stage, StageState> = { reviewer: "none", owner: "none", client: "none" };
  for (const stage of STAGES) {
    const latest = latestAt(rows, stage);
    if (!latest) continue;
    if (latest.outcome === "changes") out[stage] = latest.content_hash === null || latest.content_hash === hash ? "changes" : "none";
    else if (latest.content_hash !== hash) out[stage] = "stale";
    else out[stage] = laterReturn(rows, latest) ? "changes" : "approved";
  }
  return out;
}

/** Why the review gate refused: no pass, the Reviewer asked for changes, a pass of another version, a later return, an unscored pass. */
export type GateReason = "none" | "changes" | "stale" | "superseded" | "unscored";

export type GateResult<R extends LedgerRow = LedgerRow> = { ok: true; pass: R | null } | { ok: false; reason: GateReason; message: string };

/** The version a gate checks: `version` is compared with rows that carry one; older rows are compared by `hashes` (any matches). */
export interface GateVersion {
  hashes: string[];
  version?: string | null;
}

function sameVersion(row: LedgerRow, current: GateVersion): boolean {
  if (row.content_version && current.version) return row.content_version === current.version;
  return row.content_hash !== null && current.hashes.includes(row.content_hash);
}

const RETURNED_BY: Record<Stage, string> = { reviewer: "the Reviewer", owner: "a team member", client: "the client" };

/**
 * The review gate (PAR-18527): the latest Reviewer verdict is a pass of THIS content version, scored when `scored`, and no stage
 * asked for changes after it. Approving as delegate, scheduling, retrying and publishing all check it. Each refusal is one sentence. Pure.
 */
export function reviewGate<R extends LedgerRow>(rows: R[], current: GateVersion, opts: { scored?: boolean } = {}): GateResult<R> {
  const pass = latestAt(rows, "reviewer");
  if (!pass) return { ok: false, reason: "none", message: "The Reviewer has not passed this post yet. Its pass comes first." };
  if (pass.outcome !== "approved") {
    return pass.content_hash && !sameVersion(pass, current)
      ? { ok: false, reason: "stale", message: "The Reviewer has not passed this version yet. Its pass comes first." }
      : { ok: false, reason: "changes", message: "The Reviewer asked for changes to this post." };
  }
  if (!sameVersion(pass, current)) return { ok: false, reason: "stale", message: "The Reviewer passed an older version of this post. It has to pass this version first." };
  const later = laterReturn(rows, pass);
  if (later) {
    const who = later.stage === "owner" && later.via === "delegate" ? "the delegated approver" : RETURNED_BY[later.stage];
    return { ok: false, reason: "superseded", message: `After the Reviewer's pass, ${who} asked for changes, so that pass no longer counts. The Reviewer has to pass the post again.` };
  }
  if (opts.scored && pass.via === "unscored") {
    return { ok: false, reason: "unscored", message: "The Reviewer's pass scored nothing (no destination the rubric checks), so a person approves this post." };
  }
  return { ok: true, pass };
}

// ── autonomy inputs ─────────────────────────────────────────────────────────

export interface StatRow {
  post_type: string;
  stage: Stage;
  outcome: Outcome;
  round: number;
  post_id: string;
  created_at: unknown;
  /** How it was recorded; the ladder leaves `auto` rows out of the streak. */
  via?: string;
}

export interface TypeStats {
  postType: string;
  stage: Stage;
  /** Verdicts recorded. */
  total: number;
  approved: number;
  changes: number;
  /** Posts whose FIRST verdict at this stage was an approval, over posts with a first verdict. */
  firstPassApproved: number;
  firstPassTotal: number;
  firstPassRate: number | null;
  /** Approvals in a row, newest first, until the first request for changes. */
  streak: number;
  lastAt: string | null;
}

function stamp(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (value == null || value === "") return null;
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

/** Per post type and stage: counts, first-pass rate and the current approval streak. Pure; the numbers are inputs, never a decision. */
export function summariseOutcomes(rows: StatRow[]): TypeStats[] {
  const groups = new Map<string, StatRow[]>();
  for (const row of rows) {
    const key = `${row.post_type}\u0000${row.stage}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const out: TypeStats[] = [];
  for (const list of groups.values()) {
    const newest = [...list].sort((a, b) => (stamp(b.created_at) ?? "").localeCompare(stamp(a.created_at) ?? "") || b.round - a.round);
    const first = list.filter((row) => row.round === 1);
    const firstPassApproved = first.filter((row) => row.outcome === "approved").length;
    let streak = 0;
    for (const row of newest) {
      if (row.outcome !== "approved") break;
      streak += 1;
    }
    out.push({
      postType: list[0]!.post_type,
      stage: list[0]!.stage,
      total: list.length,
      approved: list.filter((row) => row.outcome === "approved").length,
      changes: list.filter((row) => row.outcome === "changes").length,
      firstPassApproved,
      firstPassTotal: first.length,
      firstPassRate: first.length ? Math.round((firstPassApproved / first.length) * 1000) / 1000 : null,
      streak,
      lastAt: stamp(newest[0]?.created_at),
    });
  }
  return out.sort((a, b) => a.postType.localeCompare(b.postType) || STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage));
}

/** Outcome rows of one scope in the last `days` days (most recent 2000). */
export async function statRows(ctx: PluginContext, companyId: string, scope: ClientScope, days: number): Promise<StatRow[]> {
  const params: unknown[] = [companyId, days];
  const w = clientWhere(scope, params.length + 1);
  params.push(...w.params);
  return ctx.db.query<StatRow>(
    `SELECT post_type, stage, outcome, round, post_id, created_at, via FROM ${table(ctx, "review_outcomes")}
      WHERE company_id = $1 AND created_at >= now() - make_interval(days => $2) AND ${w.sql}
      ORDER BY created_at DESC LIMIT 2000`,
    params,
  );
}

/**
 * The ladder streak: people's verdicts only. An auto-approval and a delegate approval must not
 * extend the owner streak; a delegate send-back is kept, so it still ends it.
 */
export function ladderRows(rows: StatRow[]): StatRow[] {
  return rows.filter((row) => row.via !== "auto" && !(row.via === "delegate" && row.outcome === "approved"));
}

/** Every row except a delegate's: the type counts and the first-pass rate stay the owner's own. */
export function withoutDelegate(rows: StatRow[]): StatRow[] {
  return rows.filter((row) => row.via !== "delegate");
}

/** What `review-outcomes` returns for one scope. */
export async function reviewStats(ctx: PluginContext, companyId: string, scope: ClientScope, days = 90) {
  const rows = await statRows(ctx, companyId, scope, days);
  const stats = summariseOutcomes(withoutDelegate(rows));
  const { requireClient } = await getPolicy(ctx, companyId, scope);
  // Q8: a stored delegate switches the ladder off in this scope; an unreadable store says so too (fail closed).
  const delegation = await ladderDelegation(ctx, companyId, scope);
  const owner = summariseOutcomes(ladderRows(rows)).filter((row) => row.stage === "owner");
  const ladder = owner.map((row) => {
    const [kind = "", format = ""] = row.postType.split(":");
    const decision = autoApprovalDecision({ kind, format, requireClient, missing: ["owner"], validateOk: true, streak: row.streak });
    return { postType: row.postType, streak: row.streak, enabled: decision.eligible && delegation === null };
  });
  const off =
    delegation === "delegated"
      ? " Off in this scope: it has a delegated approver, who decides every post here."
      : delegation === "unreadable"
        ? " Off for now: the delegated approvers could not be read."
        : "";
  return {
    days,
    scope: scope ? `${scope.kind}:${scope.id}` : null,
    types: stats,
    autonomy: {
      enabled: ladder.some((row) => row.enabled),
      /** Why the ladder is off for the whole scope: `delegated` (Q8), `delegate-unreadable`, or null. */
      reason: delegation === "delegated" ? ("delegated" as const) : delegation === "unreadable" ? ("delegate-unreadable" as const) : null,
      streakRequired: AUTO_APPROVE_STREAK,
      types: ladder,
      note: `Only a low-risk post (original or repurpose, text or one image, scope without client approval, validate-post passing) whose owner streak is ${AUTO_APPROVE_STREAK} approvals in a row skips the team member's click. Every other type is approved by a person. Posts with destination warnings are never auto-approved.${off}`,
    },
  };
}

/** The scope a post belongs to, for callers that hold only the post row. */
export function outcomeScope(post: Pick<PostRow, "client_kind" | "client_ref">): ClientScope {
  return scopeOfRow(post);
}
