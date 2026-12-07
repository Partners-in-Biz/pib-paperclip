/**
 * Site-check tools. Each runs a bounded check through the SSRF-guarded
 * fetcher; with a sprintId the findings are stored (and findings the check no
 * longer reports for that URL are resolved).
 */
import { randomUUID } from "node:crypto";
import type { CoveredResource } from "../checks/geo.js";
import type { CheckFinding } from "../checks/parse.js";
import {
  runCanonicalCheck,
  runCrawlerSim,
  runInternalLinkAudit,
  runMetaCheck,
  runRobotsCheck,
  runSchemaCheck,
  runSitemapCheck,
  runSoft404Check,
  runBylineCheck,
  runThinContentCheck,
} from "../checks/site.js";
import * as db from "../db.js";
import { CITATION_CATEGORY, CITATION_SOURCE, citationFinding, citationsApply } from "../engine/citations.js";
import { CRAWL_GATE_CATEGORY, CRAWL_GATE_SOURCE, crawlGate, crawlReasonPart, gateApplies, type CrawlGateResult } from "../engine/crawl-gate.js";
import { cwvFindings, runPagespeed, RUN_PAGESPEED_PSI_TIMEOUT_MS, type PageHealthRecord, type Strategy } from "../integrations/pagespeed.js";
import { companyInfo, errorMessage, num, oneOf, SeoError, str, urlParam, type Env, type Params } from "./common.js";
import { sameSiteHost, stripCacheBusters } from "./url-guards.js";
import { requireSprint } from "./context.js";
import { applyKeySlice, planKeyCrawl } from "./key-page-links.js";

async function targetFor(env: Env, companyId: string, params: Params): Promise<{ sprint: db.Sprint | null; url: string }> {
  const sprintId = str(params, "sprintId");
  const sprint = sprintId ? await requireSprint(env, companyId, sprintId) : null;
  const raw = str(params, "url", { max: 2000 });
  if (!raw && !sprint) throw new SeoError("Pass url, or sprintId to check the sprint's site");
  return { sprint, url: raw ? urlParam(raw, sprint?.siteUrl) : urlParam(sprint!.siteUrl) };
}

/** Store findings and resolve stale ones for every (category, url) the check covered. */
export async function recordCheckFindings(
  env: Env,
  sprint: db.Sprint | null,
  source: string,
  findings: CheckFinding[],
  covered: CoveredResource[],
): Promise<{ recorded: number; resolved: number }> {
  if (!sprint) return { recorded: 0, resolved: 0 };
  let recorded = 0;
  let resolved = 0;
  const kept = findings.filter((f) => f.severity !== "info");
  for (const f of kept) {
    await db.upsertFinding(env.ctx.db, {
      id: randomUUID(),
      companyId: sprint.companyId,
      sprintId: sprint.id,
      finding: f.finding,
      severity: f.severity,
      category: f.category,
      url: f.url,
      source,
    });
    recorded += 1;
  }
  const pairs = new Map<string, CoveredResource>();
  for (const c of covered) {
    const key = `${c.category}|${c.url ?? ""}`;
    const earlier = pairs.get(key);
    // The same resource listed twice: what either run could not judge stays open.
    const keepOpen = earlier?.keepOpen && c.keepOpen ? (finding: string) => earlier.keepOpen!(finding) || c.keepOpen!(finding) : (earlier?.keepOpen ?? c.keepOpen);
    pairs.set(key, { category: c.category, url: c.url, ...(keepOpen ? { keepOpen } : {}) });
  }
  for (const f of kept) {
    const key = `${f.category}|${f.url ?? ""}`;
    if (!pairs.has(key)) pairs.set(key, { category: f.category, url: f.url });
  }
  for (const pair of pairs.values()) {
    const current = kept.filter((f) => f.category === pair.category && (f.url ?? "") === (pair.url ?? "")).map((f) => f.finding);
    if (pair.keepOpen) {
      const open = await db.openFindingTexts(env.ctx.db, { sprintId: sprint.id, category: pair.category, url: pair.url, source });
      current.push(...open.filter(pair.keepOpen));
    }
    resolved += await db.resolveStaleFindings(env.ctx.db, { sprintId: sprint.id, category: pair.category, url: pair.url, source, current });
  }
  return { recorded, resolved };
}

/**
 * PAR-16197 T2a: the daily live crawl probe of a v5 sprint's own site (robots.txt and the home page). It writes the
 * `crawl-gate` findings and resolves those the site no longer fails, in one call; nothing else writes or resolves that source.
 * A part we could not fetch (our timeout, DNS, status 0) leaves its stored reasons as they were. Returns the open reasons.
 */
export async function runCrawlGateProbe(env: Env, sprint: db.Sprint): Promise<CrawlGateResult & { probed: boolean }> {
  if (!gateApplies(sprint)) return { failing: false, reasons: [], unjudged: [], probed: false };
  const siteUrl = urlParam(sprint.siteUrl);
  const [robots, home] = await Promise.all([
    runRobotsCheck(env.site, siteUrl).catch(() => null),
    runMetaCheck(env.site, siteUrl).catch(() => null),
  ]);
  const result = crawlGate({
    siteUrl,
    robots: robots ? { status: robots.status, robots: robots.robots } : null,
    home: home ? { status: home.status, finalUrl: home.finalUrl, robotsMeta: [home.meta.robots, home.meta.googlebot].filter(Boolean).join(", ") || null, xRobotsTag: home.xRobotsTag } : null,
  });
  const unjudged = new Set(result.unjudged);
  await recordCheckFindings(
    env,
    sprint,
    CRAWL_GATE_SOURCE,
    result.reasons.map((reason) => ({ category: CRAWL_GATE_CATEGORY, severity: "critical" as const, url: siteUrl, finding: reason })),
    [{ category: CRAWL_GATE_CATEGORY, url: siteUrl, ...(unjudged.size > 0 ? { keepOpen: (finding: string) => unjudged.has(crawlReasonPart(finding)) } : {}) }],
  );
  return { ...result, probed: true };
}

/**
 * PAR-16197 T5b: the `citations` finding. From week 9, a v5 sprint with fewer than CITATION_TARGET live citation or directory
 * backlinks gets one finding on the site; it resolves once the count reaches the target. A v4 sprint gets nothing.
 */
export async function runCitationsCheck(env: Env, sprint: db.Sprint, week: number): Promise<{ applies: boolean; live: number; finding: string | null }> {
  if (!citationsApply(sprint, week)) return { applies: false, live: 0, finding: null };
  const live = await db.countLiveCitations(env.ctx.db, sprint.companyId, sprint.id);
  const finding = citationFinding(live);
  const url = urlParam(sprint.siteUrl);
  await recordCheckFindings(env, sprint, CITATION_SOURCE, finding ? [{ category: CITATION_CATEGORY, severity: "medium", url, finding }] : [], [{ category: CITATION_CATEGORY, url }]);
  return { applies: true, live, finding };
}

export async function checkRobotsTool(env: Env, companyId: string, params: Params) {
  const { sprint, url } = await targetFor(env, companyId, params);
  const result = await runRobotsCheck(env.site, url);
  const stored = await recordCheckFindings(env, sprint, "check-robots", result.findings, [{ category: "robots", url: result.url }]);
  return { ...result, stored };
}

export async function checkSitemapTool(env: Env, companyId: string, params: Params) {
  const { sprint, url } = await targetFor(env, companyId, params);
  const sitemapUrl = str(params, "sitemapUrl", { max: 2000 });
  const result = await runSitemapCheck(env.site, {
    siteUrl: sprint?.siteUrl ?? url,
    sitemapUrl: sitemapUrl ? urlParam(sitemapUrl, sprint?.siteUrl ?? url) : !sprint && /sitemap/i.test(url) ? url : null,
    sample: num(params, "sample", { integer: true, min: 0, max: 10 }) ?? 5,
  });
  const covered = [{ category: "sitemap", url: result.sitemapUrl }, ...result.spotChecked.map((s) => ({ category: "sitemap", url: s.url }))];
  const stored = await recordCheckFindings(env, sprint, "check-sitemap", result.findings, covered);
  const { urls: _urls, ...rest } = result;
  return { ...rest, stored };
}

export async function checkMetaTool(env: Env, companyId: string, params: Params) {
  const { sprint, url } = await targetFor(env, companyId, params);
  const result = await runMetaCheck(env.site, url);
  const stored = await recordCheckFindings(env, sprint, "check-meta", result.findings, [{ category: "meta", url: result.finalUrl }]);
  return {
    url: result.url,
    finalUrl: result.finalUrl,
    status: result.status,
    title: result.meta.title,
    titleLength: result.meta.title?.length ?? 0,
    description: result.meta.description,
    descriptionLength: result.meta.description?.length ?? 0,
    h1: result.meta.h1,
    canonical: result.meta.canonicals[0] ?? null,
    robots: result.meta.robots,
    ogTitle: result.meta.ogTitle,
    ogDescription: result.meta.ogDescription,
    ogImage: result.meta.ogImage,
    twitterCard: result.meta.twitterCard,
    lang: result.meta.lang,
    issues: result.findings.map((f) => `${f.severity}: ${f.finding}`),
    stored,
  };
}

export async function checkCanonicalTool(env: Env, companyId: string, params: Params) {
  const { sprint, url } = await targetFor(env, companyId, params);
  const result = await runCanonicalCheck(env.site, url);
  const stored = await recordCheckFindings(env, sprint, "check-canonical", result.findings, [{ category: "canonical", url: result.url }]);
  return { ...result, stored };
}

export async function validateSchemaTool(env: Env, companyId: string, params: Params) {
  const { sprint, url } = await targetFor(env, companyId, params);
  const result = await runSchemaCheck(env.site, url);
  const stored = await recordCheckFindings(env, sprint, "validate-schema", result.findings, [{ category: "schema", url: result.url }]);
  return { ...result, stored };
}

export async function crawlerSimTool(env: Env, companyId: string, params: Params) {
  const { sprint, url } = await targetFor(env, companyId, params);
  const result = await runCrawlerSim(env.site, url);
  const stored = await recordCheckFindings(env, sprint, "crawler-sim", result.findings, [
    { category: "crawl", url: result.finalUrl },
    { category: "images", url: result.finalUrl },
  ]);
  return { ...result, stored };
}

export async function internalLinkAuditTool(env: Env, companyId: string, params: Params) {
  const { sprint, url } = await targetFor(env, companyId, params);
  const sitemapUrl = str(params, "sitemapUrl", { max: 2000 });
  const startAt = num(params, "startAt", { integer: true, min: 0 }) ?? 0;
  // PAR-16197 T2b: a v5 sprint's crawl pins its list and key pages on the first slice (startAt 0); later slices pass crawlId.
  const keyPlan = await planKeyCrawl(env, sprint, { startAt, crawlId: str(params, "crawlId", { max: 100 }) ?? null });
  const full = await runInternalLinkAudit(env.site, {
    siteUrl: sprint?.siteUrl ?? url,
    sitemapUrl: sitemapUrl ? urlParam(sitemapUrl, sprint?.siteUrl ?? url) : null,
    maxPages: num(params, "maxPages", { integer: true, min: 1, max: 40 }) ?? 25,
    startAt,
    ...(keyPlan?.pinned ? { pinned: keyPlan.pinned } : keyPlan?.keyPages ? { keyPages: keyPlan.keyPages } : {}),
  });
  const keyLinks = keyPlan && sprint ? await applyKeySlice(env, sprint, keyPlan, full, startAt, recordCheckFindings) : null;
  const { crawlList: _list, crawlListPartial: _listPartial, keyEdges: _edges, ...result } = full;
  // Orphans are only meaningful for a complete crawl; a partial run returns none and stores nothing.
  const stored = result.partial
    ? { recorded: 0, resolved: 0 }
    : await recordCheckFindings(
      env,
      sprint,
      "internal-link-audit",
      result.findings.filter((f) => f.category === "links"),
      result.crawledPages.map((page) => ({ category: "links", url: page })),
    );
  return { ...result, stored, ...(keyLinks ? { crawlId: keyLinks.crawlId, keyPageLinks: keyLinks } : {}) };
}

export async function checkSoft404Tool(env: Env, companyId: string, params: Params) {
  const { sprint, url } = await targetFor(env, companyId, params);
  const result = await runSoft404Check(env.site, url);
  const stored = await recordCheckFindings(env, sprint, "check-soft404", result.findings, [{ category: "soft-404", url: result.url }]);
  return { ...result, stored };
}

export async function checkThinContentTool(env: Env, companyId: string, params: Params) {
  const { sprint, url } = await targetFor(env, companyId, params);
  const minChars = num(params, "minChars", { integer: true, min: 50, max: 1000 }) ?? 200;
  const result = await runThinContentCheck(env.site, url, minChars);
  const stored = await recordCheckFindings(env, sprint, "check-thin-content", result.findings, [{ category: "thin-content", url: result.finalUrl }]);
  return { ...result, stored };
}

export async function checkBylineTool(env: Env, companyId: string, params: Params) {
  const { sprint, url } = await targetFor(env, companyId, params);
  const result = await runBylineCheck(env.site, url);
  const stored = await recordCheckFindings(env, sprint, "check-byline", result.findings, [{ category: "byline", url: result.finalUrl }]);
  return { ...result, stored };
}

// ---------------------------------------------------------------------------
// PageSpeed
// ---------------------------------------------------------------------------

export async function savePageHealth(env: Env, sprint: db.Sprint, record: PageHealthRecord, pulledOn: string): Promise<{ recorded: number; resolved: number }> {
  await db.upsertPageHealth(env.ctx.db, {
    id: randomUUID(),
    companyId: sprint.companyId,
    sprintId: sprint.id,
    url: record.url,
    strategy: record.strategy,
    performance: record.performance,
    seo: record.seo,
    accessibility: record.accessibility,
    bestPractices: record.bestPractices,
    lcpMs: record.lcpMs,
    cls: record.cls,
    inpMs: record.inpMs,
    labLcpMs: record.labLcpMs,
    labCls: record.labCls,
    labInpMs: record.labInpMs,
    fieldLcpMs: record.fieldLcpMs,
    fieldCls: record.fieldCls,
    fieldInpMs: record.fieldInpMs,
    fieldScope: record.fieldScope,
    source: record.source,
    opportunities: record.opportunities,
    pulledOn,
  });
  const findings: CheckFinding[] = record.strategy === "mobile"
    ? cwvFindings(record).map((f) => ({ category: "cwv", severity: f.severity, url: record.url, finding: f.finding }))
    : [];
  return recordCheckFindings(env, sprint, "pagespeed", findings, record.strategy === "mobile" ? [{ category: "cwv", url: record.url }] : []);
}

export async function runPagespeedTool(env: Env, companyId: string, params: Params) {
  const target = await targetFor(env, companyId, params);
  const url = stripCacheBusters(target.url);
  // A run on another host (a Vercel preview, a staging copy) is measured but never recorded: it would open
  // findings on a URL no later check covers, so they could never clear on their own.
  const offSite = Boolean(target.sprint && !sameSiteHost(url, target.sprint.siteUrl));
  const sprint = offSite ? null : target.sprint;
  const strategy: Strategy = oneOf(params, "strategy", ["mobile", "desktop"] as const) ?? "mobile";
  const info = await companyInfo(env, companyId);
  let apiKey: string | undefined;
  try {
    apiKey = await info.loaded.secrets.get("pagespeedApiKey");
  } catch (error) {
    env.ctx.logger.info("PageSpeed key unavailable", { error: errorMessage(error) });
  }
  const record = await runPagespeed(env.fetch, { url, strategy, apiKey, timeoutMs: RUN_PAGESPEED_PSI_TIMEOUT_MS });
  const stored = sprint ? await savePageHealth(env, sprint, record, info.today) : { recorded: 0, resolved: 0 };
  if (sprint) {
    const integration = await db.getIntegration(env.ctx.db, companyId, sprint.id, "pagespeed");
    if (integration) await db.updateIntegration(env.ctx.db, companyId, integration.id, { last_pull_at: new Date().toISOString(), last_error: null });
  }
  return {
    ...record,
    saved: Boolean(sprint),
    stored,
    ...(offSite ? { note: `Not saved: ${url} is not on the sprint's site (${target.sprint!.siteUrl}). Test the live site to record findings.` } : {}),
  };
}
