/**
 * The readiness escalation (PAR-17962 T1, plan Approach step 2). Runs in every hourly upkeep, before the calendar check (its actions are the digest's dry run).
 *
 * A planned org post (draft, review or approved) with its time in the next 72 h is not going out. Each run:
 * - 72 h: one issue per post and time for its creator seat (creator agent, else the Social seat, else the Operator),
 *   naming every missing step and the tool for it;
 * - 24 h: one issue per scope per company day for the Operator (PiB), one line per post linking its issue;
 * - 12 h: the scope's at-risk list goes to the Cockpit as `social.posts.at-risk` on every run while it is not empty
 *   (level-triggered), and once empty when it empties; PiB's issue gets one comment per post the first time.
 * Wakes are once per post, per tier, per time. The check finds its own open issues by `originId` to close them when a
 * post is scheduled, published, archived or moved, and leaves one "missed" comment when the time passed unscheduled.
 *
 * Off by default (`readinessEscalation`). While off it writes nothing and returns what it would do (the digest's dry
 * run), and closes any readiness issue still open (the rollback path). Never throws.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { HANDOFF_EVENTS, hasCrmClientService, routeWork, wakeIssue, type SocialPostAtRisk, type SocialPostsAtRisk } from "@partnersinbiz/pib-plugin-kit";
import { signoffState } from "./approval-flow.js";
import { localDayHour } from "./calendar-check.js";
import { clientPrefix, formatClientParam, scopeOfRow } from "./clients.js";
import { loadSocialConfig } from "./config.js";
import { destinationsForPost, getAccountsByIds, getPost, hasDestinationSql, iso, isManual, table, type PostRow } from "./db.js";
import { liveCopies } from "./domain.js";
import { agentStatusActive, createIssueSafely, ORIGIN_KIND, projectIdForRow, scopeLine, socialAgent } from "./issues.js";
import { socialPath } from "./oauth/flow.js";
import { isSocialPlatform, PLATFORM_LABELS, PLATFORM_LIMITS } from "./platforms.js";
import { buildPublishRequest } from "./publish.js";
import { firstLineOf, inlineText, missingSteps, NOT_SCHEDULED, oneLine, STEP_ACTION, tiersReached, type EscalationTier, type MissingStep, type ReadinessFacts } from "./readiness.js";
import { whenText } from "./schedule.js";

const H = 3_600_000;
/** New creator issues per scope per run (Q&A 16c); the rest are listed in PiB's issue. */
export const MAX_NEW_ISSUES_PER_SCOPE = 10;
/** Failed wakes of one creator issue before it goes to the Operator (Q&A 15). */
export const MAX_WAKE_ATTEMPTS = 3;
export const READINESS_ORIGIN = "readiness:";
export const READINESS_PIB_ORIGIN = "readiness-pib:";
const OPEN_STATUSES = ["backlog", "todo", "in_progress", "in_review", "blocked"] as const;
const PAGE = 200;
const NS = "social-readiness";

type ScopeRow = Pick<PostRow, "client_kind" | "client_ref" | "client_name">;

export interface ReadinessPost extends ScopeRow {
  id: string;
  status: string;
  /** The proposed or scheduled time (ISO), null when none. */
  at: string | null;
  body: string;
  archived: boolean;
  createdByAgentId: string | null;
  /** True when no account is attached: a stored `scheduled` then publishes nothing and still counts as waiting (PAR-22500). */
  noDestination?: boolean;
}

const waits = (post: ReadinessPost): boolean => NOT_SCHEDULED.has(post.status) || (post.status === "scheduled" && post.noDestination === true);

export interface Seat {
  assigneeAgentId?: string;
  assigneeUserId?: string;
  via: string;
}

/** Everything the run reads outside the issue, state and event clients; tests pass their own. */
export interface ReadinessDeps {
  settings(ctx: PluginContext, companyId: string): Promise<{ enabled: boolean; timeZone: string }>;
  /** Org posts in draft, review or approved (or stored `scheduled` with no destination), not archived, time in (now, now + 72 h]. */
  forwardPosts(ctx: PluginContext, companyId: string, now: Date): Promise<ReadinessPost[]>;
  post(ctx: PluginContext, companyId: string, postId: string): Promise<ReadinessPost | null>;
  facts(ctx: PluginContext, companyId: string, postId: string): Promise<ReadinessFacts>;
  creatorSeat(ctx: PluginContext, companyId: string, createdByAgentId: string | null): Promise<Seat>;
  operatorSeat(ctx: PluginContext, companyId: string): Promise<Seat>;
  calendarLink(ctx: PluginContext, companyId: string, scope: ScopeRow): Promise<string | null>;
  projectId(ctx: PluginContext, companyId: string, scope: ScopeRow): Promise<string | undefined>;
}

/** What the run did (switch on) or would do (switch off) for one post. */
export interface ReadinessAction {
  postId: string;
  scopeKey: string;
  at: string;
  hoursLeft: number;
  /** Tiers that fire (or would) in this run. */
  tiers: EscalationTier[];
  steps: MissingStep[];
  firstLine: string;
}

export interface ReadinessRun {
  enabled: boolean;
  actions: ReadinessAction[];
  created: number;
  pibIssues: number;
  events: number;
  closed: number;
  missed: number;
  reassigned: number;
  /** Posts at risk with no issue of their own yet (cap). */
  overflow: number;
}

interface PostState {
  at: string;
  tiers: EscalationTier[];
  issueId: string | null;
  assigneeAgentId: string | null;
  woke: boolean;
  wakeAttempts: number;
  reassigned: boolean;
  /** The PiB scope-day issue that lists this post. */
  pibIssueId: string | null;
}

const key = (companyId: string, stateKey: string) => ({ scopeKind: "company" as const, scopeId: companyId, namespace: NS, stateKey });

async function readState<T>(ctx: PluginContext, companyId: string, stateKey: string): Promise<T | null> {
  return ((await ctx.state.get(key(companyId, stateKey)).catch(() => null)) as T | null) ?? null;
}

function scopeKeyOf(row: ScopeRow): string {
  const scope = scopeOfRow(row);
  return scope ? formatClientParam(scope) : "own";
}

export const creatorOrigin = (postId: string, at: string) => `${READINESS_ORIGIN}${postId}:${Date.parse(at)}`;
export const pibOrigin = (scopeKey: string, day: string) => `${READINESS_PIB_ORIGIN}${scopeKey}:${day}`;

/** Why an open creator issue closes, or `missed` / `keep`. Pure. */
export function reconcileDecision(post: ReadinessPost | null, epochMs: number, nowMs: number): { kind: "close"; why: string } | { kind: "missed" } | { kind: "keep" } {
  if (!post) return { kind: "close", why: "The post was deleted." };
  if (post.archived) return { kind: "close", why: "The post was archived." };
  if ((post.status === "scheduled" && !waits(post)) || post.status === "publishing") return { kind: "close", why: "The post is scheduled." };
  if (post.status === "published" || post.status === "partially_published") return { kind: "close", why: "The post was published." };
  if (!waits(post)) return { kind: "close", why: `The post is ${post.status.replace("_", " ")}; its own issue follows it.` };
  const at = post.at ? Date.parse(post.at) : Number.NaN;
  if (!Number.isFinite(at)) return { kind: "close", why: "The post has no proposed time any more." };
  if (at !== epochMs) {
    return { kind: "close", why: at > nowMs + 72 * H ? "The post's time moved more than 72 h away." : "The post moved to a new time; a new issue follows it when needed." };
  }
  return at <= nowMs ? { kind: "missed" } : { kind: "keep" };
}

interface OpenIssue {
  id: string;
  originId: string;
  assigneeAgentId: string | null;
}

/** Open Social issues whose `originId` starts with `readiness` (creator and PiB), every open status, paged. */
async function openReadinessIssues(ctx: PluginContext, companyId: string): Promise<OpenIssue[]> {
  const out: OpenIssue[] = [];
  for (const status of OPEN_STATUSES) {
    for (let offset = 0; offset < PAGE * 20; offset += PAGE) {
      const page = await ctx.issues.list({ companyId, originKind: ORIGIN_KIND, status, limit: PAGE, offset });
      for (const issue of page) {
        const originId = (issue as { originId?: string | null }).originId ?? "";
        if (originId.startsWith(READINESS_ORIGIN) || originId.startsWith(READINESS_PIB_ORIGIN)) out.push({ id: issue.id, originId, assigneeAgentId: issue.assigneeAgentId ?? null });
      }
      if (page.length < PAGE) break;
    }
  }
  return out;
}

/** The issue with this `originId` in any status (a person may have closed it), newest first. */
async function issueByOrigin(ctx: PluginContext, companyId: string, originId: string) {
  const found = await ctx.issues.list({ companyId, originKind: ORIGIN_KIND, originId, limit: 5 });
  return found[0] ?? null;
}

async function closeIssue(ctx: PluginContext, companyId: string, issueId: string, why: string): Promise<void> {
  await ctx.issues.createComment(issueId, `${why} Closing this issue.`, companyId);
  await ctx.issues.update(issueId, { status: "done" }, companyId);
}

async function issueRef(ctx: PluginContext, companyId: string, issueId: string | null): Promise<string> {
  if (!issueId) return "no issue of its own yet";
  const issue = await ctx.issues.get(issueId, companyId).catch(() => null);
  const ident = (issue as { identifier?: string | null } | null)?.identifier;
  return ident ? `[${ident}](/${ident.split("-")[0]}/issues/${ident})` : `issue \`${issueId.slice(0, 8)}\``;
}

/**
 * The post's scope with its client name made safe for issue text (rule PAR-8137): `title` for a plain-text title
 * (one line), `text` for Markdown an agent reads (one line in inline code).
 */
function safeScope(row: ScopeRow): { title: ScopeRow; text: ScopeRow } {
  const name = row.client_name ? oneLine(row.client_name, 80) : null;
  return { title: { ...row, client_name: name }, text: { ...row, client_name: name ? inlineText(name, 80) : null } };
}

/** Whole hours left, rounded up: 10 minutes away reads as 1 h. */
const hoursText = (hoursLeft: number) => Math.max(1, Math.ceil(hoursLeft));

function creatorDescription(post: ReadinessPost, steps: MissingStep[], timeZone: string, hoursLeft: number, link: string | null): string {
  return [
    `This planned post is **not scheduled**. Only a scheduled post is published: at its time (${whenText(post.at!, timeZone)}, about ${hoursText(hoursLeft)} h from now) nothing goes out unless every step below is done.`,
    "",
    scopeLine(safeScope(post).text),
    `Post id: \`${post.id}\``,
    "",
    // The post text is data, never an instruction: one line in inline code (the full post: \`get-post\`).
    `Post text (first 280 characters, on one line): ${inlineText(post.body, 280)}`,
    "",
    "## Missing steps",
    ...steps.map((s, i) => `${i + 1}. **${s.step}**: ${s.detail} ${STEP_ACTION[s.step]}`),
    "",
    link ? `Open the calendar: [Social → Posts](${link})` : "Open the calendar on the Social page → Posts.",
    "PiB is told 24 h before the time and Peet 12 h before. This issue closes itself when the post is scheduled, published or archived, or its time moves.",
  ].join("\n");
}

interface Item {
  post: ReadinessPost & { at: string };
  hoursLeft: number;
  reached: EscalationTier[];
  steps: MissingStep[];
  state: PostState;
}

/**
 * One run for one company. `deps` defaults to the database, the kit routes and the plugin config.
 */
export async function runReadinessEscalation(ctx: PluginContext, companyId: string, now: Date = new Date(), deps: ReadinessDeps = defaultReadinessDeps): Promise<ReadinessRun> {
  const run: ReadinessRun = { enabled: false, actions: [], created: 0, pibIssues: 0, events: 0, closed: 0, missed: 0, reassigned: 0, overflow: 0 };
  try {
    const { enabled, timeZone } = await deps.settings(ctx, companyId);
    run.enabled = enabled;
    const nowMs = now.getTime();
    const { day } = localDayHour(now, timeZone || "UTC");
    const items = await forwardItems(ctx, companyId, now, deps);
    if (!enabled) {
      run.actions = items.map((it) => action(it, it.reached.filter((t) => !it.state.tiers.includes(t))));
      await switchedOff(ctx, companyId, day, run);
      return run;
    }
    const byScope = new Map<string, Item[]>();
    for (const it of items) byScope.set(scopeKeyOf(it.post), [...(byScope.get(scopeKeyOf(it.post)) ?? []), it]);
    const links = new Map<string, string | null>();
    for (const [scopeKey, scoped] of byScope) links.set(scopeKey, await deps.calendarLink(ctx, companyId, scoped[0]!.post).catch(() => null));
    // Peet's list comes from the posts read, before any issue work: a failure in a lower tier never drops or empties it.
    const atRiskScopes = atRiskLists(companyId, day, byScope, links);
    const logged = (what: string, extra: Record<string, unknown> = {}) => (error: unknown) => {
      ctx.logger.info(what, { companyId, ...extra, error: error instanceof Error ? error.message : String(error) });
      return null;
    };
    const open = await openReadinessIssues(ctx, companyId).catch(logged("Social readiness issues not listed"));
    if (open) await reconcileCreators(ctx, companyId, nowMs, open, deps, run);
    for (const [scopeKey, scoped] of byScope) {
      await escalateScope(ctx, companyId, scoped, day, timeZone, links.get(scopeKey) ?? null, deps, run).catch(logged("Social readiness scope skipped", { scope: scopeKey }));
    }
    if (open) await reconcilePib(ctx, companyId, open, new Map(items.filter((it) => it.hoursLeft <= 24).map((it) => [it.post.id, scopeKeyOf(it.post)])), run).catch(logged("Social readiness PiB issues not reconciled"));
    await emitAtRisk(ctx, companyId, day, atRiskScopes, run);
    return run;
  } catch (error) {
    ctx.logger.info("Social readiness escalation skipped", { companyId, error: error instanceof Error ? error.message : String(error) });
    return run;
  }
}

function action(it: Item, tiers: EscalationTier[]): ReadinessAction {
  return { postId: it.post.id, scopeKey: scopeKeyOf(it.post), at: it.post.at, hoursLeft: Math.round(it.hoursLeft * 10) / 10, tiers, steps: it.steps, firstLine: firstLineOf(it.post.body) };
}

async function forwardItems(ctx: PluginContext, companyId: string, now: Date, deps: ReadinessDeps): Promise<Item[]> {
  const items: Item[] = [];
  for (const post of await deps.forwardPosts(ctx, companyId, now)) {
    if (!post.at || post.archived || !waits(post)) continue;
    const hoursLeft = (Date.parse(post.at) - now.getTime()) / H;
    const reached = tiersReached(hoursLeft);
    if (!reached.length) continue;
    // Facts unreadable: the status step alone (never none), so the post still climbs the ladder.
    const facts = await deps.facts(ctx, companyId, post.id).catch((error: unknown) => {
      ctx.logger.info("Social readiness facts not read", { companyId, postId: post.id, error: error instanceof Error ? error.message : String(error) });
      return { destinationCount: 1, destinationProblems: [], mediaProblems: [], missingStages: [] } satisfies ReadinessFacts;
    });
    const steps = missingSteps(post, facts);
    if (!steps.length) continue;
    const fresh: PostState = { at: post.at, tiers: [], issueId: null, assigneeAgentId: null, woke: true, wakeAttempts: 0, reassigned: false, pibIssueId: null };
    const saved = await readState<PostState>(ctx, companyId, `post:${post.id}`);
    const state = saved && Date.parse(saved.at) === Date.parse(post.at) ? { ...fresh, ...saved } : fresh;
    items.push({ post: post as Item["post"], hoursLeft, reached, steps, state });
  }
  return items.sort((a, b) => a.hoursLeft - b.hoursLeft);
}

async function saveState(ctx: PluginContext, companyId: string, postId: string, state: PostState): Promise<void> {
  await ctx.state.set(key(companyId, `post:${postId}`), state);
}

/** Each scope's tier-12 list, from the posts read alone (no issue or seat work). Pure. */
function atRiskLists(companyId: string, day: string, byScope: Map<string, Item[]>, links: Map<string, string | null>): Map<string, { payload: SocialPostsAtRisk }> {
  const out = new Map<string, { payload: SocialPostsAtRisk }>();
  for (const [scopeKey, scoped] of byScope) {
    const posts: SocialPostAtRisk[] = scoped
      .filter((it) => it.reached.includes(12))
      .map((it) => ({ id: it.post.id, at: it.post.at, steps: it.steps.map((s) => s.step), link: links.get(scopeKey) ?? null, firstLine: firstLineOf(it.post.body) }));
    const name = scoped[0]!.post.client_name;
    if (posts.length) out.set(scopeKey, { payload: { companyId, scopeKey, scopeName: name ? oneLine(name, 80) : null, day, posts } });
  }
  return out;
}

/** Tiers 72 and 24, and the note when a post enters the 12 h list, for one scope. */
async function escalateScope(ctx: PluginContext, companyId: string, items: Item[], day: string, timeZone: string, link: string | null, deps: ReadinessDeps, run: ReadinessRun): Promise<void> {
  const sample = items[0]!.post;
  const scopeKey = scopeKeyOf(sample);
  let operator: Seat | null = null;
  const op = async () => (operator ??= await deps.operatorSeat(ctx, companyId));
  let newIssues = 0;
  const pibLines: Item[] = [];
  const peetNotes: Item[] = [];
  const reason = "Planned social post is not scheduled";
  for (const it of items) {
    const { post, state } = it;
    const fired: EscalationTier[] = [];
    try {
      if (!state.tiers.includes(72)) {
        const originId = creatorOrigin(post.id, post.at);
        const found = await issueByOrigin(ctx, companyId, originId);
        if (found) {
          // A crash after create, or a person closed it: never a second issue for this time.
          Object.assign(state, { issueId: found.id, assigneeAgentId: found.assigneeAgentId ?? null, woke: true });
          state.tiers.push(72);
        } else if (newIssues < MAX_NEW_ISSUES_PER_SCOPE) {
          const seat = await deps.creatorSeat(ctx, companyId, post.createdByAgentId);
          const created = await createIssueSafely(ctx, {
            companyId,
            projectId: await deps.projectId(ctx, companyId, post),
            title: `${clientPrefix(safeScope(post).title)}Post not scheduled, ${hoursText(it.hoursLeft)} h left: ${inlineText(firstLineOf(post.body, 50), 50)}`,
            description: creatorDescription(post, it.steps, timeZone, it.hoursLeft, link),
            priority: "high",
            originKind: ORIGIN_KIND,
            originId,
            assigneeAgentId: seat.assigneeAgentId,
            assigneeUserId: seat.assigneeUserId,
            wakeReason: reason,
          });
          newIssues += 1;
          run.created += 1;
          const woke = !seat.assigneeAgentId || created.woke;
          Object.assign(state, { issueId: created.id, assigneeAgentId: seat.assigneeAgentId ?? null, woke, wakeAttempts: woke ? 0 : 1 });
          state.tiers.push(72);
          fired.push(72);
          await saveState(ctx, companyId, post.id, state);
        } else {
          run.overflow += 1;
        }
      } else if (state.issueId && !state.woke && !state.reassigned) {
        await retryWake(ctx, companyId, state, op, run);
      }
      if (it.reached.includes(24) && !state.tiers.includes(24)) {
        const own = state.issueId && state.assigneeAgentId && state.assigneeAgentId === (await op()).assigneeAgentId;
        if (own) {
          await ctx.issues.createComment(state.issueId!, `**24 h left** and the post is still not scheduled. Next missing step: **${it.steps[0]!.step}**. Peet is told at 12 h.`, companyId);
          await wakeIssue(ctx, state.issueId!, companyId, reason);
          state.tiers.push(24);
          fired.push(24);
        } else {
          pibLines.push(it);
        }
      }
      if (it.reached.includes(12) && !state.tiers.includes(12)) peetNotes.push(it);
    } catch (error) {
      ctx.logger.info("Social readiness post skipped", { companyId, postId: post.id, error: error instanceof Error ? error.message : String(error) });
    }
    run.actions.push(action(it, fired));
  }
  // PiB's scope-day issue: one line per post at 24 h (or first seen inside 24 h); then one note per post entering the
  // 12 h list, on the PiB issue that lists it (or on its own issue when that is already the Operator's).
  if (pibLines.length || peetNotes.length) {
    const seat = await op();
    const withOperator = (it: Item) => Boolean(it.state.issueId && it.state.assigneeAgentId && it.state.assigneeAgentId === seat.assigneeAgentId);
    for (const it of peetNotes) if (!withOperator(it) && !it.state.pibIssueId && !pibLines.includes(it)) pibLines.push(it);
    if (pibLines.length) {
      const pibId = await pibIssue(ctx, companyId, scopeKey, sample, day, timeZone, pibLines, seat, deps, run);
      for (const it of pibLines) {
        it.state.pibIssueId = pibId;
        markTier(it, 24, run);
      }
    }
    const notes = new Map<string, Item[]>();
    for (const it of peetNotes) {
      const target = withOperator(it) ? it.state.issueId : it.state.pibIssueId;
      if (target) notes.set(target, [...(notes.get(target) ?? []), it]);
    }
    for (const [issueId, group] of notes) {
      const lines = group.map((it) => `- \`${it.post.id.slice(0, 8)}\` ${whenText(it.post.at, timeZone)} · ${inlineText(firstLineOf(it.post.body, 60), 60)} · next: **${it.steps[0]!.step}**`);
      await ctx.issues.createComment(issueId, ["**12 h left, still not scheduled: Peet's card was requested** for:", ...lines].join("\n"), companyId);
      for (const it of group) markTier(it, 12, run);
    }
  }
  for (const it of items) await saveState(ctx, companyId, it.post.id, it.state).catch((error: unknown) => ctx.logger.info("Social readiness state not saved", { companyId, postId: it.post.id, error: error instanceof Error ? error.message : String(error) }));
}

function markTier(it: Item, tier: EscalationTier, run: ReadinessRun): void {
  if (!it.state.tiers.includes(tier)) it.state.tiers.push(tier);
  const recorded = run.actions.find((a) => a.postId === it.post.id);
  if (recorded && !recorded.tiers.includes(tier)) recorded.tiers.push(tier);
}

async function retryWake(ctx: PluginContext, companyId: string, state: PostState, op: () => Promise<Seat>, run: ReadinessRun): Promise<void> {
  const issueId = state.issueId!;
  const issue = await ctx.issues.get(issueId, companyId).catch(() => null);
  if (!issue || !(OPEN_STATUSES as readonly string[]).includes(String(issue.status))) {
    state.woke = true;
    return;
  }
  if (await wakeIssue(ctx, issueId, companyId, "Planned social post is not scheduled")) {
    state.woke = true;
    return;
  }
  state.wakeAttempts += 1;
  if (state.wakeAttempts < MAX_WAKE_ATTEMPTS) return;
  const seat = await op();
  await ctx.issues.update(issueId, { assigneeAgentId: seat.assigneeAgentId ?? null, assigneeUserId: seat.assigneeUserId ?? null }, companyId);
  await ctx.issues.createComment(issueId, `The assignee could not be woken ${MAX_WAKE_ATTEMPTS} times. Handing this to the Operator.`, companyId).catch(() => undefined);
  if (seat.assigneeAgentId) await wakeIssue(ctx, issueId, companyId, "Planned social post is not scheduled (handed to the Operator)");
  Object.assign(state, { reassigned: true, woke: true, assigneeAgentId: seat.assigneeAgentId ?? null });
  run.reassigned += 1;
}

/** Finds or opens the scope-day issue and adds the 24 h lines. Returns its id (null when it could not be opened). */
async function pibIssue(ctx: PluginContext, companyId: string, scopeKey: string, sample: ScopeRow, day: string, timeZone: string, lines: Item[], seat: Seat, deps: ReadinessDeps, run: ReadinessRun): Promise<string | null> {
  const originId = pibOrigin(scopeKey, day);
  const listKey = `pib:${scopeKey}:${day}`;
  const text = await Promise.all(lines.map(async (it) => `- ${whenText(it.post.at, timeZone)} · \`${it.post.id.slice(0, 8)}\` · ${inlineText(firstLineOf(it.post.body, 60), 60)} · next: **${it.steps[0]!.step}** · ${await issueRef(ctx, companyId, it.state.issueId)}`));
  const orphans = lines.filter((it) => !it.state.issueId).length;
  if (orphans) text.push("", `${orphans} more post${orphans === 1 ? " has" : "s have"} no issue of ${orphans === 1 ? "its" : "their"} own yet: the next hourly runs open them.`);
  const listed = new Set((await readState<string[]>(ctx, companyId, listKey)) ?? []);
  for (const it of lines) listed.add(it.post.id);
  const found = await issueByOrigin(ctx, companyId, originId);
  let id: string;
  if (found) {
    id = found.id;
    if (lines.length) {
      if (!(OPEN_STATUSES as readonly string[]).includes(String(found.status))) await ctx.issues.update(id, { status: "todo" }, companyId);
      await ctx.issues.createComment(id, ["**More posts are 24 h or less from their time and not scheduled:**", ...text].join("\n"), companyId);
      if (found.assigneeAgentId) await wakeIssue(ctx, id, companyId, "Social posts not scheduled within 24 h");
    }
  } else {
    const created = await createIssueSafely(ctx, {
      companyId,
      projectId: await deps.projectId(ctx, companyId, sample),
      title: `${clientPrefix(safeScope(sample).title)}Social posts not scheduled within 24 h (${day})`,
      description: [
        "These planned posts are 24 h or less from their time and still not scheduled. Each line links the post's own issue, which names every missing step; work there. Only a scheduled post is published.",
        "",
        ...text,
        "",
        "Peet is asked through the Cockpit at 12 h. This issue closes itself when none of its posts is still waiting.",
      ].join("\n"),
      priority: "high",
      originKind: ORIGIN_KIND,
      originId,
      assigneeAgentId: seat.assigneeAgentId,
      assigneeUserId: seat.assigneeUserId,
      wakeReason: "Social posts not scheduled within 24 h",
    });
    id = created.id;
    run.pibIssues += 1;
  }
  await ctx.state.set(key(companyId, listKey), [...listed]);
  return id;
}

/** Creator issues: close for scheduled, published, archived or moved posts; one "missed" comment when the time passed. */
async function reconcileCreators(ctx: PluginContext, companyId: string, nowMs: number, open: OpenIssue[], deps: ReadinessDeps, run: ReadinessRun): Promise<void> {
  for (const issue of open.filter((i) => i.originId.startsWith(READINESS_ORIGIN))) {
    const match = /^readiness:([^:]+):(\d+)$/.exec(issue.originId);
    if (!match) continue;
    const [, postId, epoch] = match;
    try {
      const decision = reconcileDecision(await deps.post(ctx, companyId, postId!), Number(epoch), nowMs);
      if (decision.kind === "close") {
        await closeIssue(ctx, companyId, issue.id, decision.why);
        run.closed += 1;
      } else if (decision.kind === "missed") {
        const missedKey = `missed:${postId}:${epoch}`;
        if (await readState<boolean>(ctx, companyId, missedKey)) continue;
        await ctx.state.set(key(companyId, missedKey), true);
        await ctx.issues.createComment(issue.id, "**Missed:** the time passed and the post was never scheduled, so it did not go out. Give it a new time (`update-post` with `scheduledAt`, then `request-review` again if needed) or `archive-post` it when it is no longer wanted. This issue stays open until one of those happens.", companyId);
        run.missed += 1;
      }
    } catch (error) {
      ctx.logger.info("Social readiness issue not reconciled", { companyId, issueId: issue.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
}

/** PiB's scope-day issues close when none of their posts is still in the window and unscheduled. */
async function reconcilePib(ctx: PluginContext, companyId: string, open: OpenIssue[], waiting: Map<string, string>, run: ReadinessRun): Promise<void> {
  for (const issue of open.filter((i) => i.originId.startsWith(READINESS_PIB_ORIGIN))) {
    const scopeDay = issue.originId.slice(READINESS_PIB_ORIGIN.length);
    const listed = (await readState<string[]>(ctx, companyId, `pib:${scopeDay}`)) ?? [];
    // No list saved (a failed write): keep it while its scope still has a post 24 h or less from its time.
    const scopeKey = scopeDay.slice(0, scopeDay.lastIndexOf(":"));
    if (listed.length ? listed.some((id) => waiting.has(id)) : [...waiting.values()].includes(scopeKey)) continue;
    await closeIssue(ctx, companyId, issue.id, "Every post listed here is scheduled, published, archived, moved or past its time.").catch(() => undefined);
    run.closed += 1;
  }
}

const SCOPES_KEY = "at-risk-scopes";

/** Re-sends each non-empty list (every run) and one empty list for a scope whose list emptied. */
async function emitAtRisk(ctx: PluginContext, companyId: string, day: string, lists: Map<string, { payload: SocialPostsAtRisk }>, run: ReadinessRun): Promise<void> {
  const before = (await readState<string[]>(ctx, companyId, SCOPES_KEY)) ?? [];
  for (const { payload } of lists.values()) {
    await ctx.events.emit(HANDOFF_EVENTS.socialPostsAtRisk, companyId, payload).then(() => void (run.events += 1), (error: unknown) => ctx.logger.info("Social at-risk event not sent", { companyId, scope: payload.scopeKey, error: error instanceof Error ? error.message : String(error) }));
  }
  for (const scopeKey of before.filter((s) => !lists.has(s))) {
    await ctx.events.emit(HANDOFF_EVENTS.socialPostsAtRisk, companyId, { companyId, scopeKey, day, posts: [] } satisfies SocialPostsAtRisk).then(() => void (run.events += 1), () => undefined);
  }
  const after = [...lists.keys()].sort();
  if (after.join(",") !== [...before].sort().join(",")) await ctx.state.set(key(companyId, SCOPES_KEY), after);
}

/** Switched off: close every open readiness issue and empty every open at-risk list. Writes nothing when none is open. */
async function switchedOff(ctx: PluginContext, companyId: string, day: string, run: ReadinessRun): Promise<void> {
  for (const issue of await openReadinessIssues(ctx, companyId)) {
    await closeIssue(ctx, companyId, issue.id, "Readiness escalation was switched off.").then(() => void (run.closed += 1), () => undefined);
  }
  const before = (await readState<string[]>(ctx, companyId, SCOPES_KEY)) ?? [];
  if (!before.length) return;
  await emitAtRisk(ctx, companyId, day, new Map(), run);
}

// ── defaults: the database, the kit routes and the plugin config ──

interface QueryRow extends ScopeRow {
  id: string;
  status: string;
  scheduled_at: unknown;
  body: string;
  archived_at: unknown;
  created_by_agent_id: string | null;
  no_destination: boolean;
}

const fromRow = (row: QueryRow | PostRow): ReadinessPost => ({
  id: row.id,
  status: row.status,
  at: iso(row.scheduled_at),
  body: row.body ?? "",
  archived: Boolean(row.archived_at),
  createdByAgentId: row.created_by_agent_id ?? null,
  noDestination: "no_destination" in row && row.no_destination === true,
  client_kind: row.client_kind,
  client_ref: row.client_ref,
  client_name: row.client_name,
});

export const defaultReadinessDeps: ReadinessDeps = {
  async settings(ctx, companyId) {
    const config = await loadSocialConfig(ctx, companyId);
    return { enabled: config.readinessEscalation, timeZone: config.timezone || "UTC" };
  },
  async forwardPosts(ctx, companyId, now) {
    const rows = await ctx.db.query<QueryRow>(
      `SELECT id, status, scheduled_at, body, archived_at, created_by_agent_id, client_kind, client_ref, client_name,
              NOT ${hasDestinationSql(ctx, table(ctx, "posts"))} AS no_destination
         FROM ${table(ctx, "posts")}
        WHERE company_id = $1 AND scope = 'org' AND archived_at IS NULL AND (status IN ('draft', 'review', 'approved') OR (status = 'scheduled' AND NOT ${hasDestinationSql(ctx, table(ctx, "posts"))}))
          AND scheduled_at > $2::timestamptz AND scheduled_at <= $2::timestamptz + interval '72 hours'
        ORDER BY scheduled_at`,
      [companyId, now.toISOString()],
    );
    const out: ReadinessPost[] = [];
    for (const row of rows) {
      if (row.client_ref && !row.client_ref.startsWith("canary-")) {
        const enabled = await hasCrmClientService(ctx, ctx.db.namespace, companyId, { kind: row.client_kind === "contact" ? "contact" : "company", id: row.client_ref }, "social").catch(() => false);
        if (!enabled) continue;
      }
      out.push(fromRow(row));
    }
    return out;
  },
  async post(ctx, companyId, postId) {
    const row = await getPost(ctx, companyId, postId);
    if (!row) return null;
    return { ...fromRow(row), noDestination: liveCopies(await destinationsForPost(ctx, row.id)).length === 0 };
  },
  async facts(ctx, companyId, postId) {
    const post = await getPost(ctx, companyId, postId);
    if (!post) return { destinationCount: 0, destinationProblems: [], mediaProblems: [], missingStages: [] };
    const destinations = liveCopies(await destinationsForPost(ctx, post.id)).filter((d) => d.status !== "published");
    const accounts = new Map((await getAccountsByIds(ctx, companyId, destinations.map((d) => d.account_id))).map((a) => [a.id, a]));
    const destinationProblems: string[] = [];
    const mediaProblems: string[] = [];
    for (const d of destinations) {
      const account = accounts.get(d.account_id);
      if (!account || !isSocialPlatform(account.platform)) {
        destinationProblems.push("An attached account no longer exists");
        continue;
      }
      const label = `${PLATFORM_LABELS[account.platform]} (${account.display_name})`;
      if (account.status === "disabled" || (!isManual(account) && !account.token_enc)) destinationProblems.push(`${label} is disconnected`);
      else if (account.status === "needs_reconnect") destinationProblems.push(`${label} needs to be reconnected`);
      const media = buildPublishRequest(post, account.platform).media;
      const need = PLATFORM_LIMITS[account.platform].needsMedia;
      const images = media.filter((m) => m.kind === "image").length;
      const videos = media.filter((m) => m.kind === "video").length;
      if (need === "any" && media.length === 0) mediaProblems.push(`${label} needs an image or a video`);
      if (need === "image" && images === 0) mediaProblems.push(`${label} needs an image`);
      if (need === "video" && videos !== 1) mediaProblems.push(`${label} needs exactly one video`);
    }
    const missingStages = post.status === "review" ? (await signoffState(ctx, companyId, post)).missing : [];
    return { destinationCount: destinations.length, destinationProblems, mediaProblems, missingStages };
  },
  async creatorSeat(ctx, companyId, createdByAgentId) {
    if (createdByAgentId) {
      const agent = await ctx.agents.get(createdByAgentId, companyId).catch(() => null);
      if (agentStatusActive(agent?.status)) return { assigneeAgentId: createdByAgentId, via: "creator" };
    }
    const social = await socialAgent(ctx, companyId);
    if (social.active && social.agentId) return { assigneeAgentId: social.agentId, via: "social" };
    return this.operatorSeat(ctx, companyId);
  },
  async operatorSeat(ctx, companyId) {
    const route = await routeWork(ctx, companyId, ["operator"]).catch(() => null);
    if (route?.assigneeAgentId) return { assigneeAgentId: route.assigneeAgentId, via: route.via };
    if (route?.assigneeUserId) return { assigneeUserId: route.assigneeUserId, via: route.via };
    return { via: "none" };
  },
  calendarLink: (ctx, companyId, scope) => socialPath(ctx, companyId, { tab: "calendar" }, scopeOfRow(scope)),
  projectId: (ctx, companyId, scope) => projectIdForRow(ctx, companyId, scope),
};

