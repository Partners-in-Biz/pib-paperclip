/**
 * Briefs and learnings, kept strictly per client (PAR-22197 section 2). A brief belongs to one scope from the moment it is made; making it copies
 * in the active learnings of that exact scope. What the campaign needs (`inputs`) may be filled in over several calls while the brief is a draft.
 */
import {
  activeLearnings,
  deleteSource,
  getBrief,
  getLearning,
  insertBrief,
  insertLearning,
  insertSource,
  listBriefs,
  listSources,
  markLearningRemoved,
  saveBrief,
  type BriefContent,
  type BriefInputs,
  type BriefRow,
  type DraftAd,
  type NewSource,
  type SourceRow,
} from "./briefs-db.js";
import { httpsUrl, sourceFrom } from "./brief-sources.js";
import { assertClientAdsService } from "./client-service.js";
import { daysBetween, isDay, todayIn } from "./dates.js";
import { audit, getAccount } from "./db.js";
import { AdsError, actorText, minorField, objectParams, optionalChoice, optionalString, requiredString, stringList } from "./domain.js";
import { OWN_SCOPE, type ScopeKey } from "./platforms.js";
import { CREATIVE_CTAS, META_SPECIAL_CATEGORIES } from "./proposal-input.js";
import { scopeFromParams, type RecordActor } from "./records.js";
import type { AdsRuntime } from "./runtime.js";

type Params = Record<string, unknown>;

/** The website events a brief can aim at, with the campaign objective each one sets. */
export const BRIEF_EVENTS: Readonly<Record<string, "OUTCOME_LEADS" | "OUTCOME_SALES">> = Object.freeze({
  LEAD: "OUTCOME_LEADS",
  COMPLETE_REGISTRATION: "OUTCOME_LEADS",
  CONTACT: "OUTCOME_LEADS",
  SCHEDULE: "OUTCOME_LEADS",
  SUBMIT_APPLICATION: "OUTCOME_LEADS",
  PURCHASE: "OUTCOME_SALES",
});
const MAX_ADS = 6;
const MAX_SOURCES_PER_CALL = 30;
const MAX_PREFERENCES = 100;

/** The scope a write names. It is never guessed: a client's brief or preference must not land under our own ads because a field was left out. */
function namedScope(p: Params): ScopeKey {
  const scopeKey = scopeFromParams(p);
  if ((p.client ?? p.scopeKey ?? "") === "" || !scopeKey) throw new AdsError('client is required: "own" for PiB\'s own ads, or "company:<id>" / "contact:<id>".');
  return scopeKey;
}

async function briefOf(rt: AdsRuntime, id: string): Promise<BriefRow> {
  const brief = await getBrief(rt.ctx, rt.companyId, id);
  if (!brief) throw new AdsError("That brief was not found.");
  return brief;
}

function assertDraft(brief: BriefRow): void {
  if (brief.status !== "draft") throw new AdsError(`This brief is ${brief.status}, so it cannot be changed. Make a new brief.`);
}

// ── what a call may set ─────────────────────────────────────────────────────

const digits = (key: string) => (p: Params) => {
  const v = requiredString(p, key, 40);
  if (!/^\d{5,40}$/.test(v)) throw new AdsError(`${key} must be the id, digits only. Never guess it: ask, or read it from the client's record.`);
  return v;
};
const day = (key: string) => (p: Params) => {
  if (!isDay(p[key])) throw new AdsError(`${key} must be YYYY-MM-DD`);
  return p[key] as string;
};
const age = (key: string) => (p: Params) => {
  const n = p[key];
  if (typeof n !== "number" || !Number.isInteger(n) || n < 13 || n > 65) throw new AdsError(`${key} must be a whole number from 13 to 65`);
  return n;
};
/** A list where every item counts: a wrong one is refused, not dropped. */
function exactList(p: Params, key: string, max: number, itemMax: number): string[] {
  const raw = p[key];
  if (!Array.isArray(raw) || raw.length > max || raw.some((v) => typeof v !== "string" || !v.trim() || v.length > itemMax)) throw new AdsError(`${key} must be a list of at most ${max} texts, ${itemMax} characters each at most`);
  return stringList(raw, max, itemMax);
}

/** One reader per input. The daily budget and the objective are worked out, never given. */
const INPUTS: { [K in keyof Required<BriefInputs>]: (p: Params) => Required<BriefInputs>[K] } = {
  totalBudgetMinor: (p) => minorField(p, "totalBudgetMinor", { required: true })!,
  campaignCapMinor: (p) => minorField(p, "campaignCapMinor", { required: true })!,
  startDate: day("startDate"),
  endDate: day("endDate"),
  pageId: digits("pageId"),
  pixelId: digits("pixelId"),
  event: (p) => {
    const event = requiredString(p, "event", 40).toUpperCase();
    if (!Object.hasOwn(BRIEF_EVENTS, event)) throw new AdsError(`event must be one of ${Object.keys(BRIEF_EVENTS).join(", ")}`);
    return event;
  },
  landingUrl: (p) => httpsUrl(requiredString(p, "landingUrl"), "landingUrl").toString(),
  countries: (p) => {
    const countries = exactList(p, "countries", 50, 2).map((c) => c.toUpperCase());
    if (!countries.length || countries.some((c) => !/^[A-Z]{2}$/.test(c))) throw new AdsError("countries needs at least one 2-letter ISO code, e.g. ZA");
    return countries;
  },
  ageMin: age("ageMin"),
  ageMax: age("ageMax"),
  specialAdCategories: (p) => {
    const categories = exactList(p, "specialAdCategories", 10, 60).map((c) => c.toUpperCase());
    const wrong = categories.find((c) => !(META_SPECIAL_CATEGORIES as readonly string[]).includes(c));
    if (wrong) throw new AdsError(`specialAdCategories: ${wrong} is not one of ${META_SPECIAL_CATEGORIES.join(", ")}. Send an empty list when none apply.`);
    return categories;
  },
};

/** Every field `contentFrom` reads. */
export const BRIEF_FIELDS: readonly string[] = ["title", "goal", "accountId", "angles", "draftAds", ...Object.keys(INPUTS)];

/** The saved inputs with this call's changes: a key left out stays, `null` clears it. */
function mergeInputs(saved: BriefInputs, p: Params): BriefInputs {
  const next: Record<string, unknown> = { ...saved };
  for (const [key, read] of Object.entries(INPUTS)) {
    if (p[key] === undefined) continue;
    if (p[key] === null) delete next[key];
    else next[key] = read(p);
  }
  const i = next as BriefInputs;
  if (i.startDate && i.endDate && i.endDate < i.startDate) throw new AdsError("endDate is before startDate");
  if (i.ageMin !== undefined && i.ageMax !== undefined && i.ageMax < i.ageMin) throw new AdsError("ageMax is less than ageMin");
  if (i.totalBudgetMinor === 0) throw new AdsError("totalBudgetMinor must be more than 0");
  if (i.campaignCapMinor !== undefined) {
    if (i.campaignCapMinor === 0) throw new AdsError("campaignCapMinor must be more than 0");
    if (i.totalBudgetMinor === undefined) throw new AdsError("campaignCapMinor needs totalBudgetMinor: the cap is the total budget unless a lower one is given");
    if (i.campaignCapMinor > i.totalBudgetMinor) throw new AdsError("campaignCapMinor cannot be more than totalBudgetMinor");
  }
  if (dailyBudgetMinor(i) === 0) throw new AdsError("totalBudgetMinor is too small for that many days");
  return i;
}

/** The total budget over the days it runs (both ends counted), rounded down. */
export function dailyBudgetMinor(i: BriefInputs): number | null {
  if (i.totalBudgetMinor === undefined || !i.startDate || !i.endDate) return null;
  return Math.floor(i.totalBudgetMinor / (daysBetween(i.startDate, i.endDate) + 1));
}

function draftAdsFrom(raw: unknown): DraftAd[] {
  if (!Array.isArray(raw) || raw.length > MAX_ADS) throw new AdsError(`draftAds must be a list of at most ${MAX_ADS} ads`);
  return raw.map((item) => {
    const p = objectParams(item);
    const cta = optionalChoice(p, "cta", CREATIVE_CTAS);
    const studioAssetId = optionalString(p, "studioAssetId", 100);
    const imageHash = optionalString(p, "imageHash", 100);
    return { angle: requiredString(p, "angle", 200), headline: requiredString(p, "headline", 255), body: requiredString(p, "body", 2000), ...(cta ? { cta } : {}), ...(studioAssetId ? { studioAssetId } : {}), ...(imageHash ? { imageHash } : {}) };
  });
}

/** The brief's ad account must be one of its own scope's. The refusal is the same for another client's account and for none at all. */
async function accountFor(rt: AdsRuntime, scopeKey: ScopeKey, accountId: string): Promise<string> {
  const account = await getAccount(rt.ctx, rt.companyId, accountId);
  if (!account || account.scope_key !== scopeKey || account.status === "disabled") throw new AdsError("That ad account is not one of this brief's scope. Choose one from list-ad-accounts for the same client.");
  return account.id;
}

export async function contentFrom(rt: AdsRuntime, scopeKey: ScopeKey, saved: BriefContent, p: Params): Promise<BriefContent> {
  return {
    title: p.title === undefined ? saved.title : requiredString(p, "title", 200),
    goal: p.goal === undefined ? saved.goal : requiredString(p, "goal", 2000),
    account_id: p.accountId === undefined ? saved.account_id : p.accountId === null ? null : await accountFor(rt, scopeKey, requiredString(p, "accountId", 100)),
    inputs: mergeInputs(saved.inputs, p),
    angles: p.angles === undefined ? saved.angles : exactList(p, "angles", MAX_ADS, 200),
    draft_ads: p.draftAds === undefined ? saved.draft_ads : draftAdsFrom(p.draftAds),
  };
}

function sourcesFrom(rt: AdsRuntime, raw: unknown, byPerson: boolean): NewSource[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_SOURCES_PER_CALL) throw new AdsError(`Send sources as a list, at most ${MAX_SOURCES_PER_CALL} in one call`);
  const today = todayIn(rt.config.timezone, rt.now());
  return raw.map((s) => sourceFrom(s, { byPerson, today }));
}

async function addSources(rt: AdsRuntime, briefId: string, sources: NewSource[], actor: RecordActor): Promise<void> {
  for (const s of sources) {
    if (!(await insertSource(rt.ctx, rt.companyId, briefId, s, actorText(actor)))) throw new AdsError("The brief stopped being a draft while its sources were saved. Read it again.");
  }
}

// ── reads ───────────────────────────────────────────────────────────────────

/** What a proposal will still ask for. */
export function missingOf(brief: BriefRow, sources: SourceRow[]): string[] {
  const missing: string[] = (Object.keys(INPUTS) as Array<keyof BriefInputs>).filter((k) => k !== "campaignCapMinor" && brief.inputs[k] === undefined);
  if (!brief.account_id) missing.unshift("accountId");
  if (!sources.some((s) => s.state === "checked")) missing.push("a checked source");
  if (!brief.draft_ads.length) missing.push("draftAds");
  return missing;
}

export async function briefRecord(rt: AdsRuntime, briefId: string) {
  const brief = await briefOf(rt, briefId);
  const sources = await listSources(rt.ctx, rt.companyId, brief);
  // A learning a person removed is no longer shown, not even in the briefs that were made with it.
  const active = new Set((await activeLearnings(rt.ctx, rt.companyId, brief.scope_key)).map((l) => l.id));
  const account = brief.account_id ? await getAccount(rt.ctx, rt.companyId, brief.account_id) : null;
  return {
    briefId: brief.id,
    scopeKey: brief.scope_key,
    title: brief.title,
    status: brief.status,
    goal: brief.goal,
    accountId: brief.account_id,
    currency: account?.currency ?? null,
    inputs: brief.inputs,
    dailyBudgetMinor: dailyBudgetMinor(brief.inputs),
    campaignCapMinor: brief.inputs.campaignCapMinor ?? brief.inputs.totalBudgetMinor ?? null,
    objective: brief.inputs.event ? BRIEF_EVENTS[brief.inputs.event] ?? null : null,
    angles: brief.angles,
    draftAds: brief.draft_ads,
    learnings: brief.learnings.filter((l) => active.has(l.id)),
    sources,
    missing: missingOf(brief, sources),
    proposalId: brief.proposal_id,
    campaignExternalId: brief.campaign_external_id,
    createdBy: brief.created_by,
    createdAt: brief.created_at,
    updatedAt: brief.updated_at,
  };
}

/** The briefs of one scope: our own unless a client is named. */
export async function briefsRecord(rt: AdsRuntime, p: Params) {
  const scopeKey = scopeFromParams(p) ?? OWN_SCOPE;
  const status = optionalChoice(p, "status", ["draft", "proposed", "built", "archived"] as const);
  const briefs = await listBriefs(rt.ctx, rt.companyId, scopeKey, { ...(status ? { status } : {}), limit: 50 });
  return { scopeKey, briefs: briefs.map((b) => ({ briefId: b.id, title: b.title, status: b.status, goal: b.goal, proposalId: b.proposal_id, campaignExternalId: b.campaign_external_id, createdAt: b.created_at, updatedAt: b.updated_at })) };
}

// ── writes ──────────────────────────────────────────────────────────────────

export async function createBrief(rt: AdsRuntime, actor: RecordActor, p: Params) {
  const scopeKey = namedScope(p);
  await assertClientAdsService(rt, scopeKey);
  const empty: BriefContent = { title: "", goal: "", account_id: null, inputs: {}, angles: [], draft_ads: [] };
  const content = await contentFrom(rt, scopeKey, empty, { ...p, title: p.title ?? null, goal: p.goal ?? null });
  const sources = sourcesFrom(rt, p.sources, false);
  const learnings = (await activeLearnings(rt.ctx, rt.companyId, scopeKey)).map(({ id, kind, text }) => ({ id, kind, text }));
  const id = await insertBrief(rt.ctx, rt.companyId, scopeKey, { ...content, learnings, createdBy: actorText(actor) });
  await addSources(rt, id, sources, actor);
  await audit(rt.ctx, rt.companyId, { actor: actorText(actor), action: "brief.created", scopeKey, subject: id, detail: { sources: sources.length, learnings: learnings.length } });
  return briefRecord(rt, id);
}

export async function updateBrief(rt: AdsRuntime, actor: RecordActor, p: Params) {
  const brief = await briefOf(rt, requiredString(p, "briefId", 100));
  if ((p.client !== undefined || p.scopeKey !== undefined) && [p.client, p.scopeKey].some((v) => v !== undefined && scopeFromParams({ client: v }) !== brief.scope_key)) {
    throw new AdsError("A brief stays with the client it was made for. Make a new brief for another client.");
  }
  assertDraft(brief);
  const status = optionalChoice(p, "status", ["draft", "archived"] as const) ?? "draft";
  const content = await contentFrom(rt, brief.scope_key, brief, p);
  const added = sourcesFrom(rt, p.addSources, false);
  const removed = p.removeSourceIds === undefined ? [] : exactList(p, "removeSourceIds", MAX_SOURCES_PER_CALL, 100);
  if (status === "archived" && (added.length || removed.length)) throw new AdsError("Archive a brief on its own, without changing its sources.");
  if (removed.length) {
    const current = await listSources(rt.ctx, rt.companyId, brief);
    for (const id of removed) {
      const source = current.find((s) => s.id === id);
      if (!source) throw new AdsError(`This brief has no source ${id}.`);
      if (source.addedBy.startsWith("user:") && !actor.userId) throw new AdsError("A person added that source, so an agent cannot take it out.");
    }
  }
  if (!(await saveBrief(rt.ctx, rt.companyId, brief, { ...content, status }))) throw new AdsError("The brief changed while you were working on it. Read it again, then send your change.");
  for (const id of removed) await deleteSource(rt.ctx, rt.companyId, brief.id, id);
  await addSources(rt, brief.id, added, actor);
  await audit(rt.ctx, rt.companyId, { actor: actorText(actor), action: status === "archived" ? "brief.archived" : "brief.updated", scopeKey: brief.scope_key, subject: brief.id, detail: { sourcesAdded: added.length, sourcesRemoved: removed.length } });
  return briefRecord(rt, brief.id);
}

/** A signed-in person adds a source on the Ads page, the only way in for an Ad Library, Hellopeter or Google Maps link. */
export async function addBriefSource(rt: AdsRuntime, person: { userId: string }, p: Params) {
  const brief = await briefOf(rt, requiredString(p, "briefId", 100));
  assertDraft(brief);
  const [source] = sourcesFrom(rt, [p.source], true);
  await addSources(rt, brief.id, [source!], person);
  await audit(rt.ctx, rt.companyId, { actor: actorText(person), action: "brief.source_added", scopeKey: brief.scope_key, subject: brief.id, detail: { type: source!.type, state: source!.state } });
  return briefRecord(rt, brief.id);
}

export async function savePreference(rt: AdsRuntime, actor: RecordActor, p: Params) {
  const scopeKey = namedScope(p);
  await assertClientAdsService(rt, scopeKey);
  const text = requiredString(p, "text", 500);
  const evidence = optionalString(p, "evidence", 500);
  const same = (l: { kind: string; text: string }) => l.kind === "preference" && l.text.toLowerCase() === text.toLowerCase();
  const active = await activeLearnings(rt.ctx, rt.companyId, scopeKey);
  if (!active.some(same) && active.filter((l) => l.kind === "preference").length >= MAX_PREFERENCES) throw new AdsError(`This scope already has ${MAX_PREFERENCES} preferences. A person removes old ones on the Ads page first.`);
  const id = await insertLearning(rt.ctx, rt.companyId, scopeKey, { kind: "preference", text, evidence: evidence ? { note: evidence } : {}, createdBy: actorText(actor) });
  if (!id) return { learningId: (await activeLearnings(rt.ctx, rt.companyId, scopeKey)).find(same)?.id ?? null, scopeKey, created: false };
  await audit(rt.ctx, rt.companyId, { actor: actorText(actor), action: "learning.saved", scopeKey, subject: id, detail: { kind: "preference" } });
  return { learningId: id, scopeKey, created: true };
}

/** A person takes a learning out: no later brief gets it, and earlier briefs stop showing it. */
export async function removeLearning(rt: AdsRuntime, person: { userId: string }, learningId: string) {
  const learning = await getLearning(rt.ctx, rt.companyId, learningId);
  if (!learning) throw new AdsError("That learning was not found.");
  if (await markLearningRemoved(rt.ctx, rt.companyId, learning.id, actorText(person))) {
    await audit(rt.ctx, rt.companyId, { actor: actorText(person), action: "learning.removed", scopeKey: learning.scope_key, subject: learning.id, detail: { kind: learning.kind } });
  }
  return { learningId: learning.id, status: "removed" as const };
}
