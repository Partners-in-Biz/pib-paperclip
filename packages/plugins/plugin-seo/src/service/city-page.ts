/**
 * The city-page check (PAR-16197 T3): before a city page's preview is made, its copy is compared with the sibling city pages of the
 * same sprint and its local proof is counted. `createPreview` refuses on a failure; the read-only `city-page-check` tool runs the same
 * check so the agent can try its copy first. No live fetches: only stored previews and the copy sent.
 */
import * as db from "../db.js";
import { htmlToText } from "../engine/claims.js";
import { fence } from "../engine/rubric.js";
import { MIN_PROOF_KINDS, PROOF_KINDS, countLocalProof, parseLocalProof, type CountedProof, type LocalProof } from "../engine/local-proof.js";
import { REFUSE_SIMILARITY, WARN_SIMILARITY, closestSibling } from "../engine/similarity.js";
import { loadFacts } from "./facts.js";
import { reqStr, SeoError, str, oneOf, type Env, type Params } from "./common.js";
import { requireSprint } from "./context.js";

/** Sprints from this template version on get the check. */
export const CITY_CHECK_MIN_VERSION = 5;

export interface CityCheck {
  city: string;
  /** Highest Jaccard score against a sibling (0 with none). */
  similarity: number;
  closest: { pageUrl: string; score: number } | null;
  siblings: number;
  proofKinds: number;
  counted: CountedProof;
  /** What the agent declared (the brief prints it so a person can check it is real). */
  claimed: LocalProof;
  warnings: string[];
}

export interface CityCheckResult {
  applies: boolean;
  /** Why the check does not apply (applies false only). */
  note?: string;
  pass: boolean;
  refusals: string[];
  check: CityCheck | null;
}

export interface CityCheckInput {
  pageUrl: string;
  title?: string;
  h1?: string;
  bodyHtml?: string;
  city?: string;
  pageKind?: string;
  localProof?: unknown;
}

const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
const hasWords = (haystack: string | undefined, needle: string): boolean => !!haystack && ` ${norm(haystack)} `.includes(` ${norm(needle)} `);

/** v5 sprints only; for an area-pages task, or a page declared pageKind city. */
export function cityPageApplies(sprint: db.Sprint, task: db.SprintTask | null, pageKind: string | undefined): boolean {
  return sprint.templateVersion >= CITY_CHECK_MIN_VERSION && (task?.taskType === "area-pages" || pageKind === "city");
}

export async function evaluateCityPage(env: Env, companyId: string, sprint: db.Sprint, task: db.SprintTask | null, input: CityCheckInput): Promise<CityCheckResult> {
  if (!cityPageApplies(sprint, task, input.pageKind)) {
    return { applies: false, note: sprint.templateVersion < CITY_CHECK_MIN_VERSION ? "This sprint predates the city-page check." : "Not a city page: the check runs for area-pages tasks or pageKind city.", pass: true, refusals: [], check: null };
  }
  const refusals: string[] = [];
  const warnings: string[] = [];
  const city = (input.city ?? "").trim();
  if (!city) refusals.push("A city page needs `city` (the place it is about) so the copy can be compared with the sibling pages.");
  else if (!hasWords(input.title, city) && !hasWords(input.h1, city)) refusals.push(`The city "${city}" is not in the title or the H1. Put it in one of them.`);
  const text = input.bodyHtml ? htmlToText(input.bodyHtml) : "";
  if (!text.trim()) refusals.push("Send the page copy in `bodyHtml`: the check compares that fragment with the sibling pages.");

  const siblingRows = await db.listSiblingPreviews(env.ctx.db, companyId, sprint.id, input.pageUrl);
  const siblings = siblingRows.map((s) => ({ pageUrl: s.pageUrl, text: htmlToText(typeof s.changes.bodyHtml === "string" ? s.changes.bodyHtml : ""), city: cityOf(s.changes) }));
  const names = [city, ...siblings.map((s) => s.city)].filter((n): n is string => !!n);

  const closest = text.trim() ? closestSibling(text, siblings, names) : null;
  if (closest && closest.score >= REFUSE_SIMILARITY) {
    refusals.push(`This page is ${Math.round(closest.score * 100)}% the same as ${closest.pageUrl} once the place names are ignored (the limit is ${Math.round(REFUSE_SIMILARITY * 100)}%). Rewrite it around ${city || "this city"}: what is different there, in your own words.`);
  } else if (closest && closest.score >= WARN_SIMILARITY) {
    warnings.push(`Close to ${fence(closest.pageUrl)}: ${Math.round(closest.score * 100)}% the same once the place names are ignored (a warning from ${Math.round(WARN_SIMILARITY * 100)}%, refused from ${Math.round(REFUSE_SIMILARITY * 100)}%).`);
  }

  const sheet = await loadFacts(env, companyId, sprint.id);
  const claimed = parseLocalProof(input.localProof);
  const proof = countLocalProof(claimed, text, siblings.map((s) => s.text), sheet.facts);
  if (proof.kinds < MIN_PROOF_KINDS) {
    const why = proof.notCounted.slice(0, 6).map((n) => `- ${n.kind} "${n.text.slice(0, 80)}": ${n.why}`);
    refusals.push(
      [
        `Only ${proof.kinds} of ${PROOF_KINDS.length} local proof kinds count; ${MIN_PROOF_KINDS} are needed (${PROOF_KINDS.join(", ")}). Declare them in \`localProof\`: each string must be in this page's copy and on no sibling page; a stat needs a number and a sentence the claims rule allows.`,
        ...why,
      ].join("\n"),
    );
  }
  const check: CityCheck = { city, similarity: closest?.score ?? 0, closest, siblings: siblings.length, proofKinds: proof.kinds, counted: proof.counted, claimed, warnings };
  return { applies: true, pass: refusals.length === 0, refusals, check };
}

function cityOf(changes: Record<string, unknown>): string | undefined {
  const c = changes.cityCheck;
  const city = c && typeof c === "object" ? (c as { city?: unknown }).city : undefined;
  return typeof city === "string" && city.trim() ? city : undefined;
}

/** The refusal createPreview throws. */
export const cityRefusal = (refusals: string[]): SeoError => new SeoError(["This city page is refused:", ...refusals.map((r) => `- ${r}`)].join("\n"));

/** The read-only `city-page-check` tool. */
export async function cityPageCheckTool(env: Env, companyId: string, params: Params): Promise<Record<string, unknown>> {
  const sprintId = reqStr(params, "sprintId");
  const sprint = await requireSprint(env, companyId, sprintId);
  const taskId = str(params, "taskId", { max: 80 });
  const task = taskId ? await db.getTask(env.ctx.db, companyId, taskId) : null;
  if (taskId && (!task || task.sprintId !== sprintId)) throw new SeoError("No such task on this sprint.");
  const rawUrl = reqStr(params, "pageUrl", { max: 2000 });
  let pageUrl: string;
  try {
    pageUrl = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : new URL(rawUrl, sprint.siteUrl).toString()).toString();
  } catch {
    throw new SeoError("pageUrl must be a page of the client's site (a full URL or a path such as /about).");
  }
  return {
    ...(await evaluateCityPage(env, companyId, sprint, task, {
      pageUrl,
      title: str(params, "title", { max: 300 }),
      h1: str(params, "h1", { max: 300 }),
      bodyHtml: str(params, "bodyHtml", { max: 200_000 }),
      city: str(params, "city", { max: 120 }),
      pageKind: oneOf(params, "pageKind", ["city"] as const),
      localProof: params.localProof,
    })),
  };
}

/** The reviewer brief's city-page section: the similarity, any warning, and always the local proof the agent claimed. */
export function cityCheckLines(c: CityCheck): string[] {
  const claimed = [
    ...c.claimed.roads.map((x) => `road: ${fence(x)}`),
    ...c.claimed.landmarks.map((x) => `landmark: ${fence(x)}`),
    ...c.claimed.stats.map((x) => `stat: ${fence(x)}`),
    ...(c.claimed.address ? [`address: ${fence(c.claimed.address)}`] : []),
    ...(c.claimed.directions ? [`directions: ${fence(c.claimed.directions)}`] : []),
  ];
  return [
    `## City page check`,
    `City: ${fence(c.city)}`,
    c.closest ? `Closest sibling: ${fence(c.closest.pageUrl)} at ${Math.round(c.closest.score * 100)}% (place names ignored; ${c.siblings} sibling page${c.siblings === 1 ? "" : "s"} compared).` : "No sibling city pages to compare with yet.",
    ...c.warnings.map((w) => `Warning: ${w}`),
    `Local proof counted: ${c.proofKinds} of ${PROOF_KINDS.length} kinds.`,
    "Local proof claimed (check each is true of this place; the plugin only checked it is in the copy and on no sibling page):",
    ...(claimed.length ? claimed.map((x) => `- ${x}`) : ["- (none declared)"]),
  ];
}
