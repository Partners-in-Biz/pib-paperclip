/**
 * The Daily Paper (worker side): where editions and the owner's section list
 * are kept, the agent tools that read the assignment and publish an edition,
 * the page actions of Cockpit → Paper, and the 15-minute tick that asks the
 * Operator for the evening edition and compiles an edition itself when none
 * arrived.
 *
 * Storage is plugin state per company (namespace `cockpit`): the settings, one
 * document per edition, one list per month for the archive, and a small meta
 * record (the edition counter, the months that have editions, what was last
 * asked for and published).
 */
import type { PluginContext, PluginPerformActionContext, ToolResult, ToolRunContext } from "@paperclipai/plugin-sdk";
import {
  accessCompanyScope,
  accessGrantScope,
  clean,
  clientProjectLinks,
  createWorkIssue,
  decideAccess,
  parseAccessRow,
  textArrayParam,
  toolFail,
  toolOk,
  type AccessGuard,
} from "@partnersinbiz/pib-plugin-kit";
import { companyBrief, postDailyBrief } from "./brief.js";
import { assignableUser, ORIGIN, PLUGIN_KEY } from "./constants.js";
import { getRoles, listRoles } from "./db.js";
import { CockpitError, message, type Env } from "./env.js";
import { linkFor } from "./health.js";
import { NAMESPACE } from "./namespace.js";
import {
  briefToEdition,
  checkPublish,
  compileEdition,
  countWords,
  defaultSettings,
  EDITION_LABEL,
  editionMarkdown,
  fallbackDue,
  indexEntry,
  isDate,
  isEdition,
  longDate,
  monthOf,
  normalizeSections,
  normalizeSettings,
  PAPER_EDITIONS,
  PAPER_LIMITS,
  paperName,
  parseEdition,
  parseIndex,
  runsToday,
  sastDate,
  sastMinutes,
  SECTION_PRESETS,
  shortDate,
  taskDue,
  timeMinutes,
  upsertIndex,
  WRITING_RULES,
  type PaperEditionDoc,
  type PaperEditionKey,
  type PaperIndexEntry,
  type PaperSectionSpec,
  type PaperSettings,
  type PublishInput,
} from "./paper-model.js";
import { PAPER_TOOL_NAMES } from "./paper-tool-declarations.js";
import { notifyOwner } from "./push/notify.js";
import { operatorAgentId } from "./roles.js";
import { TOOL_NAMES } from "./tools.js";

const keyPrefix = (ownerUserId?: string | null) => (ownerUserId ? `paper:u:${ownerUserId}:` : "paper:");
const key = (companyId: string, stateKey: string) => ({ scopeKind: "company" as const, scopeId: companyId, namespace: "cockpit", stateKey });
const SETTINGS = (companyId: string, ownerUserId?: string | null) => key(companyId, `${keyPrefix(ownerUserId)}settings`);
const META = (companyId: string, ownerUserId?: string | null) => key(companyId, `${keyPrefix(ownerUserId)}meta`);
const MONTH = (companyId: string, month: string, ownerUserId?: string | null) => key(companyId, `${keyPrefix(ownerUserId)}index:${month}`);
const EDITION = (companyId: string, date: string, edition: PaperEditionKey, ownerUserId?: string | null) => key(companyId, `${keyPrefix(ownerUserId)}edition:${date}:${edition}`);

/** Origin id of an edition's writing task: one per company, day and edition. */
export const paperTaskOriginId = (companyId: string, date: string, edition: PaperEditionKey) => `cockpit:paper:${companyId}:${date}:${edition}`;

export const paperPath = (date?: string, edition?: PaperEditionKey) => `/cockpit?tab=paper${date ? `&date=${date}` : ""}${edition ? `&edition=${edition}` : ""}`;

type PerEdition<T> = Record<PaperEditionKey, T>;

interface PaperMeta {
  /** Editions published so far (the next one's number is count + 1). */
  count: number;
  /** Months with at least one edition, newest first (`YYYY-MM`). */
  months: string[];
  /** The day each edition was last published for. */
  published: PerEdition<string | null>;
  /** The day a writing task was last opened for, and that task. */
  taskDate: PerEdition<string | null>;
  taskIssueId: PerEdition<string | null>;
  /** When the tick first saw this company: an edition whose time had passed by then is not compiled after the fact. */
  firstSeenAt: string | null;
}

function parseMeta(value: unknown): PaperMeta {
  const row = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const per = (raw: unknown): PerEdition<string | null> => {
    const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    return { morning: typeof r.morning === "string" ? r.morning : null, evening: typeof r.evening === "string" ? r.evening : null };
  };
  return {
    count: typeof row.count === "number" && row.count >= 0 ? Math.floor(row.count) : 0,
    months: Array.isArray(row.months) ? row.months.filter((m): m is string => typeof m === "string" && /^\d{4}-\d{2}$/.test(m)).sort().reverse() : [],
    published: per(row.published),
    taskDate: per(row.taskDate),
    taskIssueId: per(row.taskIssueId),
    firstSeenAt: typeof row.firstSeenAt === "string" ? row.firstSeenAt : null,
  };
}

async function readMeta(env: Env, companyId: string, ownerUserId?: string | null): Promise<PaperMeta> {
  return parseMeta(await env.ctx.state.get(META(companyId, ownerUserId)));
}

export async function readPaperSettings(env: Env, companyId: string, ownerUserId?: string | null): Promise<PaperSettings> {
  return normalizeSettings(await env.ctx.state.get(SETTINGS(companyId, ownerUserId)));
}

export async function savePaperSettings(env: Env, companyId: string, value: unknown, actor: string, ownerUserId?: string | null): Promise<PaperSettings> {
  const next = { ...normalizeSettings(value), updatedAt: env.now().toISOString(), updatedBy: actor };
  for (const edition of PAPER_EDITIONS) {
    if (next.editions[edition].sections.length === 0) throw new CockpitError(`The ${edition} edition needs at least one section. Turn the edition off instead of emptying it.`);
  }
  await env.ctx.state.set(SETTINGS(companyId, ownerUserId), next);
  return next;
}

export async function getEdition(env: Env, companyId: string, date: string, edition: PaperEditionKey, ownerUserId?: string | null): Promise<PaperEditionDoc | null> {
  return parseEdition(await env.ctx.state.get(EDITION(companyId, date, edition, ownerUserId)));
}

export async function listMonth(env: Env, companyId: string, month: string, ownerUserId?: string | null): Promise<PaperIndexEntry[]> {
  return parseIndex(await env.ctx.state.get(MONTH(companyId, month, ownerUserId)));
}

/** The newest editions across months, newest first. */
export async function latestEntries(env: Env, companyId: string, limit: number, ownerUserId?: string | null): Promise<{ entries: PaperIndexEntry[]; months: string[] }> {
  const meta = await readMeta(env, companyId, ownerUserId);
  const entries: PaperIndexEntry[] = [];
  for (const month of meta.months) {
    if (entries.length >= limit) break;
    entries.push(...(await listMonth(env, companyId, month, ownerUserId)));
  }
  return { entries: entries.slice(0, limit), months: meta.months };
}

async function companyInfo(ctx: PluginContext, companyId: string): Promise<{ name: string | null; prefix: string | null }> {
  const company = await ctx.companies.get(companyId).catch(() => null);
  return { name: company?.name ?? null, prefix: company?.issuePrefix ?? null };
}

// ---------------------------------------------------------------------------
// Publish
// ---------------------------------------------------------------------------

export interface PublishResult {
  doc: PaperEditionDoc;
  /** The Cockpit → Paper address of this edition (with the company prefix). */
  href: string;
  /** The Daily brief issue the copy went on; null when that failed. */
  briefIssueId: string | null;
  replaced: boolean;
  closedTaskId: string | null;
  push: string | null;
}

/** `copy: false` leaves the Daily brief issue alone (the edition was read from a brief that is already posted there). */
export async function publishEdition(env: Env, companyId: string, input: PublishInput, by: { source: "agent" | "auto"; agentId: string | null; copy?: boolean; ownerUserId?: string | null }): Promise<PublishResult> {
  const { ctx } = env;
  const now = env.now();
  const ownerScope = by.ownerUserId ?? null;
  const [settings, meta, company, previous] = await Promise.all([
    readPaperSettings(env, companyId, ownerScope),
    readMeta(env, companyId, ownerScope),
    companyInfo(ctx, companyId),
    getEdition(env, companyId, input.date, input.edition, ownerScope),
  ]);
  // A compiled edition never replaces a written one.
  if (previous && previous.source === "agent" && by.source === "auto") throw new CockpitError("A written edition is already published for that day.");
  const agent = by.agentId ? await ctx.agents.get(by.agentId, companyId).catch(() => null) : null;
  const doc: PaperEditionDoc = {
    date: input.date,
    edition: input.edition,
    number: previous?.number || meta.count + 1,
    name: ownerScope ? (settings.name.trim() || "My Daily Paper") : paperName(settings, company.name),
    headline: input.headline,
    standfirst: input.standfirst,
    figures: input.figures,
    sections: input.sections,
    source: by.source,
    author: agent ? String(agent.name) : null,
    authorAgentId: by.agentId,
    publishedAt: now.toISOString(),
    revision: (previous?.revision ?? 0) + 1,
    words: 0,
  };
  doc.words = countWords(doc);
  await ctx.state.set(EDITION(companyId, doc.date, doc.edition, ownerScope), doc);
  const month = monthOf(doc.date);
  await ctx.state.set(MONTH(companyId, month, ownerScope), upsertIndex(await listMonth(env, companyId, month, ownerScope), indexEntry(doc)));
  const latest = meta.published[doc.edition];
  const nextMeta: PaperMeta = {
    ...meta,
    count: previous?.number ? meta.count : meta.count + 1,
    months: meta.months.includes(month) ? meta.months : [...meta.months, month].sort().reverse(),
    published: { ...meta.published, [doc.edition]: !latest || doc.date > latest ? doc.date : latest },
  };

  // The writing task for that day and edition is done once the edition is out (company paper only).
  let closedTaskId: string | null = null;
  if (!ownerScope) {
    try {
      const open = (await ctx.issues.list({ companyId, originKind: ORIGIN.paper as `plugin:${string}`, originId: paperTaskOriginId(companyId, doc.date, doc.edition), limit: 5 })) as Array<{ id: string; status?: string }>;
      for (const task of open) {
        if (["done", "cancelled"].includes(String(task.status))) continue;
        await ctx.issues.update(task.id, { status: "done" }, companyId);
        closedTaskId = task.id;
      }
    } catch (error) {
      ctx.logger.info("Paper: the writing task was not closed", { companyId, error: message(error) });
    }
  }
  await ctx.state.set(META(companyId, ownerScope), nextMeta);

  const href = linkFor(paperPath(doc.date, doc.edition), company.prefix);
  // A copy on the Daily brief issue: company paper only (personal employee papers stay private).
  let briefIssueId: string | null = null;
  if (!ownerScope) {
    try {
      if (by.copy !== false) briefIssueId = (await postDailyBrief(env, companyId, editionMarkdown(doc, href), by.agentId)).issueId;
    } catch (error) {
      ctx.logger.info("Paper: the copy on the Daily brief issue was not posted", { companyId, error: message(error) });
    }
  }
  // One push per edition (to the personal paper owner when scoped, else company owner).
  let push: string | null = null;
  try {
    const recipient = ownerScope ?? assignableUser((await getRoles(ctx, companyId))?.ownerUserId ?? null);
    if (recipient) {
      push = (await notifyOwner(ctx, { companyId, class: "paper", title: `${EDITION_LABEL[doc.edition]}: ${doc.headline}`.slice(0, 120), body: doc.standfirst.slice(0, 240), issueRef: ownerScope ? `paper:u:${ownerScope}:${doc.date}:${doc.edition}` : `paper:${doc.date}:${doc.edition}`, ownerUserId: recipient, url: href }, { now: () => now })).outcome;
    }
  } catch (error) {
    ctx.logger.info("Paper: the push was not sent", { companyId, error: message(error) });
  }
  return { doc, href, briefIssueId, replaced: Boolean(previous), closedTaskId, push };
}

// ---------------------------------------------------------------------------
// The writing task
// ---------------------------------------------------------------------------

const tool = (name: string) => `${PLUGIN_KEY}:${name}`;

export function taskDescription(input: { name: string; edition: PaperEditionKey; date: string }): string {
  const hours = input.edition === "evening" ? 12 : 24;
  return [
    `Write the ${EDITION_LABEL[input.edition].toLowerCase()} of ${input.name} for ${longDate(input.date)}. The owner reads it on Cockpit → Paper.`,
    "",
    `1. Call ${tool(PAPER_TOOL_NAMES.assignment)} with edition "${input.edition}". It gives the sections the owner asked for, each with its instruction, the writing rules, and the last editions (say what changed; do not repeat them).`,
    `2. Call ${tool(TOOL_NAMES.brief)} (windowHours ${hours}) and any other tool a section needs. For a section with source "web", search the web.`,
    `3. Publish with ${tool(PAPER_TOOL_NAMES.publish)}. It puts the edition on Cockpit → Paper, posts a copy on this week's Daily brief issue and closes this task.`,
    "",
    "Only write and publish the paper from this task. Never send, approve or change anything else.",
  ].join("\n");
}

export type RequestResult = { requested: true; issueId: string; created: boolean } | { requested: false; reason: "no-operator" | "operator-paused" | "off" };

/** Statuses in which an agent picks up a task it is given. */
const WORKING = new Set(["active", "idle", "running"]);

/** The Operator when it can write today: linked and not paused, in error or waiting for approval. */
async function writer(env: Env, companyId: string): Promise<{ id: string | null; usable: boolean }> {
  const id = await operatorAgentId(env, companyId).catch(() => null);
  if (!id) return { id: null, usable: false };
  const agent = await env.ctx.agents.get(id, companyId).catch(() => null);
  return { id, usable: Boolean(agent && WORKING.has(String(agent.status))) };
}

/** Opens (or wakes) the Operator's task to write an edition for today. One task per day and edition. */
export async function requestEdition(env: Env, companyId: string, edition: PaperEditionKey, options: { force?: boolean; by?: string; actorUserId?: string | null } = {}): Promise<RequestResult> {
  const { ctx } = env;
  const settings = await readPaperSettings(env, companyId);
  if (!settings.editions[edition].enabled && !options.force) return { requested: false, reason: "off" };
  const who = await writer(env, companyId);
  if (!who.id) return { requested: false, reason: "no-operator" };
  // A task for a paused Operator would only sit there: the compiled edition covers the day.
  if (!who.usable) return { requested: false, reason: "operator-paused" };
  const operator = who.id;
  const date = sastDate(env.now());
  const originId = paperTaskOriginId(companyId, date, edition);
  const meta = await readMeta(env, companyId);
  const mark = async (issueId: string) => ctx.state.set(META(companyId), { ...meta, taskDate: { ...meta.taskDate, [edition]: date }, taskIssueId: { ...meta.taskIssueId, [edition]: issueId } });
  const found = (await ctx.issues.list({ companyId, originKind: ORIGIN.paper as `plugin:${string}`, originId, limit: 5 }).catch(() => [])) as Array<{ id: string; status?: string }>;
  const open = found.find((i) => !["done", "cancelled"].includes(String(i.status)));
  if (open) {
    await mark(open.id);
    if (options.force) await ctx.issues.requestWakeup(open.id, companyId, { reason: `${options.by ?? "The owner"} asked for the ${edition} edition now.`, idempotencyKey: `paper:${open.id}:${env.now().toISOString()}`, ...(options.actorUserId ? { actorUserId: options.actorUserId } : {}) }).catch(() => undefined);
    return { requested: true, issueId: open.id, created: false };
  }
  // A closed task for today means the edition was already written: only a person asking again opens another.
  if (found.length > 0 && !options.force) {
    await mark(found[0]!.id);
    return { requested: true, issueId: found[0]!.id, created: false };
  }
  // An edition nobody wrote on an earlier day is not owed any more: its task goes, so they do not pile up.
  try {
    const old = (await ctx.issues.list({ companyId, originKind: ORIGIN.paper as `plugin:${string}`, limit: 50 })) as Array<{ id: string; status?: string; originId?: string | null }>;
    for (const task of old) {
      if (["done", "cancelled"].includes(String(task.status)) || task.originId === originId || !String(task.originId ?? "").endsWith(`:${edition}`)) continue;
      await ctx.issues.update(task.id, { status: "cancelled" }, companyId);
    }
  } catch (error) {
    ctx.logger.info("Paper: old writing tasks were not cancelled", { companyId, error: message(error) });
  }
  const company = await companyInfo(ctx, companyId);
  const made = await createWorkIssue(ctx, {
    companyId,
    title: `${EDITION_LABEL[edition].replace(" edition", "")} paper, ${shortDate(date)}`,
    description: taskDescription({ name: paperName(settings, company.name), edition, date }),
    assigneeAgentId: operator,
    priority: "high",
    originKind: ORIGIN.paper as `plugin:${string}`,
    originId,
    wake: true,
    wakeReason: `The ${edition} edition of the paper is due.`,
    // A person's click that opened the task is the cause of its first wake (PAR-17088); the scheduled edition has none.
    wakeActor: options.actorUserId ? { actorUserId: options.actorUserId } : undefined,
  });
  await mark(made.id);
  return { requested: true, issueId: made.id, created: true };
}

/** An edition from the numbers alone, published as `auto`. */
export async function publishCompiled(env: Env, companyId: string, edition: PaperEditionKey, why: string): Promise<PublishResult> {
  const settings = await readPaperSettings(env, companyId);
  const date = sastDate(env.now());
  const brief = await companyBrief(env, companyId, { windowHours: edition === "evening" ? 12 : 24 });
  const compiled = compileEdition({ brief, edition, date, spec: settings.editions[edition].sections, why });
  return publishEdition(env, companyId, { edition, date, ...compiled }, { source: "auto", agentId: null });
}

/** Rides on the 15-minute sweep: the evening edition's task at its time, and a compiled edition when none arrived two hours after its time. */
export async function paperTick(env: Env): Promise<{ requested: number; compiled: number; failed: number }> {
  const out = { requested: 0, compiled: 0, failed: 0 };
  const now = env.now();
  const today = sastDate(now);
  for (const row of await listRoles(env.ctx)) {
    try {
      const settings = await readPaperSettings(env, row.companyId);
      if (PAPER_EDITIONS.some((e) => settings.editions[e].enabled)) {
        let meta = await readMeta(env, row.companyId);
        // A company with no working Operator that never had an edition is parked: no task, no compiled paper, no noise.
        if (meta.count > 0 || (await writer(env, row.companyId)).usable) {
          if (!meta.firstSeenAt) {
            meta = { ...meta, firstSeenAt: now.toISOString() };
            await env.ctx.state.set(META(row.companyId), meta);
          }
          // The morning edition is written at the end of the daily operations review (its routine wakes the Operator), so only the evening one gets a task.
          if (taskDue(settings.editions.evening, now, { taskDate: meta.taskDate.evening, publishedDate: meta.published.evening })) {
            const result = await requestEdition(env, row.companyId, "evening");
            if (result.requested && result.created) out.requested += 1;
          }
          for (const edition of PAPER_EDITIONS) {
            if (!fallbackDue(settings.editions[edition], now, { publishedDate: meta.published[edition], firstSeenAt: meta.firstSeenAt })) continue;
            // The state can lag a publish by another worker: the edition itself is the second guard.
            if (await getEdition(env, row.companyId, today, edition)) continue;
            await publishCompiled(env, row.companyId, edition, "Compiled by the Cockpit from the numbers: the written edition did not arrive.");
            out.compiled += 1;
          }
        }
      }
      out.compiled += await tickPersonalPapers(env, row.companyId, now);
    } catch (error) {
      out.failed += 1;
      env.ctx.logger.warn("Paper: the tick failed for a company", { companyId: row.companyId, error: message(error) });
    }
  }
  return out;
}

/** True when a scoped employee's personal edition is due today (at or after its configured SAST time, not yet published today). */
function personalEditionDue(
  spec: PaperSettings["editions"][PaperEditionKey],
  now: Date,
  publishedDate: string | null,
): boolean {
  if (!runsToday(spec, now)) return false;
  const at = timeMinutes(spec.time);
  if (at === null || sastMinutes(now) < at) return false;
  return publishedDate !== sastDate(now);
}

/** Compiles due personal editions for scoped (`linked`) members who have `cockpit.paper:view` under enforced access. */
async function tickPersonalPapers(env: Env, companyId: string, now: Date): Promise<number> {
  const accessRow = parseAccessRow(await env.ctx.state.get(accessCompanyScope(companyId)).catch(() => null));
  if (!accessRow || accessRow === "invalid" || accessRow.mode !== "enforce" || accessRow.userIds.length === 0) return 0;
  const today = sastDate(now);
  let compiled = 0;
  for (const userId of accessRow.userIds) {
    try {
      const rawGrant = await env.ctx.state.get(accessGrantScope(companyId, userId)).catch(() => null);
      const grant = clean(rawGrant, userId);
      if (!grant) continue;
      const decision = decideAccess({ userId, bypass: false, grant }, "cockpit.paper", "view");
      if (!decision.allowed || decision.scope !== "linked") continue;
      const [settings, meta] = await Promise.all([
        readPaperSettings(env, companyId, userId),
        readMeta(env, companyId, userId),
      ]);
      for (const edition of PAPER_EDITIONS) {
        if (!personalEditionDue(settings.editions[edition], now, meta.published[edition])) continue;
        if (await getEdition(env, companyId, today, edition, userId)) continue;
        await publishPersonalCompiled(env, companyId, edition, userId, "Compiled from your tasks, projects, and companies.");
        compiled += 1;
      }
    } catch (error) {
      env.ctx.logger.warn("Paper: personal tick failed for a user", { companyId, userId, error: message(error) });
    }
  }
  return compiled;
}

/**
 * The Operator posted its markdown brief with `post-daily-brief` (a company whose instructions still say so):
 * the same text becomes today's morning edition, unless a written one is already there. Before noon SAST only,
 * and never for the Weekly retro. No second copy goes on the Daily brief issue.
 */
export async function editionFromBrief(env: Env, companyId: string, body: string, agentId: string | null): Promise<PublishResult | null> {
  const now = env.now();
  if (sastMinutes(now) >= 12 * 60) return null;
  if (!(await readPaperSettings(env, companyId)).editions.morning.enabled) return null;
  const date = sastDate(now);
  const existing = await getEdition(env, companyId, date, "morning");
  if (existing && existing.source === "agent") return null;
  const edition = briefToEdition(body);
  if (!edition) return null;
  return publishEdition(env, companyId, { edition: "morning", date, ...edition }, { source: "agent", agentId, copy: false });
}

// ---------------------------------------------------------------------------
// Agent tools
// ---------------------------------------------------------------------------

function params(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function plainBody(doc: PaperEditionDoc, max: number): string {
  const text = [doc.standfirst, ...doc.sections.map((s) => `${s.title}: ${s.body}`)].join("\n");
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** What the writer needs for one edition: the owner's sections, the rules, and the last editions so it says what changed. */
export async function paperAssignment(env: Env, companyId: string, edition: PaperEditionKey) {
  const [settings, company, meta] = await Promise.all([readPaperSettings(env, companyId), companyInfo(env.ctx, companyId), readMeta(env, companyId)]);
  const date = sastDate(env.now());
  const spec = settings.editions[edition];
  const { entries } = await latestEntries(env, companyId, 6);
  const previous: Array<Record<string, unknown>> = [];
  for (const entry of entries.filter((e) => !(e.date === date && e.edition === edition)).slice(0, 2)) {
    const doc = await getEdition(env, companyId, entry.date, entry.edition);
    if (doc) previous.push({ date: doc.date, edition: doc.edition, headline: doc.headline, source: doc.source, text: plainBody(doc, 3500) });
  }
  return {
    paper: paperName(settings, company.name),
    edition,
    editionLabel: EDITION_LABEL[edition],
    date,
    dateLabel: longDate(date),
    enabled: spec.enabled,
    alreadyPublished: Boolean(await getEdition(env, companyId, date, edition)),
    /** The owner's standing instructions for this edition. */
    note: spec.note || null,
    sections: spec.sections.filter((s) => s.enabled).map((s) => ({ id: s.id, title: s.title, source: s.source, instruction: s.instruction })),
    rules: WRITING_RULES,
    linkPrefix: company.prefix ? `/${company.prefix}` : "",
    previous,
    editionsSoFar: meta.count,
    publishWith: tool(PAPER_TOOL_NAMES.publish),
  };
}

type SectionChange = { edition: PaperEditionKey; settings: PaperSettings };

/** One change to an edition's section list (the `paper-settings` tool): add, update, remove, move, or the edition's note and switch. */
export function applySettingsChange(settings: PaperSettings, p: Record<string, unknown>): SectionChange {
  if (!isEdition(p.edition)) throw new CockpitError("edition must be \"morning\" or \"evening\".");
  const edition = p.edition;
  const current = settings.editions[edition];
  let sections = current.sections.map((s) => ({ ...s }));
  const action = String(p.action ?? "");
  const find = () => {
    const id = typeof p.id === "string" ? p.id : "";
    const at = sections.findIndex((s) => s.id === id);
    if (at < 0) throw new CockpitError(`No section "${id}" in the ${edition} edition. Sections: ${sections.map((s) => s.id).join(", ")}.`);
    return at;
  };
  const next = { ...current };
  if (action === "add") {
    const preset = typeof p.preset === "string" ? SECTION_PRESETS.find((s) => s.id === p.preset) : undefined;
    const title = typeof p.title === "string" && p.title.trim() ? p.title : preset?.title;
    if (!title) throw new CockpitError("add needs a title (or a preset).");
    const instruction = typeof p.instruction === "string" && p.instruction.trim() ? p.instruction : preset?.instruction ?? "";
    if (!instruction) throw new CockpitError("add needs an instruction: what the owner wants in this section, in their words.");
    if (sections.length >= PAPER_LIMITS.sections) throw new CockpitError(`An edition has at most ${PAPER_LIMITS.sections} sections. Remove one first.`);
    sections = normalizeSections([...sections, { id: typeof p.id === "string" ? p.id : preset?.id, title, instruction, source: p.source === "web" || p.source === "company" ? p.source : preset?.source ?? "company", enabled: true }]);
  } else if (action === "update") {
    const at = find();
    const s = sections[at]!;
    sections[at] = {
      ...s,
      ...(typeof p.title === "string" && p.title.trim() ? { title: p.title } : {}),
      ...(typeof p.instruction === "string" ? { instruction: p.instruction } : {}),
      ...(p.source === "web" || p.source === "company" ? { source: p.source } : {}),
      ...(typeof p.enabled === "boolean" ? { enabled: p.enabled } : {}),
    };
    sections = normalizeSections(sections);
  } else if (action === "remove") {
    const at = find();
    if (sections.length === 1) throw new CockpitError("An edition needs at least one section. Turn the edition off instead.");
    sections.splice(at, 1);
  } else if (action === "move") {
    const at = find();
    const to = typeof p.position === "number" ? Math.min(Math.max(Math.round(p.position), 1), sections.length) - 1 : null;
    if (to === null) throw new CockpitError("move needs position (1 is the top).");
    const [row] = sections.splice(at, 1);
    sections.splice(to, 0, row!);
  } else if (action === "set") {
    if (typeof p.note === "string") next.note = p.note.slice(0, PAPER_LIMITS.note);
    if (typeof p.enabled === "boolean") next.enabled = p.enabled;
    if (typeof p.time === "string") next.time = p.time;
    if (p.days === "every" || p.days === "weekdays") next.days = p.days;
  } else {
    throw new CockpitError("action must be get, add, update, remove, move or set.");
  }
  return { edition, settings: { ...settings, editions: { ...settings.editions, [edition]: { ...next, sections } } } };
}

export async function runPaperTool(env: Env, name: string, raw: unknown, run: ToolRunContext): Promise<ToolResult> {
  const companyId = run.companyId;
  const p = params(raw);
  try {
    if (name === PAPER_TOOL_NAMES.assignment) {
      if (p.edition != null && !isEdition(p.edition)) return toolFail("edition must be \"morning\" or \"evening\".");
      // Left out: the edition of this part of the day (before noon SAST the morning one).
      const assignment = await paperAssignment(env, companyId, isEdition(p.edition) ? p.edition : sastMinutes(env.now()) < 12 * 60 ? "morning" : "evening");
      const off = assignment.enabled ? "" : " The owner has switched this edition off: do not publish it unless a person asked for it.";
      return toolOk(`${assignment.editionLabel} of ${assignment.paper} for ${assignment.dateLabel}: ${assignment.sections.length} sections.${assignment.alreadyPublished ? " Already published today (publishing again replaces it)." : ""}${off}`, assignment);
    }
    if (name === PAPER_TOOL_NAMES.publish) {
      const settings = await readPaperSettings(env, companyId);
      const edition = isEdition(p.edition) ? p.edition : "morning";
      const checked = checkPublish(p, settings.editions[edition].sections, env.now());
      if (!checked.ok) return toolFail(checked.error);
      const result = await publishEdition(env, companyId, checked.input, { source: "agent", agentId: run.agentId ?? null });
      const missing = settings.editions[edition].sections.filter((s) => s.enabled && !result.doc.sections.some((d) => d.id === s.id)).map((s) => s.title);
      return toolOk(
        `Published the ${EDITION_LABEL[result.doc.edition].toLowerCase()} for ${result.doc.date} (No. ${result.doc.number}, ${result.doc.words} words)${result.replaced ? ", replacing the earlier one" : ""}. ${result.briefIssueId ? "A copy is on this week's Daily brief issue." : "The copy on the Daily brief issue failed: post it with post-daily-brief."}${result.closedTaskId ? " The writing task is closed." : ""}${missing.length ? ` Sections the owner asked for that are not in it: ${missing.join(", ")}.` : ""}`,
        { date: result.doc.date, edition: result.doc.edition, number: result.doc.number, words: result.doc.words, href: result.href, briefIssueId: result.briefIssueId, replaced: result.replaced, closedTaskId: result.closedTaskId, missingSections: missing },
      );
    }
    if (name === PAPER_TOOL_NAMES.settings) {
      const settings = await readPaperSettings(env, companyId);
      const view = (s: PaperSettings) => ({
        name: s.name || null,
        editions: Object.fromEntries(PAPER_EDITIONS.map((e) => [e, { enabled: s.editions[e].enabled, time: s.editions[e].time, days: s.editions[e].days, note: s.editions[e].note || null, sections: s.editions[e].sections }])),
        presets: SECTION_PRESETS.map((s) => ({ preset: s.id, title: s.title, source: s.source, instruction: s.instruction })),
      });
      if (!p.action || p.action === "get") return toolOk("The paper's editions and sections.", view(settings));
      const changed = applySettingsChange(settings, p);
      const saved = await savePaperSettings(env, companyId, changed.settings, `agent:${run.agentId ?? "unknown"}`);
      return toolOk(`Saved. The ${changed.edition} edition has ${saved.editions[changed.edition].sections.filter((s) => s.enabled).length} sections; the change shows from the next edition.`, view(saved));
    }
    return toolFail(`Unknown tool ${name}`);
  } catch (error) {
    return toolFail(message(error));
  }
}

// ---------------------------------------------------------------------------
// Page actions
// ---------------------------------------------------------------------------

export interface PaperView {
  name: string;
  settings: PaperSettings;
  presets: PaperSectionSpec[];
  /** The edition shown: the one asked for, else the newest. Null when there is none yet. */
  edition: PaperEditionDoc | null;
  /** The newest editions (for the earlier and later arrows and the first archive page). */
  recent: PaperIndexEntry[];
  /** Months that have editions, newest first. */
  months: string[];
  today: string;
  operator: { id: string; name: string } | null;
  /** Open writing tasks for today, by edition. */
  writing: Partial<Record<PaperEditionKey, string>>;
}

function requireCompany(context: PluginPerformActionContext): string {
  if (!context.companyId) throw new CockpitError("Company is required");
  return context.companyId;
}

function boardUser(context: PluginPerformActionContext): { companyId: string; userId: string } {
  const companyId = requireCompany(context);
  if (context.actor?.type !== "user") throw new CockpitError("Only a board user can change the paper");
  return { companyId, userId: String((context.actor as { userId?: unknown }).userId ?? "board") };
}

interface PersonalIssueRow {
  id: string;
  identifier: string | null;
  title: string;
  status: string;
  priority: string | null;
  projectId: string | null;
  assigneeUserId: string | null;
  updatedAt: string | null;
}

interface PersonalCompanyRow {
  id: string;
  name: string;
  domain: string | null;
  lifecycle: string | null;
  role: "owner" | "manager";
  projectIds: string[];
}

interface PersonalProjectRow {
  id: string;
  name: string;
  status: string;
  targetDate: string | null;
  updatedAt: string | null;
}

const PERSONAL_STATUS_RANK: Record<string, number> = {
  blocked: 0,
  in_review: 1,
  in_progress: 2,
  todo: 3,
  backlog: 4,
};

function toIso(value: unknown): string | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value === "string" && value.trim()) return value;
  return null;
}

function sortByUrgencyThenRecent(a: PersonalIssueRow, b: PersonalIssueRow): number {
  const ra = PERSONAL_STATUS_RANK[a.status] ?? 9;
  const rb = PERSONAL_STATUS_RANK[b.status] ?? 9;
  if (ra !== rb) return ra - rb;
  const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
  const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
  return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
}

/**
 * Loads ONLY the data a scoped (`linked`) employee is directly involved in:
 *  - CRM companies they own or manage (`crm_companies.managers`)
 *  - Paperclip projects linked to those CRM companies, projects with their assigned issues, or their personal projects
 *  - Open + recently completed (48h) issues assigned directly to them OR inside those exact involved projects
 * Never reads company-wide snapshots, other members' private projects, or uninvolved clients.
 */
async function loadPersonalScopeData(
  env: Env,
  companyId: string,
  userId: string,
  cutoffIso: string,
): Promise<{
  companies: PersonalCompanyRow[];
  projects: PersonalProjectRow[];
  assignedIssues: PersonalIssueRow[];
  projectIssues: PersonalIssueRow[];
}> {
  const hasDb = typeof env.ctx.db?.query === "function";

  // 1. CRM companies this user owns or manages.
  const companies: PersonalCompanyRow[] = [];
  if (hasDb) {
    try {
      const rows = await env.ctx.db.query<{
        id: string;
        name: string;
        domain: string | null;
        lifecycle: string | null;
        managers: { ownerUserId?: string | null; managerUserIds?: string[] } | null;
      }>(
        `SELECT id, name, domain, lifecycle, managers
         FROM ${NAMESPACE}.crm_companies
         WHERE company_id = $1
           AND deleted = false
           AND (
             managers->>'ownerUserId' = $2
             OR COALESCE(managers->'managerUserIds', '[]'::jsonb) ? $2
           )
         ORDER BY name ASC`,
        [companyId, userId],
      );
      for (const r of rows) {
        const links = await clientProjectLinks(env.ctx, companyId, { kind: "company", id: r.id }).catch(() => []);
        companies.push({
          id: r.id,
          name: r.name,
          domain: r.domain ?? null,
          lifecycle: r.lifecycle ?? null,
          role: r.managers?.ownerUserId === userId ? "owner" : "manager",
          projectIds: links.map((l) => l.projectId),
        });
      }
    } catch (error) {
      env.ctx.logger.info("Paper: could not read managed CRM companies for personal paper", { companyId, userId, error: message(error) });
    }
  }

  // 2. Issues assigned directly to this user (SQL avoids the 200-row company-wide truncation).
  let assignedIssues: PersonalIssueRow[] = [];
  let dbReadIssues = false;
  if (hasDb) {
    try {
      const rows = await env.ctx.db.query<{
        id: string;
        identifier: string | null;
        title: string | null;
        status: string | null;
        priority: string | null;
        project_id: string | null;
        assignee_user_id: string | null;
        updated_at: string | Date | null;
      }>(
        `SELECT id, identifier, title, status, priority, project_id, assignee_user_id, updated_at
         FROM public.issues
         WHERE company_id = $1
           AND assignee_user_id = $2
           AND (status NOT IN ('done', 'cancelled') OR (status = 'done' AND updated_at >= $3::timestamptz))
         ORDER BY updated_at DESC
         LIMIT 200`,
        [companyId, userId, cutoffIso],
      );
      assignedIssues = rows.map((r) => ({
        id: String(r.id),
        identifier: r.identifier ?? null,
        title: String(r.title ?? "Untitled"),
        status: String(r.status ?? "todo"),
        priority: r.priority ?? null,
        projectId: r.project_id ? String(r.project_id) : null,
        assigneeUserId: r.assignee_user_id ? String(r.assignee_user_id) : null,
        updatedAt: toIso(r.updated_at),
      }));
      dbReadIssues = assignedIssues.length > 0;
    } catch (error) {
      env.ctx.logger.info("Paper: SQL read of assigned issues failed, falling back to issues.list", { companyId, userId, error: message(error) });
    }
  }
  if (!dbReadIssues) {
    const allIssues = (await env.ctx.issues.list({ companyId, limit: 200 }).catch(() => [])) as Array<{
      id: string;
      identifier?: string | null;
      title?: string;
      status?: string;
      priority?: string;
      projectId?: string | null;
      assigneeUserId?: string | null;
      updatedAt?: string | Date;
    }>;
    const cutoffMs = Date.parse(cutoffIso);
    assignedIssues = allIssues
      .filter((i) => {
        if (i.assigneeUserId !== userId) return false;
        const st = String(i.status ?? "todo");
        if (st === "cancelled") return false;
        if (st === "done") {
          const iso = toIso(i.updatedAt);
          const ms = iso ? Date.parse(iso) : Number.NaN;
          return Number.isFinite(ms) && ms >= cutoffMs;
        }
        return true;
      })
      .map((i) => ({
        id: String(i.id),
        identifier: i.identifier ?? null,
        title: String(i.title ?? "Untitled"),
        status: String(i.status ?? "todo"),
        priority: i.priority ?? null,
        projectId: i.projectId ? String(i.projectId) : null,
        assigneeUserId: i.assigneeUserId ? String(i.assigneeUserId) : null,
        updatedAt: toIso(i.updatedAt),
      }));
  }

  // 3. Involved Paperclip projects: CRM-linked projects + projects of directly assigned issues + personal projects.
  const involvedProjectIds = new Set<string>();
  for (const c of companies) for (const pid of c.projectIds) involvedProjectIds.add(pid);
  for (const i of assignedIssues) if (i.projectId) involvedProjectIds.add(i.projectId);

  const projects: PersonalProjectRow[] = [];
  if (hasDb) {
    try {
      const personalRows = await env.ctx.db.query<{
        id: string;
        name: string;
        status: string;
        target_date: string | Date | null;
        updated_at: string | Date | null;
      }>(
        `SELECT id, name, status, target_date, updated_at
         FROM public.projects
         WHERE company_id = $1
           AND archived_at IS NULL
           AND (personal_owner_user_id = $2 OR privacy_owner_user_id = $2)`,
        [companyId, userId],
      );
      for (const r of personalRows) involvedProjectIds.add(String(r.id));

      if (involvedProjectIds.size > 0) {
        const rows = await env.ctx.db.query<{
          id: string;
          name: string;
          status: string;
          target_date: string | Date | null;
          updated_at: string | Date | null;
        }>(
          `SELECT id, name, status, target_date, updated_at
           FROM public.projects
           WHERE company_id = $1
             AND archived_at IS NULL
             AND id::text = ANY(${textArrayParam(2)})
           ORDER BY name ASC`,
          [companyId, JSON.stringify([...involvedProjectIds])],
        );
        for (const r of rows) {
          projects.push({
            id: String(r.id),
            name: String(r.name),
            status: String(r.status ?? "backlog"),
            targetDate: toIso(r.target_date),
            updatedAt: toIso(r.updated_at),
          });
        }
      }
    } catch (error) {
      env.ctx.logger.info("Paper: could not read involved projects for personal paper", { companyId, userId, error: message(error) });
    }
  }

  // 4. Open + recently done (48h) issues inside ONLY those exact involved projects.
  let projectIssues: PersonalIssueRow[] = [];
  if (hasDb && projects.length > 0) {
    try {
      const rows = await env.ctx.db.query<{
        id: string;
        identifier: string | null;
        title: string | null;
        status: string | null;
        priority: string | null;
        project_id: string | null;
        assignee_user_id: string | null;
        updated_at: string | Date | null;
      }>(
        `SELECT id, identifier, title, status, priority, project_id, assignee_user_id, updated_at
         FROM public.issues
         WHERE company_id = $1
           AND project_id::text = ANY(${textArrayParam(2)})
           AND (status NOT IN ('done', 'cancelled') OR (status = 'done' AND updated_at >= $3::timestamptz))
         ORDER BY updated_at DESC
         LIMIT 300`,
        [companyId, JSON.stringify(projects.map((p) => p.id)), cutoffIso],
      );
      projectIssues = rows.map((r) => ({
        id: String(r.id),
        identifier: r.identifier ?? null,
        title: String(r.title ?? "Untitled"),
        status: String(r.status ?? "todo"),
        priority: r.priority ?? null,
        projectId: r.project_id ? String(r.project_id) : null,
        assigneeUserId: r.assignee_user_id ? String(r.assignee_user_id) : null,
        updatedAt: toIso(r.updated_at),
      }));
    } catch (error) {
      env.ctx.logger.info("Paper: could not read project issues for personal paper", { companyId, userId, error: message(error) });
    }
  }

  return { companies, projects, assignedIssues, projectIssues };
}

/** Personal edition compiled solely from the signed-in employee's assigned tasks, involved projects, and managed companies (never reads company-wide snapshots). */
export async function publishPersonalCompiled(
  env: Env,
  companyId: string,
  edition: PaperEditionKey,
  userId: string,
  why: string,
): Promise<PublishResult> {
  const settings = await readPaperSettings(env, companyId, userId);
  const date = sastDate(env.now());
  const company = await companyInfo(env.ctx, companyId);
  const cutoffMs = env.now().getTime() - 48 * 3_600_000;
  const cutoffIso = new Date(cutoffMs).toISOString();

  const { companies, projects, assignedIssues, projectIssues } = await loadPersonalScopeData(env, companyId, userId, cutoffIso);
  const projectById = new Map(projects.map((p) => [p.id, p]));

  // Deduplicate all scoped issues (directly assigned + involved projects).
  const allScopedMap = new Map<string, PersonalIssueRow>();
  for (const i of assignedIssues) allScopedMap.set(i.id, i);
  for (const i of projectIssues) if (!allScopedMap.has(i.id)) allScopedMap.set(i.id, i);
  const allScoped = [...allScopedMap.values()];

  const isDoneRecent = (i: PersonalIssueRow) => {
    if (i.status !== "done" || !i.updatedAt) return false;
    const ms = Date.parse(i.updatedAt);
    return Number.isFinite(ms) && ms >= cutoffMs;
  };
  const isOpen = (i: PersonalIssueRow) => !["done", "cancelled"].includes(i.status);

  const myOpen = assignedIssues.filter(isOpen).sort(sortByUrgencyThenRecent);
  const allOpen = allScoped.filter(isOpen).sort(sortByUrgencyThenRecent);
  const allBlocked = allOpen.filter((i) => i.status === "blocked");
  const allActive = allOpen.filter((i) => i.status === "in_progress" || i.status === "in_review");
  const doneRecent = allScoped.filter(isDoneRecent).sort((a, b) => Date.parse(b.updatedAt ?? "") - Date.parse(a.updatedAt ?? ""));

  const fmtIssue = (i: PersonalIssueRow, includeProject = true) => {
    const label = i.identifier ? `${i.identifier}: ${i.title}` : i.title;
    const proj = includeProject && i.projectId ? projectById.get(i.projectId)?.name : null;
    const meta = [proj, i.status ? i.status.replace(/_/g, " ") : null].filter(Boolean).join(" · ");
    const href = linkFor(`/issues/${i.identifier || i.id}`, company.prefix);
    return `- [${label}](${href})${meta ? ` (${meta})` : ""}`;
  };

  // Group scoped issues by projectId for project & company summaries.
  const issuesByProject = new Map<string, { open: PersonalIssueRow[]; blocked: PersonalIssueRow[]; active: PersonalIssueRow[]; done: PersonalIssueRow[] }>();
  for (const i of allScoped) {
    if (!i.projectId) continue;
    let bucket = issuesByProject.get(i.projectId);
    if (!bucket) {
      bucket = { open: [], blocked: [], active: [], done: [] };
      issuesByProject.set(i.projectId, bucket);
    }
    if (isOpen(i)) {
      bucket.open.push(i);
      if (i.status === "blocked") bucket.blocked.push(i);
      if (i.status === "in_progress" || i.status === "in_review") bucket.active.push(i);
    } else if (isDoneRecent(i)) {
      bucket.done.push(i);
    }
  }

  // Build headline & standfirst.
  const headline =
    myOpen.length > 0 && allBlocked.length > 0
      ? `${myOpen.length} on your desk, ${allBlocked.length} blocked across your projects`
      : myOpen.length > 0
        ? `${myOpen.length} open task${myOpen.length === 1 ? "" : "s"} on your desk`
        : allBlocked.length > 0
          ? `${allBlocked.length} blocked task${allBlocked.length === 1 ? "" : "s"} across your projects`
          : allOpen.length > 0
            ? `${allOpen.length} open task${allOpen.length === 1 ? "" : "s"} across your projects`
            : "Your desk and projects are clear today";

  const summaryParts = [
    `${myOpen.length} on your desk`,
    ...(projects.length > 0 ? [`${allOpen.length} open across ${projects.length} project${projects.length === 1 ? "" : "s"} (${allBlocked.length} blocked, ${allActive.length} in progress)`] : [`${allActive.length} in progress · ${allBlocked.length} blocked`]),
    `${doneRecent.length} finished in the last 48 hours`,
  ];
  const standfirst = `${summaryParts.join(" · ")}. ${why}`.slice(0, PAPER_LIMITS.standfirst);

  const sections: PaperEditionDoc["sections"] = [
    {
      id: "my-open",
      title: "On your desk",
      source: "company" as const,
      body: myOpen.length ? myOpen.slice(0, 20).map((i) => fmtIssue(i, true)).join("\n") : "No open tasks assigned directly to you right now.",
    },
  ];

  // Your companies section (only CRM companies this user owns or manages).
  if (companies.length > 0) {
    const companySummaries = companies
      .map((c) => {
        let openCnt = 0;
        let blockedCnt = 0;
        let activeCnt = 0;
        let doneCnt = 0;
        const linkedNames: string[] = [];
        for (const pid of c.projectIds) {
          const p = projectById.get(pid);
          if (p) linkedNames.push(p.name);
          const b = issuesByProject.get(pid);
          if (b) {
            openCnt += b.open.length;
            blockedCnt += b.blocked.length;
            activeCnt += b.active.length;
            doneCnt += b.done.length;
          }
        }
        return { c, openCnt, blockedCnt, activeCnt, doneCnt, linkedCount: linkedNames.length };
      })
      .sort((a, b) => {
        if (b.openCnt !== a.openCnt) return b.openCnt - a.openCnt;
        if (b.doneCnt !== a.doneCnt) return b.doneCnt - a.doneCnt;
        const aCust = a.c.lifecycle === "customer" ? 0 : 1;
        const bCust = b.c.lifecycle === "customer" ? 0 : 1;
        if (aCust !== bCust) return aCust - bCust;
        return a.c.name.localeCompare(b.c.name);
      });

    const lines = companySummaries.slice(0, 25).map(({ c, openCnt, blockedCnt, activeCnt, doneCnt, linkedCount }) => {
      const tags = [c.lifecycle, c.role].filter(Boolean).join(" · ");
      const domain = c.domain ? ` (${c.domain})` : "";
      const work =
        linkedCount === 0
          ? "no linked project yet"
          : openCnt === 0 && doneCnt === 0
            ? `${linkedCount} project${linkedCount === 1 ? "" : "s"}, quiet`
            : `${linkedCount} project${linkedCount === 1 ? "" : "s"} · ${openCnt} open${blockedCnt ? ` (${blockedCnt} blocked${activeCnt ? `, ${activeCnt} active` : ""})` : activeCnt ? ` (${activeCnt} active)` : ""}${doneCnt ? `, ${doneCnt} done in 48h` : ""}`;
      return `- **${c.name}**${domain}${tags ? ` _[${tags}]_` : ""} — ${work}`;
    });
    if (companySummaries.length > 25) lines.push(`- …and ${companySummaries.length - 25} more companies.`);
    sections.push({
      id: "my-companies",
      title: "Your companies",
      source: "company" as const,
      body: lines.join("\n").slice(0, PAPER_LIMITS.sectionBody),
    });
  }

  // Your projects section (only projects this user is involved in).
  if (projects.length > 0) {
    const projectRows = projects
      .map((p) => {
        const b = issuesByProject.get(p.id) ?? { open: [], blocked: [], active: [], done: [] };
        return { p, open: b.open.sort(sortByUrgencyThenRecent), blocked: b.blocked, active: b.active, done: b.done };
      })
      .sort((a, b) => {
        if (b.blocked.length !== a.blocked.length) return b.blocked.length - a.blocked.length;
        if (b.open.length !== a.open.length) return b.open.length - a.open.length;
        if (b.done.length !== a.done.length) return b.done.length - a.done.length;
        return a.p.name.localeCompare(b.p.name);
      });

    const activeProjects = projectRows.filter((r) => r.open.length > 0 || r.done.length > 0);
    const quietProjects = projectRows.filter((r) => r.open.length === 0 && r.done.length === 0);

    const blocks: string[] = [];
    for (const r of activeProjects.slice(0, 12)) {
      const pHref = linkFor(`/projects/${r.p.id}`, company.prefix);
      const counts = [
        `${r.open.length} open`,
        ...(r.blocked.length ? [`${r.blocked.length} blocked`] : []),
        ...(r.active.length ? [`${r.active.length} active`] : []),
        ...(r.done.length ? [`${r.done.length} done (48h)`] : []),
      ].join(", ");
      const header = `### [${r.p.name}](${pHref}) — ${r.p.status.replace(/_/g, " ")} (${counts})`;
      const topItems = r.open.slice(0, 4).map((i) => fmtIssue(i, false));
      if (r.open.length > 4) topItems.push(`- …and ${r.open.length - 4} more open in this project`);
      blocks.push(topItems.length ? `${header}\n${topItems.join("\n")}` : header);
    }
    if (activeProjects.length > 12) {
      blocks.push(`_${activeProjects.length - 12} more active projects not listed._`);
    }
    if (quietProjects.length > 0) {
      const names = quietProjects.map((r) => r.p.name).join(", ");
      blocks.push(`**Quiet projects (0 open):** ${names}`);
    }
    sections.push({
      id: "my-projects",
      title: "Your projects",
      source: "company" as const,
      body: blocks.join("\n\n").slice(0, PAPER_LIMITS.sectionBody),
    });
  }

  if (doneRecent.length > 0) {
    const doneLines = doneRecent.slice(0, 15).map((i) => fmtIssue(i, true));
    if (doneRecent.length > 15) doneLines.push(`- …and ${doneRecent.length - 15} more completed in the last 48 hours.`);
    sections.push({
      id: "my-done",
      title: "Recently completed",
      source: "company" as const,
      body: doneLines.join("\n").slice(0, PAPER_LIMITS.sectionBody),
    });
  }

  const figures: PaperEditionDoc["figures"] = [
    { label: "On your desk", value: String(myOpen.length), tone: myOpen.length > 0 ? "warn" : "ok" },
    { label: "Blocked", value: String(allBlocked.length), tone: allBlocked.length > 0 ? "bad" : "ok" },
    { label: "In progress", value: String(allActive.length), tone: "neutral" },
    { label: "Done (48h)", value: String(doneRecent.length), tone: "ok" },
    ...(companies.length > 0 ? [{ label: "Your companies", value: String(companies.length), tone: "neutral" as const }] : []),
    ...(projects.length > 0 ? [{ label: "Your projects", value: String(projects.length), tone: "neutral" as const }] : []),
  ];

  // Keep user's configured section list intact; this personal edition uses only their scoped items.
  void settings;
  return publishEdition(
    env,
    companyId,
    { edition, date, headline, standfirst, figures, sections },
    { source: "auto", agentId: null, copy: false, ownerUserId: userId },
  );
}

export async function loadPaperView(env: Env, companyId: string, p: Record<string, unknown>, ownerUserId?: string | null): Promise<PaperView> {
  const [settings, company, latest, meta] = await Promise.all([
    readPaperSettings(env, companyId, ownerUserId),
    companyInfo(env.ctx, companyId),
    latestEntries(env, companyId, 40, ownerUserId),
    readMeta(env, companyId, ownerUserId),
  ]);
  const today = sastDate(env.now());
  const wanted = isDate(p.date) ? { date: p.date, edition: isEdition(p.edition) ? p.edition : null } : null;
  let edition: PaperEditionDoc | null = null;
  if (wanted) {
    for (const e of wanted.edition ? [wanted.edition] : (["evening", "morning"] as const)) {
      edition = await getEdition(env, companyId, wanted.date, e, ownerUserId);
      if (edition) break;
    }
  } else if (latest.entries[0]) {
    edition = await getEdition(env, companyId, latest.entries[0].date, latest.entries[0].edition, ownerUserId);
  }
  const operatorId = ownerUserId ? null : await operatorAgentId(env, companyId).catch(() => null);
  const operator = operatorId ? await env.ctx.agents.get(operatorId, companyId).catch(() => null) : null;
  const writing: PaperView["writing"] = {};
  if (!ownerUserId) {
    for (const e of PAPER_EDITIONS) {
      const taskId = meta.taskDate[e] === today && meta.published[e] !== today ? meta.taskIssueId[e] : null;
      if (taskId) writing[e] = taskId;
    }
  }
  return {
    name: ownerUserId ? (settings.name.trim() || "My Daily Paper") : paperName(settings, company.name),
    settings,
    presets: SECTION_PRESETS,
    edition,
    recent: latest.entries,
    months: latest.months,
    today,
    operator: operator ? { id: String(operator.id), name: String(operator.name) } : null,
    writing,
  };
}

export function registerPaper(env: Env, guard: AccessGuard): void {
  const scopeUser = (context: PluginPerformActionContext, scope: "all" | "linked"): string | null =>
    scope === "linked" ? String((context.actor as { userId?: unknown })?.userId ?? "board") : null;

  guard.action("paper.load", async (raw, context, check) =>
    loadPaperView(env, requireCompany(context), params(raw), scopeUser(context, check.decision.scope)),
  );
  guard.action("paper.month", async (raw, context, check) => {
    const month = String(params(raw).month ?? "");
    if (!/^\d{4}-\d{2}$/.test(month)) throw new CockpitError("month must be YYYY-MM");
    return { month, entries: await listMonth(env, requireCompany(context), month, scopeUser(context, check.decision.scope)) };
  });
  guard.action("paper.save", async (raw, context, check) => {
    const { companyId, userId } = boardUser(context);
    const ownerScope = check.decision.scope === "linked" ? userId : null;
    return { settings: await savePaperSettings(env, companyId, params(raw).settings, `user:${userId}`, ownerScope) };
  });
  guard.action("paper.reset", async (_raw, context, check) => {
    const { companyId, userId } = boardUser(context);
    const ownerScope = check.decision.scope === "linked" ? userId : null;
    const current = await readPaperSettings(env, companyId, ownerScope);
    return { settings: await savePaperSettings(env, companyId, { ...defaultSettings(), name: current.name }, `user:${userId}`, ownerScope) };
  });
  // Ask the Operator for an edition now (company paper), or compile a personal edition for a scoped employee.
  guard.action("paper.write-now", async (raw, context, check) => {
    const { companyId, userId } = boardUser(context);
    const edition = params(raw).edition;
    if (!isEdition(edition)) throw new CockpitError("edition must be morning or evening");
    if (check.decision.scope === "linked") {
      const result = await publishPersonalCompiled(env, companyId, edition, userId, "Compiled from your tasks, projects, and companies.");
      return { requested: true, created: true, date: result.doc.date, edition: result.doc.edition, number: result.doc.number, personal: true };
    }
    return requestEdition(env, companyId, edition, { force: true, by: "The owner", actorUserId: userId });
  });
  // An edition from the numbers right now (no writer): for a first look, or a day the Operator is down.
  guard.action("paper.compile-now", async (raw, context, check) => {
    const { companyId, userId } = boardUser(context);
    const edition = params(raw).edition;
    if (!isEdition(edition)) throw new CockpitError("edition must be morning or evening");
    if (check.decision.scope === "linked") {
      const result = await publishPersonalCompiled(env, companyId, edition, userId, "Compiled from your tasks, projects, and companies.");
      return { date: result.doc.date, edition: result.doc.edition, number: result.doc.number };
    }
    const result = await publishCompiled(env, companyId, edition, "Compiled by the Cockpit from the numbers.");
    return { date: result.doc.date, edition: result.doc.edition, number: result.doc.number };
  });
}
