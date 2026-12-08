/**
 * Semantic SEO Topical Map (Koray Tuğberk Gübür framework + Google AI Mode Query Fan-Out).
 *
 * Structures a sprint around:
 * - Central Entity: the core subject the entire semantic content network revolves around
 * - Source Context: the business's identity, angle, and monetization model
 * - Central Search Intent: the primary utility the site satisfies
 * - Core Section: commercial / conversion pages that receive internal link equity
 * - Outer Section: supporting informational / FAQ / comparison pages that build topical
 *   authority and funnel internal links into Core pages
 * - Query Fan-Out: sub-questions AI assistants spawn for each Core page
 */
import { comparableUrl, extractLinks } from "../checks/parse.js";
import { mapLimit, originOf } from "../checks/site.js";
import * as db from "../db.js";
import { bool, reqStr, SeoError, str, type Actor, type Env, type Params } from "./common.js";
import { assertWritable, requireSprint } from "./context.js";

export interface CorePageNode {
  url: string;
  title: string;
  targetKeyword: string;
  attributes: string[];
  fanOutQuestions: string[];
}

export interface OuterPageNode {
  url: string;
  title: string;
  targetKeyword: string;
  parentCoreUrl: string;
  role: string | null;
}

export interface TopicalMap {
  centralEntity: string | null;
  sourceContext: string | null;
  centralSearchIntent: string | null;
  corePages: CorePageNode[];
  outerPages: OuterPageNode[];
  updatedAt: string | null;
}

function cleanStrList(raw: unknown, max = 20, itemMax = 200): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim().slice(0, itemMax)))].slice(0, max);
}

function normPageUrl(raw: unknown, siteUrl: string): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const trimmed = raw.trim();
  try {
    const abs = /^https?:\/\//i.test(trimmed) ? trimmed : new URL(trimmed.startsWith("/") ? trimmed : `/${trimmed}`, originOf(siteUrl)).toString();
    return comparableUrl(abs) ?? abs;
  } catch {
    return null;
  }
}

export function parseTopicalMap(raw: unknown, siteUrl: string): TopicalMap {
  const obj = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const coreRaw = Array.isArray(obj.corePages) ? obj.corePages : [];
  const corePages: CorePageNode[] = [];
  for (const item of coreRaw.slice(0, 50)) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const url = normPageUrl(r.url, siteUrl);
    const title = typeof r.title === "string" ? r.title.trim().slice(0, 200) : "";
    const targetKeyword = typeof r.targetKeyword === "string" ? r.targetKeyword.trim().slice(0, 160) : "";
    if (!url || !title) continue;
    corePages.push({
      url,
      title,
      targetKeyword,
      attributes: cleanStrList(r.attributes, 20, 120),
      fanOutQuestions: cleanStrList(r.fanOutQuestions, 15, 200),
    });
  }
  const outerRaw = Array.isArray(obj.outerPages) ? obj.outerPages : [];
  const outerPages: OuterPageNode[] = [];
  for (const item of outerRaw.slice(0, 150)) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const url = normPageUrl(r.url, siteUrl);
    const parentCoreUrl = normPageUrl(r.parentCoreUrl, siteUrl);
    const title = typeof r.title === "string" ? r.title.trim().slice(0, 200) : "";
    const targetKeyword = typeof r.targetKeyword === "string" ? r.targetKeyword.trim().slice(0, 160) : "";
    if (!url || !title || !parentCoreUrl) continue;
    outerPages.push({
      url,
      title,
      targetKeyword,
      parentCoreUrl,
      role: typeof r.role === "string" && r.role.trim() ? r.role.trim().slice(0, 80) : null,
    });
  }
  return {
    centralEntity: typeof obj.centralEntity === "string" && obj.centralEntity.trim() ? obj.centralEntity.trim().slice(0, 200) : null,
    sourceContext: typeof obj.sourceContext === "string" && obj.sourceContext.trim() ? obj.sourceContext.trim().slice(0, 400) : null,
    centralSearchIntent: typeof obj.centralSearchIntent === "string" && obj.centralSearchIntent.trim() ? obj.centralSearchIntent.trim().slice(0, 300) : null,
    corePages,
    outerPages,
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : null,
  };
}

export async function getTopicalMapTool(env: Env, companyId: string, params: Params) {
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  const map = parseTopicalMap(sprint.topicalMap, sprint.siteUrl);
  return {
    sprintId: sprint.id,
    siteUrl: sprint.siteUrl,
    topicalMap: map,
    counts: {
      corePages: map.corePages.length,
      outerPages: map.outerPages.length,
      fanOutQuestions: map.corePages.reduce((s, c) => s + c.fanOutQuestions.length, 0),
    },
  };
}

export async function setTopicalMapTool(env: Env, companyId: string, _actor: Actor, params: Params) {
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  assertWritable(sprint);
  const existing = parseTopicalMap(sprint.topicalMap, sprint.siteUrl);
  const nextRaw: Record<string, unknown> = {
    centralEntity: "centralEntity" in params ? str(params, "centralEntity", { max: 200 }) : existing.centralEntity,
    sourceContext: "sourceContext" in params ? str(params, "sourceContext", { max: 400 }) : existing.sourceContext,
    centralSearchIntent: "centralSearchIntent" in params ? str(params, "centralSearchIntent", { max: 300 }) : existing.centralSearchIntent,
    corePages: "corePages" in params ? params.corePages : existing.corePages,
    outerPages: "outerPages" in params ? params.outerPages : existing.outerPages,
    updatedAt: env.now().toISOString(),
  };
  const next = parseTopicalMap(nextRaw, sprint.siteUrl);
  if (!next.centralEntity && next.corePages.length === 0 && next.outerPages.length === 0) {
    throw new SeoError("Provide centralEntity, corePages, or outerPages to save the topical map.");
  }
  await db.updateSprint(env.ctx.db, companyId, sprint.id, { topical_map: next });
  return {
    sprintId: sprint.id,
    topicalMap: next,
    counts: {
      corePages: next.corePages.length,
      outerPages: next.outerPages.length,
      fanOutQuestions: next.corePages.reduce((s, c) => s + c.fanOutQuestions.length, 0),
    },
    next: "Topical map saved. Run audit-topical-map to verify Outer -> Core internal links, live coverage, and Query Fan-Out gaps.",
  };
}

/**
 * Audit the sprint's Semantic SEO Topical Map:
 * - Checks whether Core and Outer pages are live (matching `content` rows and/or live HTTP fetch)
 * - Verifies directional Outer -> Core internal links (fetches live Outer pages when `checkLinks: true`)
 * - Flags Core pages missing Outer supporting pages (< 2) or missing Query Fan-Out sub-questions
 */
export async function auditTopicalMapTool(env: Env, companyId: string, params: Params) {
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  const map = parseTopicalMap(sprint.topicalMap, sprint.siteUrl);
  if (!map.centralEntity && map.corePages.length === 0) {
    return {
      sprintId: sprint.id,
      configured: false,
      score: 0,
      issues: ["No topical map configured yet. Call set-topical-map with centralEntity, sourceContext, corePages, and outerPages."],
    };
  }
  const [content, keywords] = await Promise.all([
    db.listContent(env.ctx.db, companyId, sprint.id),
    db.listKeywords(env.ctx.db, companyId, sprint.id),
  ]);
  const liveContentUrls = new Set(
    content
      .filter((c) => c.status === "live" && c.targetUrl)
      .map((c) => comparableUrl(c.targetUrl!, sprint.siteUrl))
      .filter((u): u is string => Boolean(u)),
  );
  const trackedKeywords = new Set(keywords.map((k) => k.phrase.trim().toLowerCase()));

  const checkLinks = bool(params, "checkLinks") ?? true;
  const outerLinkAudit: Array<{ outerUrl: string; parentCoreUrl: string; status: number | null; linksToCore: boolean; anchorText: string | null }> = [];
  if (checkLinks && map.outerPages.length > 0) {
    const sample = map.outerPages.slice(0, 15);
    const deadlineAt = Date.now() + 7_500;
    const fetched = await mapLimit(sample, 4, deadlineAt, async (node) => {
      const res = await env.site(node.url, { headers: { Accept: "text/html,application/xhtml+xml" }, maxChars: 600_000 });
      if (res.status >= 400) return { node, status: res.status, linksToCore: false, anchorText: null };
      const links = extractLinks(res.text, res.url);
      const hit = links.find((l) => comparableUrl(l.url) === comparableUrl(node.parentCoreUrl));
      return { node, status: res.status, linksToCore: Boolean(hit), anchorText: hit?.anchorText || null };
    });
    fetched.results.forEach((r, idx) => {
      const node = sample[idx]!;
      if (!r) outerLinkAudit.push({ outerUrl: node.url, parentCoreUrl: node.parentCoreUrl, status: null, linksToCore: false, anchorText: null });
      else outerLinkAudit.push({ outerUrl: node.url, parentCoreUrl: node.parentCoreUrl, status: r.status, linksToCore: r.linksToCore, anchorText: r.anchorText });
    });
  }

  const issues: string[] = [];
  if (!map.centralEntity) issues.push("Missing centralEntity: define the primary entity this site owns.");
  if (!map.sourceContext) issues.push("Missing sourceContext: define the business model and editorial perspective.");

  const coreCoverage = map.corePages.map((core) => {
    const supporting = map.outerPages.filter((o) => comparableUrl(o.parentCoreUrl) === comparableUrl(core.url));
    const verifiedInbound = outerLinkAudit.filter((a) => comparableUrl(a.parentCoreUrl) === comparableUrl(core.url) && a.linksToCore).length;
    const tracked = Boolean(core.targetKeyword && trackedKeywords.has(core.targetKeyword.toLowerCase()));
    const hasFanOut = core.fanOutQuestions.length >= 3;
    if (supporting.length < 2) issues.push(`Core page "${core.title}" (${core.url}) has only ${supporting.length} planned Outer supporting page(s); target >= 2 to build topical authority.`);
    if (!hasFanOut) issues.push(`Core page "${core.title}" has ${core.fanOutQuestions.length} Query Fan-Out sub-questions mapped (target >= 3 for AI Overviews/AI Mode).`);
    return {
      url: core.url,
      title: core.title,
      targetKeyword: core.targetKeyword,
      keywordTracked: tracked,
      liveInContent: liveContentUrls.has(core.url),
      supportingOuterCount: supporting.length,
      verifiedOuterToCoreLinks: verifiedInbound,
      fanOutQuestionsCount: core.fanOutQuestions.length,
    };
  });

  const brokenOuterLinks = outerLinkAudit.filter((a) => a.status != null && a.status < 400 && !a.linksToCore);
  for (const miss of brokenOuterLinks.slice(0, 10)) {
    issues.push(`Outer page ${miss.outerUrl} is live (HTTP ${miss.status}) but does not link to its Core page ${miss.parentCoreUrl}.`);
  }

  let points = 0;
  let possible = 0;
  possible += 20;
  if (map.centralEntity && map.sourceContext) points += 20;
  else if (map.centralEntity || map.sourceContext) points += 10;
  if (map.corePages.length > 0) {
    possible += 30;
    const supported = coreCoverage.filter((c) => c.supportingOuterCount >= 2).length;
    points += Math.round((30 * supported) / map.corePages.length);
    possible += 25;
    const fanned = coreCoverage.filter((c) => c.fanOutQuestionsCount >= 3).length;
    points += Math.round((25 * fanned) / map.corePages.length);
  }
  const checkedLiveOuter = outerLinkAudit.filter((a) => a.status != null && a.status < 400);
  if (checkedLiveOuter.length > 0) {
    possible += 25;
    const linked = checkedLiveOuter.filter((a) => a.linksToCore).length;
    points += Math.round((25 * linked) / checkedLiveOuter.length);
  }
  const score = possible > 0 ? Math.round((100 * points) / possible) : 0;

  return {
    sprintId: sprint.id,
    configured: true,
    centralEntity: map.centralEntity,
    sourceContext: map.sourceContext,
    centralSearchIntent: map.centralSearchIntent,
    score,
    coreCoverage,
    outerLinkAudit,
    issues,
  };
}
