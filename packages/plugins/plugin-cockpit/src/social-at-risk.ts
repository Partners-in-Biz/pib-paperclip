/**
 * Social's `social.posts.at-risk` → one owner decision card per scope (PAR-17962 T2, plan Q&A 17-19).
 *
 * Social sends, every hourly run, each scope's org posts that are 12 h or less from their time and still not
 * scheduled, and one empty list when a scope's list empties (level-triggered: the event can be lost, so it is
 * re-sent). The Cockpit turns that into one card for the owner:
 * - a card with NO effect (`openCockpitDecision`): the answer goes back to the Operator (asks.ts `handBack`),
 *   who gets the posts scheduled or archives them; nothing runs on a yes;
 * - one open card per scope: its issue carries the fixed origin id `cockpit:ask:social-at-risk:<scope>:<companyId>`,
 *   so a later event finds it and updates its list (one comment with what changed) instead of opening another;
 * - at most one new card per scope per day once the owner answered or closed one: later posts that day reach
 *   PiB through Social's own scope-day issue, the next day may open a new card; a card opened on day D stays the
 *   open card after midnight;
 * - an empty list resolves the open card (ask resolved, issue done); the next non-empty list opens a new one;
 * - no owner: skipped with a log line; Social re-sends hourly, so the card opens once an owner is set.
 *
 * The handler runs on a plugin event: there is no agent run and no person behind it.
 *
 * Every text a post author or client controls (`firstLine`, `scopeName`) reaches the card, and through the
 * hand-back the Operator agent, only inside inline code (`fenced`); `steps` must be one of the known step names,
 * `id` keeps only id characters and `link` must be a plain Paperclip path or https address (PAR-8137).
 * Events for one scope are handled one at a time (`serial`), so a re-send that arrives during a run never
 * opens a second card.
 */
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import type { SocialPostAtRisk, SocialPostsAtRisk } from "@partnersinbiz/pib-plugin-kit";
import { getAsk } from "./asks.js";
import { safeHref } from "./ask-model.js";
import { ORIGIN_ID } from "./constants.js";
import { findCockpitDecision, openCockpitDecision, resolveCockpitAsk, updateCockpitDecision, type CockpitDecisionCard } from "./effects.js";
import { message, type Env } from "./env.js";

/** The two answers, exactly (PiB, PAR-17974). The first is recommended. */
export const AT_RISK_OPTIONS = ["Get them scheduled today (PiB follows up)", "Skip these posts"] as const;

/** A post body starting with exactly this marks the live acceptance check (plan Q&A 19). */
export const TEST_MARKER = "Test: PAR-17962 readiness check";
export const TEST_LINE = "This is a test card; no action is needed.";

const STATE_NAMESPACE = "social-at-risk";
const SCOPE_KEY = /^(own|(company|contact):[A-Za-z0-9_-]{1,64})$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_POSTS = 200;
const LISTED = 20;
const LINKED = 10;

/** The missing-step names Social sends (kit `SocialPostAtRisk.steps`); anything else is dropped. */
export const KNOWN_STEPS: ReadonlySet<string> = new Set(["destination", "media", "review", "approval", "schedule"]);

/** Untrusted text as one line of inline code: backticks and line breaks cannot leave the span. */
export function fenced(value: string, empty = "(no text)"): string {
  const inner = value.replace(/`/g, "'").replace(/\s+/g, " ").trim();
  return `\`${inner || empty}\``;
}

/** One scope's events run one after another in this worker (find-then-create is not atomic). */
const chains = new Map<string, Promise<unknown>>();
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (chains.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  chains.set(key, tail);
  void tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return run;
}

/** The fixed origin id of a scope's card (no date: one open card per scope at a time). */
export function atRiskOriginId(scopeKey: string, companyId: string): string {
  return `${ORIGIN_ID.ask}social-at-risk:${scopeKey}:${companyId}`;
}

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

function safeLink(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 500 || /[\s()<>`"'\\[\]]/.test(value)) return null;
  if (!/^\/[^/]/.test(value) && !value.startsWith("https://")) return null;
  return safeHref(value);
}

/** The payload, checked; null when it is not a usable list. */
export function parseAtRisk(raw: unknown): SocialPostsAtRisk | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  const scopeKey = typeof p.scopeKey === "string" ? p.scopeKey : "";
  const day = typeof p.day === "string" ? p.day : "";
  if (typeof p.companyId !== "string" || !SCOPE_KEY.test(scopeKey) || !DAY.test(day) || !Array.isArray(p.posts)) return null;
  const posts: SocialPostAtRisk[] = [];
  for (const item of p.posts.slice(0, MAX_POSTS)) {
    if (!item || typeof item !== "object") continue;
    const post = item as Record<string, unknown>;
    const id = text(post.id, 80).replace(/[^A-Za-z0-9_-]/g, "");
    if (!id || posts.some((x) => x.id === id)) continue;
    posts.push({
      id,
      at: text(post.at, 40),
      steps: Array.isArray(post.steps) ? post.steps.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter((s) => KNOWN_STEPS.has(s)).slice(0, 8) : [],
      link: safeLink(post.link),
      firstLine: text(post.firstLine, 80),
    });
  }
  return { companyId: p.companyId, scopeKey, scopeName: text(p.scopeName, 80) || null, day, posts };
}

/** True when every listed post is the live check's test post (the exact prefix, not any "Test:"). */
export function isTestList(posts: SocialPostAtRisk[]): boolean {
  return posts.length > 0 && posts.every((p) => p.firstLine.startsWith(TEST_MARKER));
}

function hoursLeft(at: string, now: Date): string {
  const ms = Date.parse(at) - now.getTime();
  if (!Number.isFinite(ms)) return "soon";
  if (ms <= 0) return "time passed";
  return `in about ${Math.max(1, Math.round(ms / 3_600_000))} h`;
}

function postLine(p: SocialPostAtRisk, now: Date): string {
  return `- ${hoursLeft(p.at, now)} · \`${p.id.slice(0, 8)}\` · ${fenced(p.firstLine)} · next: **${p.steps[0] ?? "schedule"}**`;
}

/** The card for one scope's list. Pure. */
export function atRiskCard(list: SocialPostsAtRisk, now: Date): { title: string; description: string; card: CockpitDecisionCard } {
  const n = list.posts.length;
  const test = isTestList(list.posts);
  // The client's name is fenced in the text and left out of the title (a title is not rendered as markdown).
  const where = list.scopeName ? ` (client ${fenced(list.scopeName)})` : "";
  const title = `${test ? "Test: " : ""}${n} planned ${n === 1 ? "post" : "posts"}${list.scopeName ? " for a client" : ""} not scheduled, 12 h or less to go`;
  const question = `${test ? `${TEST_LINE} ` : ""}${n === 1 ? "This planned post is" : `These ${n} planned posts are`}${where} 12 h or less from ${n === 1 ? "its" : "their"} time and still not scheduled, so ${n === 1 ? "it will" : "they will"} not go out. What should happen?`;
  const lines = list.posts.slice(0, LISTED).map((p) => postLine(p, now));
  if (n > LISTED) lines.push(`- and ${n - LISTED} more on the calendar`);
  const why = ["Only a scheduled post is published. PiB already has these on its scope-day issue.", "", ...lines].join("\n");
  const calendar = list.posts.find((p) => p.link)?.link ?? null;
  const links = [
    ...(calendar ? [{ label: "Social calendar", href: calendar }] : []),
    ...list.posts.filter((p) => p.link).slice(0, LINKED).map((p) => ({ label: `Post ${p.id.slice(0, 8)}`, href: p.link! })),
  ];
  const steps = ["Open the Social calendar and look at the posts listed.", `Reply with one option: "${AT_RISK_OPTIONS[0]}" and PiB gets every step done today; "${AT_RISK_OPTIONS[1]}" and PiB archives them.`];
  const description = [...(test ? [TEST_LINE, ""] : []), question, "", why].join("\n");
  return { title, description, card: { question, why, options: [...AT_RISK_OPTIONS], links, steps } };
}

/** What the Cockpit remembers per scope: the last card, its list, and the day it was answered or closed. */
interface ScopeState {
  askId: string;
  issueId: string;
  openedDay: string;
  postIds: string[];
  /** How the last card closed: `empty` (Social's list emptied, a new list opens a new card) or `owner` (answered or closed by a person). */
  closedHow: "empty" | "owner" | null;
  /** The company day the owner's answer or close was first seen (no second card that day). */
  closedDay: string | null;
}

function stateKey(companyId: string, scopeKey: string) {
  return { scopeKind: "company" as const, scopeId: companyId, namespace: STATE_NAMESPACE, stateKey: scopeKey };
}

async function readState(env: Env, companyId: string, scopeKey: string): Promise<ScopeState | null> {
  const raw = (await env.ctx.state.get(stateKey(companyId, scopeKey)).catch(() => null)) as Partial<ScopeState> | null;
  return raw && typeof raw.askId === "string" && typeof raw.issueId === "string" ? { openedDay: "", postIds: [], closedHow: null, closedDay: null, ...raw } as ScopeState : null;
}

async function writeState(env: Env, companyId: string, scopeKey: string, state: ScopeState): Promise<void> {
  await env.ctx.state.set(stateKey(companyId, scopeKey), state).catch((error) => env.ctx.logger.info("Social at-risk card: state not saved", { companyId, scopeKey, error: message(error) }));
}

function changeComment(added: SocialPostAtRisk[], removed: string[], now: Date, full: SocialPostsAtRisk | null): string {
  if (full) return ["**The list of posts at risk, as it stands now:**", "", ...full.posts.slice(0, LISTED).map((p) => postLine(p, now))].join("\n");
  const out = ["**The list of posts at risk changed.**"];
  if (added.length) out.push("", "Added:", ...added.slice(0, LISTED).map((p) => postLine(p, now)));
  if (removed.length) out.push("", `No longer at risk (scheduled, published, archived or moved): ${removed.slice(0, LISTED).map((id) => `\`${id.slice(0, 8)}\``).join(", ")}`);
  return out.join("\n");
}

export type AtRiskOutcome = "dropped" | "opened" | "updated" | "unchanged" | "resolved" | "skipped" | "none";

/** Handles one `social.posts.at-risk` event. Never throws for a bad payload; host failures propagate to the caller's log. */
export async function onSocialPostsAtRisk(env: Env, event: Pick<PluginEvent, "companyId" | "payload">): Promise<AtRiskOutcome> {
  const companyId = event.companyId;
  const sent = (event.payload as { companyId?: unknown } | null)?.companyId;
  if (!companyId || sent !== companyId) {
    env.ctx.logger.info("Social at-risk card: event dropped, the payload names another company", { companyId, payloadCompanyId: typeof sent === "string" ? sent : null });
    return "dropped";
  }
  const list = parseAtRisk(event.payload);
  if (!list) {
    env.ctx.logger.info("Social at-risk card: event dropped, the payload is not a usable list", { companyId });
    return "dropped";
  }
  return serial(`${companyId}:${list.scopeKey}`, () => handleList(env, companyId, list));
}

async function handleList(env: Env, companyId: string, list: SocialPostsAtRisk): Promise<AtRiskOutcome> {
  const now = env.now();
  const originId = atRiskOriginId(list.scopeKey, companyId);
  const found = await findCockpitDecision(env, companyId, originId);
  const state = await readState(env, companyId, list.scopeKey);
  const ids = list.posts.map((p) => p.id);

  if (ids.length === 0) {
    if (!found.ask) return "none";
    const done = await resolveCockpitAsk(env, found.ask, "Every listed post is now scheduled, published or archived, or no longer at risk, so this card is closed. Nothing else to do.");
    await writeState(env, companyId, list.scopeKey, { askId: found.ask.id, issueId: found.ask.issueId, openedDay: state?.openedDay ?? list.day, postIds: [], closedHow: "empty", closedDay: list.day });
    return done ? "resolved" : "none";
  }

  const next = atRiskCard(list, now);
  if (found.ask) {
    // The open card (also the one opened before midnight): update its list, never a second card.
    const known = state?.askId === found.ask.id ? state.postIds : null;
    const added = known ? list.posts.filter((p) => !known.includes(p.id)) : [];
    const removed = known ? known.filter((id) => !ids.includes(id)) : [];
    let outcome: AtRiskOutcome = "unchanged";
    if (!known || added.length || removed.length) {
      const updated = await updateCockpitDecision(env, found.ask, { ...next, comment: changeComment(added, removed, now, known ? null : list) });
      if (updated) outcome = "updated";
    }
    await writeState(env, companyId, list.scopeKey, { askId: found.ask.id, issueId: found.ask.issueId, openedDay: known ? state!.openedDay : list.day, postIds: ids, closedHow: null, closedDay: null });
    return outcome;
  }

  // No open card. After the owner answered or closed the last one, no new card the same day (Social's PiB comment covers it).
  if (state && state.closedHow !== "empty") {
    const last = await getAsk(env, companyId, state.askId);
    if (!last || last.status !== "open") {
      // The answer is first seen now; an answer within the hour around midnight counts for the new day.
      const closedDay = state.closedDay ?? list.day;
      if (!state.closedDay || state.closedHow !== "owner") await writeState(env, companyId, list.scopeKey, { ...state, closedHow: "owner", closedDay });
      if (closedDay === list.day) {
        env.ctx.logger.info("Social at-risk card: not opened again today, the owner already answered", { companyId, scopeKey: list.scopeKey, day: list.day });
        return "skipped";
      }
    }
  }

  const opened = await openCockpitDecision(env, companyId, { originId, title: next.title, description: next.description, card: next.card });
  if (opened.action === "skipped") {
    env.ctx.logger.info("Social at-risk card: skipped", { companyId, scopeKey: list.scopeKey, reason: opened.reason });
    return "skipped";
  }
  await writeState(env, companyId, list.scopeKey, { askId: opened.askId, issueId: opened.issueId, openedDay: list.day, postIds: ids, closedHow: null, closedDay: null });
  return opened.action === "opened" ? "opened" : "unchanged";
}
