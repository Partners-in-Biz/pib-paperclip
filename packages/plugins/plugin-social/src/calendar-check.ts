/**
 * The calendar check (Peet, 17 Nov 2026: "how can things get scheduled that are not ready to go out?"), twice a day
 * since PAR-17962 T5.
 *
 * Only a `scheduled` post is ever published. A draft, a post in review or an approved post without a schedule keeps a
 * proposed time and sits on the calendar at that slot, so nobody noticed when the slot passed, and copies of one post piled
 * up next to the copy that went out. Twice a day (the first hourly upkeep at or after 06:00 and at or after 14:00 in the
 * company's time zone) this lists, per scope, on a new issue for the Social agent:
 * - missed: proposed time passed, never approved (last 14 days);
 * - same opening: posts in the same scope with the same first words (a stale copy of a post that went out, or two
 *   scheduled copies that would both publish to one account);
 * - free cadence slots. Free slots alone open nothing (PAR-22664): only with a post not approved yet and due in the next
 *   48 h, or a monthly focus / proof list that changed since the last issue that listed free slots;
 * - while the readiness escalation is switched off, what it would do (dry run). Posts not approved yet for the coming
 *   days are the escalation's job (`readiness-escalation.ts`), so the digest no longer lists them.
 * Each run opens one issue per scope (never a comment on an older one) and closes the scope's older open digests.
 * It changes no post: a proposed time is part of the content hash, so clearing it would void the Reviewer's pass. The
 * agent archives copies (`archive-post`) and moves or chases the rest.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { clientPrefix, formatClientParam, scopeOfRow } from "./clients.js";
import { loadSocialConfig } from "./config.js";
import { iso, table } from "./db.js";
import { clip } from "./domain.js";
import { createIssueSafely, ORIGIN_KIND, projectIdForRow, socialAssignee } from "./issues.js";
import { socialPath } from "./oauth/flow.js";
import { cadenceGaps, cadenceSection, getCadence } from "./cadence.js";
import { focusOf } from "./focus.js";
import { sqlCoreStore } from "./growth/sql.js";
import { GROWTH_CHANNEL } from "@partnersinbiz/pib-plugin-kit";
import type { ClientScope } from "./clients.js";
import { PLATFORM_LABELS, type SocialPlatform } from "./platforms.js";
import { whenText } from "./schedule.js";
import { inlineText, isNotScheduled, NOT_SCHEDULED, type EscalationTier } from "./readiness.js";
import type { ReadinessAction } from "./readiness-escalation.js";

const DAY_MS = 86_400_000;
/** How far back a missed post is still listed. */
export const MISSED_WINDOW_MS = 14 * DAY_MS;
/** Hours of the company's day from which the check runs: one digest per slot, at the first hourly run at or after it. */
export const CHECK_SLOTS = [6, 14] as const;
/** Characters of the normalised opening that make two posts "the same opening". */
export const OPENING_CHARS = 40;
const MAX_LINES = 40;

const GOING_OUT = new Set(["scheduled", "publishing"]);
const WENT_OUT = new Set(["published", "partially_published"]);

export interface CalendarRow {
  id: string;
  status: string;
  /** The slot: the proposed or scheduled time, or when it was published. */
  at: string;
  body: string;
  scopeKey: string;
  accounts: string[];
}

export interface DuplicateGroup {
  opening: string;
  rows: CalendarRow[];
  /** Two scheduled copies share an account: both would publish there. */
  doublePublish: boolean;
}

export interface CalendarFindings {
  missed: CalendarRow[];
  duplicates: DuplicateGroup[];
}

/** The first words of a post, lower case, letters and digits only. Short openings ("Hi.") never match. Pure. */
export function openingOf(body: string): string | null {
  const text = body.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().slice(0, OPENING_CHARS).trim();
  return text.length >= 15 ? text : null;
}

/** Waits on a person or agent: a proposed time only, or a stored `scheduled` with no destination (PAR-22500). */
const notScheduled = (row: CalendarRow): boolean => isNotScheduled({ status: row.status, destinations: row.accounts });

/** What the check reports for one scope's rows. Pure. */
export function calendarFindings(rows: CalendarRow[], now: number): CalendarFindings {
  const missed: CalendarRow[] = [];
  const byOpening = new Map<string, CalendarRow[]>();
  for (const row of rows) {
    const at = Date.parse(row.at);
    if (!Number.isFinite(at)) continue;
    if (notScheduled(row) && at < now && at >= now - MISSED_WINDOW_MS) missed.push(row);
    const opening = openingOf(row.body);
    if (opening) byOpening.set(`${row.scopeKey}|${opening}`, [...(byOpening.get(`${row.scopeKey}|${opening}`) ?? []), row]);
  }
  const duplicates: DuplicateGroup[] = [];
  for (const [key, group] of byOpening) {
    if (group.length < 2) continue;
    // Something is still to do: a copy not out yet. A group that only went out is history.
    if (!group.some((row) => notScheduled(row) || GOING_OUT.has(row.status))) continue;
    const scheduled = group.filter((row) => GOING_OUT.has(row.status) && !notScheduled(row));
    const doublePublish = scheduled.some((a, i) => scheduled.slice(i + 1).some((b) => a.accounts.some((acc) => b.accounts.includes(acc))));
    const sorted = [...group].sort((a, b) => a.at.localeCompare(b.at));
    duplicates.push({ opening: key.slice(key.indexOf("|") + 1), rows: sorted, doublePublish });
  }
  const byTime = (a: CalendarRow, b: CalendarRow) => a.at.localeCompare(b.at);
  duplicates.sort((a, b) => Number(b.doublePublish) - Number(a.doublePublish) || a.rows[0]!.at.localeCompare(b.rows[0]!.at));
  return { missed: missed.sort(byTime), duplicates };
}

/** Posts not approved yet whose proposed time is within the next 48 hours. Pure. */
export function unapprovedSoon(rows: CalendarRow[], now: number): CalendarRow[] {
  return rows
    .filter((r) => notScheduled(r) && Date.parse(r.at) >= now && Date.parse(r.at) <= now + 2 * DAY_MS)
    .sort((a, b) => a.at.localeCompare(b.at));
}

/** The content of the scope's monthly focus, proof list included; who saved it and when do not count. */
async function focusFingerprint(ctx: PluginContext, companyId: string, scope: ClientScope): Promise<string> {
  const program = await sqlCoreStore(ctx).findProgram(companyId, GROWTH_CHANNEL, scope);
  const focus = program ? focusOf(program) : null;
  return JSON.stringify(focus ? [focus.month, focus.theme, focus.audience, focus.offer, focus.proof, focus.metric] : null);
}

/** True when there is nothing to report. Pure. */
export function findingsEmpty(f: CalendarFindings): boolean {
  return f.missed.length === 0 && f.duplicates.length === 0;
}

function statusText(row: CalendarRow): string {
  const { status } = row;
  if (status === "scheduled" && notScheduled(row)) return "not scheduled, no destination";
  return status === "review" ? "in review" : status.replace("_", " ");
}

function line(row: CalendarRow, timeZone: string): string {
  return `- ${whenText(row.at, timeZone)} · ${statusText(row)} · \`${row.id.slice(0, 8)}\` · ${clip(row.body.replace(/\s+/g, " ").trim(), 70)}`;
}

function capped(lines: string[]): string[] {
  return lines.length > MAX_LINES ? [...lines.slice(0, MAX_LINES), `- … and ${lines.length - MAX_LINES} more (list-posts shows them all).`] : lines;
}

const TIER_WORDS: Record<EscalationTier, string> = { 72: "creator issue", 24: "PiB line", 12: "Peet's card" };

/**
 * The "Readiness (dry run)" lines for one scope: what the escalation would do in this run while it is switched off.
 * `actions` null: the dry run did not run. Pure.
 */
export function readinessDryRunSection(actions: ReadinessAction[] | null, timeZone: string): string[] {
  const out = ["## Readiness (dry run)", "The readiness escalation is switched off (`readinessEscalation`), so nobody was told about these posts. Switched on, this run would have done:", ""];
  if (!actions) return [...out, "- The dry run did not run this time; the next check tries again.", ""];
  if (!actions.length) return [...out, "- Nothing: no post in this scope is within 72 h of its time and still not scheduled.", ""];
  const lines = actions.map((a) => {
    const would = a.tiers.length ? a.tiers.map((t) => TIER_WORDS[t]).join(", ") : "nothing new (already told)";
    const steps = a.steps.map((s) => s.step).join(", ");
    return `- ${whenText(a.at, timeZone)} · ${a.hoursLeft} h left · \`${a.postId.slice(0, 8)}\` · would open: ${would} · missing: ${steps} · ${inlineText(a.firstLine, 80)}`;
  });
  return [...out, ...capped(lines), ""];
}

/** The issue text for one scope. `readiness` is the dry-run section (`readinessDryRunSection`), empty when the switch is on. Pure. */
export function calendarCheckDescription(f: CalendarFindings, timeZone: string, pagePath: string | null, fill: string[] = [], readiness: string[] = [], soon: CalendarRow[] = []): string {
  const out: string[] = [
    "Only a **scheduled** post is published. Drafts, posts in review and approved posts without a schedule only *propose* a time: the calendar shows them at that slot (dashed), but nothing goes out until the post is approved and scheduled.",
    "",
    ...fill,
  ];
  const doubles = f.duplicates.filter((g) => g.doublePublish);
  if (doubles.length) {
    out.push("## Will publish twice", "Two scheduled copies go to the same account. Take one off with `unschedule-post` (give the reason), then `archive-post` it.", "");
    for (const group of doubles) out.push(...group.rows.map((row) => line(row, timeZone)), "");
  }
  if (f.missed.length) {
    out.push("## Missed: the proposed time passed, never approved", "Each one either gets a new time (`update-post`, then `request-review` again) or, when it is a stale copy or no longer wanted, `archive-post` (reversible).", "");
    out.push(...capped(f.missed.map((row) => line(row, timeZone))), "");
  }
  if (soon.length) {
    out.push("## Not approved yet, due in the next 48 hours", "Get each one through review, or move it to a later time.", "");
    out.push(...capped(soon.map((row) => line(row, timeZone))), "");
  }
  const copies = f.duplicates.filter((g) => !g.doublePublish);
  if (copies.length) {
    out.push("## Same opening on the calendar", "Posts in this scope that start with the same words. Keep the one that is going out (or went out) and `archive-post` the stale copies; rewrite the opening if both should stay.", "");
    for (const group of copies.slice(0, 15)) out.push(...group.rows.map((row) => line(row, timeZone)), "");
  }
  out.push(...readiness);
  out.push(
    pagePath ? `Open the calendar: [Social → Posts](${pagePath})` : "Open the calendar on the Social page → Posts.",
    "Close this issue when each line is dealt with. The next check (06:00 and 14:00) opens a new issue and closes this one.",
  );
  return out.join("\n");
}

/** The last slot reported, `<day>:<HH>`; written after the slot's work. */
const STATE = (companyId: string) => ({ scopeKind: "company" as const, scopeId: companyId, namespace: "social-calendar-check", stateKey: "last-slot" });

/** Per scope, the focus fingerprint at the last issue that listed free slots. */
const FOCUS_STATE = (companyId: string) => ({ scopeKind: "company" as const, scopeId: companyId, namespace: "social-calendar-check", stateKey: "focus" });

/** The slot the local hour falls in (`"06"` or `"14"`), null before the first. Pure. */
export function slotOf(hour: number): string | null {
  const slot = [...CHECK_SLOTS].reverse().find((h) => hour >= h);
  return slot === undefined ? null : String(slot).padStart(2, "0");
}

export const DIGEST_ORIGIN = "calendar-check:";
export const digestOrigin = (scopeKey: string, day: string, slot: string) => `${DIGEST_ORIGIN}${scopeKey}:${day}:${slot}`;

/** The scope of a digest issue's `originId`, slot ids (`...:<day>:<HH>`) and the older daily ones (`...:<day>`). Pure. */
export function digestScopeOf(originId: string): string | null {
  const m = /^calendar-check:(.+):\d{4}-\d{2}-\d{2}(?::\d{2})?$/.exec(originId);
  return m ? m[1]! : null;
}

/** The company's calendar day and hour. Pure. */
export function localDayHour(now: Date, timeZone: string): { day: string; hour: number } {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(now);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    return { day: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) };
  } catch {
    return { day: now.toISOString().slice(0, 10), hour: now.getUTCHours() };
  }
}

interface QueryRow {
  id: string;
  status: string;
  scheduled_at: unknown;
  published_at: unknown;
  body: string;
  client_kind: string | null;
  client_ref: string | null;
  client_name: string | null;
  accounts: string | null;
}

interface AccountQueryRow {
  id: string;
  platform: string;
  display_name: string;
  client_kind: string | null;
  client_ref: string | null;
  client_name: string | null;
}

type ScopeRow = Pick<QueryRow, "client_kind" | "client_ref" | "client_name">;

const OPEN_STATUSES = ["backlog", "todo", "in_progress", "in_review", "blocked"] as const;
const PAGE = 200;

interface DigestIssue {
  id: string;
  originId: string;
  scopeKey: string;
}

/** Open Social digest issues of the company, every open status, paged. */
async function openDigestIssues(ctx: PluginContext, companyId: string): Promise<DigestIssue[]> {
  const out: DigestIssue[] = [];
  for (const status of OPEN_STATUSES) {
    for (let offset = 0; offset < PAGE * 20; offset += PAGE) {
      const page = await ctx.issues.list({ companyId, originKind: ORIGIN_KIND, status, limit: PAGE, offset });
      for (const issue of page) {
        const originId = (issue as { originId?: string | null }).originId ?? "";
        const scopeKey = digestScopeOf(originId);
        if (scopeKey) out.push({ id: issue.id, originId, scopeKey });
      }
      if (page.length < PAGE) break;
    }
  }
  return out;
}

function issueLink(issue: { id: string; identifier?: string | null }): string {
  const ident = issue.identifier;
  return ident ? `[${ident}](/${ident.split("-")[0]}/issues/${ident})` : `issue \`${issue.id.slice(0, 8)}\``;
}

export interface CalendarCheckRun {
  ran: boolean;
  slot: string | null;
  opened: number;
  closed: number;
}

/**
 * Runs the check twice a day per company: the first call at or after each slot (06:00, 14:00 local) reports, per scope
 * with findings, cadence gaps or (switch off) readiness dry-run lines, on a new issue for the Social agent, and closes
 * every older open digest issue of that scope. The slot is marked done after the work; before creating, the issue is
 * looked up by `originId` in every status, so a run after a crash never opens a second one. `readiness` is this hour's
 * escalation run (its actions are the dry run). Never throws.
 */
export async function runCalendarCheck(ctx: PluginContext, companyId: string, now: Date = new Date(), opts: { readiness?: { actions: ReadinessAction[] } | null } = {}): Promise<CalendarCheckRun> {
  const none: CalendarCheckRun = { ran: false, slot: null, opened: 0, closed: 0 };
  try {
    const config = await loadSocialConfig(ctx, companyId);
    const timeZone = config.timezone || "UTC";
    const { day, hour } = localDayHour(now, timeZone);
    const slot = slotOf(hour);
    if (!slot) return none;
    const slotKey = `${day}:${slot}`;
    const last = await ctx.state.get(STATE(companyId)).catch(() => null);
    if (last === slotKey) return none;
    const dryRun = config.readinessEscalation ? null : (opts.readiness?.actions ?? null);
    const [rows, accountRows] = await Promise.all([
      ctx.db.query<QueryRow>(
        `SELECT p.id, p.status, p.scheduled_at, p.published_at, p.body, p.client_kind, p.client_ref, p.client_name,
                (SELECT string_agg(d.account_id, ',') FROM ${table(ctx, "destinations")} d WHERE d.post_id = p.id AND d.status <> 'skipped') AS accounts
           FROM ${table(ctx, "posts")} p
          WHERE p.company_id = $1 AND p.archived_at IS NULL AND p.scope = 'org'
            AND coalesce(p.published_at, p.scheduled_at) BETWEEN now() - interval '14 days' AND now() + interval '9 days'
            AND p.status IN ('draft', 'review', 'approved', 'scheduled', 'publishing', 'published', 'partially_published')`,
        [companyId],
      ),
      ctx.db.query<AccountQueryRow>(
        `SELECT id, platform, display_name, client_kind, client_ref, client_name FROM ${table(ctx, "accounts")}
          WHERE company_id = $1 AND scope = 'org' AND status <> 'disabled'`,
        [companyId],
      ),
    ]);
    const keyOf = (row: ScopeRow) => {
      const scope = scopeOfRow(row);
      return scope ? formatClientParam(scope) : "own";
    };
    const byScope = new Map<string, { rows: CalendarRow[]; sample: ScopeRow; accounts: AccountQueryRow[] }>();
    const entryFor = (row: ScopeRow) => {
      const key = keyOf(row);
      const entry = byScope.get(key) ?? { rows: [], sample: { client_kind: row.client_kind, client_ref: row.client_ref, client_name: row.client_name }, accounts: [] };
      byScope.set(key, entry);
      return { key, entry };
    };
    for (const row of rows) {
      const at = WENT_OUT.has(row.status) ? iso(row.published_at) ?? iso(row.scheduled_at) : iso(row.scheduled_at);
      if (!at) continue;
      const { key, entry } = entryFor(row);
      entry.rows.push({ id: row.id, status: row.status, at, body: row.body ?? "", scopeKey: key, accounts: row.accounts ? row.accounts.split(",") : [] });
    }
    for (const account of accountRows) entryFor(account).entry.accounts.push(account);
    const stored = await ctx.state.get(FOCUS_STATE(companyId)).catch(() => null);
    const seenFocus: Record<string, string> = { ...(stored as Record<string, string> | null) };
    const label = `${day} ${slot}:00`;
    let opened = 0;
    // Per scope: the digest of this slot (when it reported), or why it did not; a failed scope, or a quiet one with slots still free, keeps its older digest open.
    const current = new Map<string, { originId: string; link: string }>();
    const keep = new Set<string>();
    for (const [scopeKey, { rows: scoped, sample, accounts }] of byScope) {
      try {
        const scope = scopeOfRow(sample);
        // The 14-day look-back belongs to the findings; the cadence counts every row it is given.
        const findings = calendarFindings(scoped.filter((r) => Date.parse(r.at) <= now.getTime() + 3 * DAY_MS), now.getTime());
        const cadence = accounts.length ? await getCadence(ctx, companyId, scope) : null;
        const names = new Map(accounts.map((a) => [a.id, `${PLATFORM_LABELS[a.platform as SocialPlatform] ?? a.platform} (${a.display_name})`]));
        const gaps = cadence ? cadenceGaps(cadence, accounts.map((a) => ({ id: a.id, platform: a.platform, name: names.get(a.id)! })), scoped.map((r) => ({ at: r.at, accounts: r.accounts })), now, timeZone) : [];
        const fill = cadence ? cadenceSection(cadence, gaps, names) : [];
        const freeSlots = gaps.reduce((n, d) => n + d.free.length, 0);
        const wouldEscalate = dryRun ? dryRun.filter((a) => a.scopeKey === scopeKey) : [];
        // Free slots alone are no news: they are reported with something else to do, or a focus not yet reported.
        const soon = freeSlots ? unapprovedSoon(scoped, now.getTime()) : [];
        // A focus that cannot be read counts as changed, so a failed read never hides the slots.
        const focus = freeSlots ? await focusFingerprint(ctx, companyId, scope).catch(() => null) : null;
        const focusChanged = freeSlots > 0 && (focus === null || focus !== seenFocus[scopeKey]);
        if (findingsEmpty(findings) && wouldEscalate.length === 0 && soon.length === 0 && !focusChanged) {
          // Slots still free: an open digest still holds that work, so it is not closed either.
          if (freeSlots) keep.add(scopeKey);
          continue;
        }
        const originId = digestOrigin(scopeKey, day, slot);
        // Every status: a crash after the create, or a person who already closed this slot's issue, opens nothing new.
        const existing = (await ctx.issues.list({ companyId, originKind: ORIGIN_KIND, originId, limit: 5 }))[0] ?? null;
        if (existing) {
          current.set(scopeKey, { originId, link: issueLink(existing) });
          if (focus !== null) seenFocus[scopeKey] = focus;
          continue;
        }
        const pagePath = await socialPath(ctx, companyId, { tab: "calendar" }, scope).catch(() => null);
        const counts = [freeSlots ? `${freeSlots} free slots to fill` : "", findings.missed.length ? `${findings.missed.length} missed` : "", findings.duplicates.length ? `${findings.duplicates.length} same-opening groups` : "", soon.length ? `${soon.length} not approved, due within 48 h` : "", wouldEscalate.length ? `${wouldEscalate.length} to escalate (dry run)` : ""].filter(Boolean).join(", ");
        const readiness = config.readinessEscalation ? [] : readinessDryRunSection(dryRun ? wouldEscalate : null, timeZone);
        const description = calendarCheckDescription(findings, timeZone, pagePath, fill, readiness, soon);
        const assignee = await socialAssignee(ctx, companyId);
        const created = await createIssueSafely(ctx, {
          companyId,
          projectId: await projectIdForRow(ctx, companyId, sample),
          title: `${clientPrefix(sample)}Social calendar check ${label}: ${counts}`,
          description,
          capLongDescription: true,
          priority: findings.duplicates.some((g) => g.doublePublish) ? "high" : "medium",
          originKind: ORIGIN_KIND,
          originId,
          assigneeAgentId: assignee.assigneeAgentId,
          assigneeUserId: assignee.assigneeUserId,
          wakeReason: `Social calendar check (${slot}:00)`,
        });
        const issue = (await ctx.issues.get(created.id, companyId).catch(() => null)) as { identifier?: string | null } | null;
        current.set(scopeKey, { originId, link: issueLink({ id: created.id, identifier: issue?.identifier }) });
        opened += 1;
        if (focus !== null) seenFocus[scopeKey] = focus;
      } catch (error) {
        keep.add(scopeKey);
        ctx.logger.info("Social calendar check issue not opened", { companyId, scope: scopeKey, error: error instanceof Error ? error.message : String(error) });
      }
    }
    const closed = await closeOlderDigests(ctx, companyId, label, current, keep);
    await ctx.state.set(STATE(companyId), slotKey);
    // After the slot marker: a run repeated after a crash still sees the change and finds its own issue.
    await ctx.state.set(FOCUS_STATE(companyId), seenFocus);
    return { ran: true, slot, opened, closed };
  } catch (error) {
    ctx.logger.info("Social calendar check skipped", { companyId, error: error instanceof Error ? error.message : String(error) });
    return none;
  }
}

/** Closes every open digest issue that is not this slot's, scope by scope. A scope in `keep` is left as it is. */
async function closeOlderDigests(ctx: PluginContext, companyId: string, label: string, current: Map<string, { originId: string; link: string }>, keep: Set<string>): Promise<number> {
  let closed = 0;
  const open = await openDigestIssues(ctx, companyId).catch((error: unknown) => {
    ctx.logger.info("Social calendar check: open digests not listed", { companyId, error: error instanceof Error ? error.message : String(error) });
    return [] as DigestIssue[];
  });
  for (const issue of open) {
    if (keep.has(issue.scopeKey)) continue;
    const now = current.get(issue.scopeKey);
    if (now?.originId === issue.originId) continue;
    const why = now ? `Replaced by ${now.link}, the ${label} calendar check.` : `The ${label} calendar check found nothing new to report for this scope.`;
    try {
      await ctx.issues.createComment(issue.id, `${why} Closing this issue.`, companyId);
      await ctx.issues.update(issue.id, { status: "done" }, companyId);
      closed += 1;
    } catch (error) {
      ctx.logger.info("Social calendar check: older digest not closed", { companyId, issueId: issue.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return closed;
}
