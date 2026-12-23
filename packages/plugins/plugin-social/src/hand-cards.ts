/**
 * Copies that wait for a person to post them by hand (`awaiting_manual`): one card per scope per day, expiry, and the
 * clean-up of cards nobody needs any more. Runs inside `publish-due`, after the due posts went out:
 *
 * 1. Expiry: a copy nobody posted within `handPostExpiryHours` of its slot (or of the moment it
 *    started to wait, when that is later) is skipped, so it never gets a new card.
 * 2. Daily cards: each waiting copy joins the card of its scope and day. A copy from before 0.40.0 still points to a
 *    card of its own post; that card closes with a link to the daily one.
 * 3. Sweep: open hand-post cards that no waiting copy points to are closed.
 *
 * Each step handles at most 20 per company per run and can be repeated after a crash. Nothing here calls a platform or
 * marks a copy as posted.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { localDayHour } from "./calendar-check.js";
import { clientPrefix, formatClientParam, scopeOfRow } from "./clients.js";
import { loadSocialConfig, type SocialConfig } from "./config.js";
import { type HandCopyRow, expiredHandCopies, handCopiesOfCard, handCopiesWithoutCard, iso, markHandCardFailed, setHandCard, skipAwaitingDestination, waitingHandCardIds } from "./db.js";
import { clip } from "./domain.js";
import { closeManualPostIssue, createIssueSafely, OPEN_STATUS, OPEN_STATUSES, ORIGIN_KIND, personAssignee, projectIdForRow, SOCIAL_ORIGINS } from "./issues.js";
import { knownCompanies } from "./modules.js";
import { socialPath } from "./oauth/flow.js";
import { isSocialPlatform, PLATFORM_LABELS } from "./platforms.js";
import { whenText } from "./schedule.js";

/** Copies expired, copies moved to a card and cards swept: each at most this many per company per run. */
export const HAND_LIMIT = 20;
const PAGE = 200;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const slotOf = (row: HandCopyRow) => iso(row.slot) ?? new Date().toISOString();
const waits = (row: HandCopyRow) => row.status === "awaiting_manual";

/** Text from outside (a platform, a post, an agent) as one line of inline code, so nothing in it works as markdown. Pure. */
export function inlineText(value: string | null | undefined, max: number, fallback: string): string {
  const text = clip((value ?? "").replace(/[\s\p{Cc}\u202A-\u202E\u2066-\u2069]+/gu, " ").replace(/`/g, "").trim(), max).trim();
  return text ? `\`${text}\`` : fallback;
}

/** A stored link as text for the card, or null when it is not one plain http(s) URL. Pure. */
export function plainUrl(value: string | null): string | null {
  return value && /^https?:\/\/[^\s\p{Cc}`<>()[\]"\\]+$/iu.test(value) && URL.canParse(value) ? value : null;
}

/** The card a copy belongs to. A personal post branches first, so it never shares a card with company or client work. Pure. */
export function handCardKey(row: Pick<HandCopyRow, "scope" | "owner_user_id" | "client_kind" | "client_ref">, slot: string, timeZone: string): string {
  const scope = scopeOfRow(row);
  const who = row.scope === "personal" ? `me:${row.owner_user_id ?? "none"}` : scope ? formatClientParam(scope) : "own";
  return `${SOCIAL_ORIGINS.handDay}${who}:${localDayHour(new Date(slot), timeZone).day}`;
}

function link(issue: { id: string; identifier?: string | null }): string {
  const ident = issue.identifier;
  return ident ? `[${ident}](/${ident.split("-")[0]}/issues/${ident})` : `issue \`${issue.id.slice(0, 8)}\``;
}

/** Personal: the owner. Company and client work: whoever added the accounts when that is one person, else the default person. */
async function assigneeFor(ctx: PluginContext, companyId: string, rows: HandCopyRow[]): Promise<string | undefined> {
  if (rows[0]?.scope === "personal") return personAssignee(ctx, companyId, rows[0].owner_user_id);
  const added = [...new Set(rows.map((r) => r.added_by))];
  return personAssignee(ctx, companyId, added.length === 1 ? added[0] : null);
}

const POST_ID = "POST-ID";

/** A link to a post on the page of its scope, with POST_ID where the id goes. */
async function postLink(ctx: PluginContext, companyId: string, row: HandCopyRow): Promise<string | null> {
  if (row.scope !== "personal") return socialPath(ctx, companyId, { tab: "posts", post: POST_ID }, scopeOfRow(row));
  const prefix = await ctx.companies.get(companyId).then((c) => c?.issuePrefix, () => null);
  return prefix ? `/${prefix}/mysocial?post=${POST_ID}` : null;
}

async function settledText(ctx: PluginContext, companyId: string, row: HandCopyRow, names: Map<string, string>): Promise<string> {
  if (row.status === "published") {
    const url = plainUrl(row.external_url);
    return url ? `posted: ${url}` : "posted";
  }
  let who = row.skipped_by_kind === "auto" ? "automatically" : row.skipped_by_kind === "agent" ? "by an agent" : "by a person";
  if (row.skipped_by_kind === "agent" && row.skipped_by_id) {
    const id = row.skipped_by_id;
    if (!names.has(id)) names.set(id, (await ctx.agents.get(id, companyId).catch(() => null))?.name ?? "an agent");
    who = `by ${inlineText(names.get(id), 80, "an agent")}`;
  }
  return `skipped ${who}: ${inlineText(row.skip_reason, 500, "no reason stored")}`;
}

/** The whole text of a daily card, from what the database says now. */
async function cardText(ctx: PluginContext, companyId: string, rows: HandCopyRow[], timeZone: string): Promise<string> {
  const base = await postLink(ctx, companyId, rows[0]!);
  const names = new Map<string, string>();
  const line = (row: HandCopyRow) => {
    const platform = isSocialPlatform(row.platform) ? PLATFORM_LABELS[row.platform] : inlineText(row.platform, 40, "Unknown platform");
    const first = inlineText(row.body.trim().split("\n")[0], 80, "(no text)");
    const post = base ? `[open the post](${base.replace(POST_ID, row.post_id)})` : `post \`${row.post_id}\``;
    return `- **${platform}** · ${inlineText(row.account_name, 120, "deleted account")}, ${whenText(slotOf(row), timeZone)}: ${first} (${post}, id \`${row.post_id}\`)`;
  };
  const settled: string[] = [];
  for (const row of rows.filter((r) => !waits(r))) settled.push(`${line(row)}: ${await settledText(ctx, companyId, row, names)}`);
  const waiting = rows.filter(waits).map(line);
  return [
    "These accounts have no publishing link, so a person posts these approved copies:",
    "",
    ...(waiting.length ? waiting : ["Nothing waits any more."]),
    ...(settled.length ? ["", "Settled:", "", ...settled] : []),
    "",
    "What to do for each copy:",
    "1. Open the post and press **Post by hand** under the account: the caption is copied, the media is shared or saved, and the platform opens.",
    "2. Post it there, then press **Mark as posted** and paste the link. Will it not be posted? Press **Skip** and say why.",
    "",
    "This issue closes itself when nothing on it waits.",
  ].join("\n");
}

/**
 * Bring one hand-post card in line with the database: rebuild its text, and close it when no copy that points to it
 * waits, across all posts. `added`: copies the job just put on it, so a card that is closed opens again. An issue that
 * is not a hand-post card (a failed copy points to its failure issue) is left alone. Never throws; the sweep retries.
 * Returns true when it closed the card.
 */
export async function refreshHandCard(ctx: PluginContext, companyId: string, issueId: string, options: { added?: Set<string>; timeZone?: string } = {}): Promise<boolean> {
  try {
    const issue = await ctx.issues.get(issueId, companyId);
    const origin = issue?.originId ?? "";
    const daily = origin.startsWith(SOCIAL_ORIGINS.handDay);
    if (!issue || (!daily && !origin.startsWith(SOCIAL_ORIGINS.manualPost))) return false;
    const rows = await handCopiesOfCard(ctx, companyId, issueId);
    const waiting = rows.some(waits);
    const open = OPEN_STATUS.has(String(issue.status));
    const patch: Parameters<PluginContext["issues"]["update"]>[1] = {};
    if (daily && rows.length) {
      const text = await cardText(ctx, companyId, rows, options.timeZone ?? (await loadSocialConfig(ctx, companyId)).timezone);
      if (text.trim() !== (issue.description ?? "").trim()) patch.description = text;
    }
    if (options.added?.size && waiting) {
      if (!open) patch.status = "todo";
      // Accounts of a second person joined: the card moves on, unless a person already gave it to somebody else.
      const before = rows.filter((r) => !options.added!.has(r.id));
      const now = await assigneeFor(ctx, companyId, rows);
      if (before.length && now && now !== issue.assigneeUserId && issue.assigneeUserId === (await assigneeFor(ctx, companyId, before))) patch.assigneeUserId = now;
    }
    if (Object.keys(patch).length) await ctx.issues.update(issueId, patch, companyId);
    if (waiting || !open) return false;
    if (!(await closeManualPostIssue(ctx, companyId, issueId))) return false;
    // The job may have added a copy between the read and the close.
    if (!(await handCopiesOfCard(ctx, companyId, issueId)).some(waits)) return true;
    await ctx.issues.update(issueId, { status: "todo" }, companyId);
    return false;
  } catch (error) {
    ctx.logger.info("Could not refresh the hand-post card", { companyId, issueId, error: message(error) });
    return false;
  }
}

/** `refreshHandCard` for every card a set of copies points to. */
export async function refreshHandCards(ctx: PluginContext, companyId: string, copies: Array<{ issue_id: string | null }>): Promise<void> {
  for (const id of new Set(copies.map((c) => c.issue_id))) if (id) await refreshHandCard(ctx, companyId, id);
}

/** The one card with this key, in any status: open is reused, closed is opened again, none is created. Only the job calls this. */
async function ensureHandCard(ctx: PluginContext, companyId: string, key: string, rows: HandCopyRow[], timeZone: string): Promise<string> {
  const found = (await ctx.issues.list({ companyId, originKind: ORIGIN_KIND, originId: key, limit: 50 })).filter((i) => i.originId === key);
  const card = found.find((i) => OPEN_STATUS.has(String(i.status))) ?? found[0];
  if (card) {
    if (!OPEN_STATUS.has(String(card.status))) await ctx.issues.update(card.id, { status: "todo" }, companyId);
    return card.id;
  }
  const first = rows[0]!;
  const created = await createIssueSafely(ctx, {
    companyId,
    projectId: await projectIdForRow(ctx, companyId, first),
    title: `${clientPrefix(first)}Post by hand${first.scope === "personal" ? " (My Social)" : ""}: ${key.slice(-10)}`,
    description: await cardText(ctx, companyId, rows, timeZone),
    priority: "medium",
    originKind: ORIGIN_KIND,
    originId: key,
    assigneeUserId: await assigneeFor(ctx, companyId, rows),
    wake: false,
  });
  return created.id;
}

/** Close the per-post card a copy had before 0.40.0, with a link to its daily card. */
async function closeOldCard(ctx: PluginContext, companyId: string, oldId: string, cardId: string): Promise<void> {
  const old = await ctx.issues.get(oldId, companyId);
  if (!old?.originId?.startsWith(SOCIAL_ORIGINS.manualPost) || !OPEN_STATUS.has(String(old.status))) return;
  const card = await ctx.issues.get(cardId, companyId);
  await closeManualPostIssue(ctx, companyId, oldId, `Hand-posts now share one card per day. This one moved to ${link(card ?? { id: cardId })}. Closing this issue.`);
}

async function expireCopies(ctx: PluginContext, config: SocialConfig, settle: Settle): Promise<number> {
  const { companyId, handPostExpiryHours: hours, timezone } = config;
  if (hours === 0) return 0;
  const skipped: HandCopyRow[] = [];
  for (const row of await expiredHandCopies(ctx, companyId, hours, HAND_LIMIT)) {
    const reason = `Not posted within ${hours} h of its slot (${whenText(slotOf(row), timezone)})`;
    // False: a person settled it in the meantime, and that stands.
    if (await skipAwaitingDestination(ctx, { companyId, postId: row.post_id, destinationId: row.id, by: { kind: "auto", id: null }, reason })) skipped.push(row);
  }
  for (const postId of new Set(skipped.map((r) => r.post_id))) {
    // A post left unsettled is picked up at the start of the next run (scheduledPostsWithoutWork).
    await settle(companyId, postId).catch((error: unknown) => ctx.logger.info("Could not settle a post after its hand-post expired", { companyId, postId, error: message(error) }));
  }
  await refreshHandCards(ctx, companyId, skipped);
  return skipped.length;
}

async function moveToDailyCards(ctx: PluginContext, config: SocialConfig): Promise<number> {
  const { companyId, timezone } = config;
  const groups = new Map<string, HandCopyRow[]>();
  for (const row of await handCopiesWithoutCard(ctx, companyId, HAND_LIMIT)) {
    const key = handCardKey(row, slotOf(row), timezone);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  let moved = 0;
  for (const [key, rows] of groups) {
    try {
      const cardId = await ensureHandCard(ctx, companyId, key, rows, timezone);
      for (const oldId of new Set(rows.map((r) => r.issue_id))) if (oldId && oldId !== cardId) await closeOldCard(ctx, companyId, oldId, cardId);
      // Last, so a crash before this line repeats the steps above and loses nothing.
      moved += await setHandCard(ctx, companyId, rows.map((r) => r.id), cardId, key);
      await refreshHandCard(ctx, companyId, cardId, { added: new Set(rows.map((r) => r.id)), timeZone: timezone });
    } catch (error) {
      ctx.logger.info("Could not put hand-post copies on their daily card; a later run tries again", { companyId, key, error: message(error) });
      await markHandCardFailed(ctx, companyId, rows.map((r) => r.id)).catch(() => undefined);
    }
  }
  return moved;
}

/** Cards the sweep could not close, the longest-untried first. In memory: after a restart they are simply tried again. */
const unclosed = new WeakMap<PluginContext, Set<string>>();

async function sweepCards(ctx: PluginContext, companyId: string): Promise<number> {
  const cards: string[] = [];
  for (const status of OPEN_STATUSES) {
    for (let offset = 0; offset < PAGE * 20; offset += PAGE) {
      const page = await ctx.issues.list({ companyId, originKind: ORIGIN_KIND, status, limit: PAGE, offset });
      for (const { id, originId } of page) if (originId?.startsWith(SOCIAL_ORIGINS.handDay) || originId?.startsWith(SOCIAL_ORIGINS.manualPost)) cards.push(id);
      if (page.length < PAGE) break;
    }
  }
  if (cards.length === 0) return 0;
  const needed = new Set(await waitingHandCardIds(ctx, companyId));
  const failed = unclosed.get(ctx) ?? new Set<string>();
  unclosed.set(ctx, failed);
  const orphans = new Set(cards.filter((c) => !needed.has(c)));
  // Failed ones last, so they cannot use up the limit of every run.
  const queue = [...[...orphans].filter((c) => !failed.has(c)), ...[...failed].filter((c) => orphans.has(c))];
  let closed = 0;
  for (const id of queue.slice(0, HAND_LIMIT)) {
    failed.delete(id);
    if (await refreshHandCard(ctx, companyId, id)) closed += 1;
    else failed.add(id);
  }
  return closed;
}

type Settle = (companyId: string, postId: string) => Promise<void>;
export interface HandCardsSummary {
  expired: number;
  moved: number;
  swept: number;
}

const busy = new WeakSet<PluginContext>();

/**
 * Expiry, daily cards and sweep for every company that has Social on and its settings saved.
 *
 * The host gives a job 5 minutes and then starts the next run while the worker is still busy with the old one. Two runs
 * side by side could open the same card twice, so this part runs once at a time. Publishing needs no such guard: it
 * claims each copy in one UPDATE.
 */
export async function runHandCards(ctx: PluginContext, on: (companyId: string) => Promise<boolean>, ensureCompany: (companyId: string) => Promise<void>, settle: Settle): Promise<HandCardsSummary> {
  const summary: HandCardsSummary = { expired: 0, moved: 0, swept: 0 };
  if (busy.has(ctx)) {
    ctx.logger.info("Hand-post cards skipped: the previous run is still busy");
    return summary;
  }
  busy.add(ctx);
  try {
    for (const companyId of await knownCompanies(ctx)) {
      try {
        if (!(await on(companyId))) continue;
        await ensureCompany(companyId).catch(() => undefined);
        const config = await loadSocialConfig(ctx, companyId);
        if (!config.saved) continue;
        summary.expired += await expireCopies(ctx, config, settle);
        summary.moved += await moveToDailyCards(ctx, config);
        summary.swept += await sweepCards(ctx, companyId);
      } catch (error) {
        ctx.logger.error("Hand-post cards failed for company", { companyId, error: message(error) });
      }
    }
  } catch (error) {
    ctx.logger.error("Hand-post cards failed", { error: message(error) });
  } finally {
    busy.delete(ctx);
  }
  return summary;
}
