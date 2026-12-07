/**
 * PAR-16197 T2b: the key-page link crawl of a v5 sprint (mint, slices, completion, findings) and the money-page close
 * blocker. Own module so tasks, done-checks and the check tools import it without importing each other.
 */
import { randomUUID } from "node:crypto";
import type { CoveredResource } from "../checks/geo.js";
import type { CheckFinding } from "../checks/parse.js";
import type { LinkAuditResult, PinnedCrawl } from "../checks/site.js";
import * as db from "../db.js";
import {
  CRAWL_ABANDON_DAYS,
  CRAWL_LIST_CAP,
  KEY_LINK_CATEGORY,
  KEY_LINK_COMMAND,
  KEY_LINK_MIN_INBOUND,
  KEY_LINK_RERUN,
  KEY_LINK_SOURCE,
  MONEY_PAGE_TYPES,
  isMoneyPageType,
  keyLinkFinding,
  keyLinksApply,
  normaliseKeyUrls,
  type KeyPageCount,
} from "../engine/key-pages.js";
import { SeoError, type Env } from "./common.js";

/** Normalised key pages of a sprint (approved money-page previews), or of one task. */
export async function keyPagesOf(sdb: db.SeoDb, companyId: string, sprintId: string, taskId?: string): Promise<{ urls: string[]; latestDecidedAt: string | null }> {
  const rows = await db.listKeyPagePreviews(sdb, companyId, sprintId, [...MONEY_PAGE_TYPES], taskId);
  const latest = rows.map((r) => r.decidedAt).filter((d): d is string => !!d).sort().pop() ?? null;
  return { urls: normaliseKeyUrls(rows.map((r) => r.pageUrl)), latestDecidedAt: latest };
}

export interface KeyCrawlPlan {
  /** Passed to runInternalLinkAudit: the pinned list for a later slice, or the key pages for the first. */
  pinned?: PinnedCrawl;
  keyPages?: string[];
  crawl: db.LinkCrawl | null;
}

/** Decides how a slice of the audit runs. Null when the key-page crawl does not apply (no sprint, v4, or a later slice without a crawlId). */
export async function planKeyCrawl(env: Env, sprint: db.Sprint | null, input: { startAt: number; crawlId: string | null }): Promise<KeyCrawlPlan | null> {
  if (!sprint || !keyLinksApply(sprint)) return null;
  if (input.startAt === 0) return { keyPages: (await keyPagesOf(env.ctx.db, sprint.companyId, sprint.id)).urls, crawl: null };
  if (!input.crawlId) return null;
  const crawl = await db.getLinkCrawl(env.ctx.db, sprint.companyId, input.crawlId);
  if (!crawl || crawl.sprintId !== sprint.id) throw new SeoError("Unknown crawlId for this sprint. Start again from startAt 0 (the result gives a new crawlId).");
  return { pinned: { crawlList: crawl.crawlList, keyPages: crawl.keyPages }, crawl };
}

/** `recordCheckFindings` of service/checks.ts, passed in so the two modules do not import each other. */
export type RecordFindings = (env: Env, sprint: db.Sprint, source: string, findings: CheckFinding[], covered: CoveredResource[]) => Promise<unknown>;

export interface KeyLinkReport {
  crawlId: string;
  /** The last slice is in. */
  finished: boolean;
  /** null until finished; false when pages were skipped (re-run from startAt 0). */
  complete: boolean | null;
  keyPages?: KeyPageCount[];
  note: string;
}

/** Stores one slice of a key-page crawl: mints the crawl on the first, adds edges, flags skips, finishes on the last. */
export async function applyKeySlice(env: Env, sprint: db.Sprint, plan: KeyCrawlPlan, result: LinkAuditResult, startAt: number, record: RecordFindings): Promise<KeyLinkReport | null> {
  const sdb = env.ctx.db;
  let crawl = plan.crawl;
  if (!crawl) {
    // The first slice: pin the list and the key pages. A sitemap that timed out gave no list, so there is nothing to pin yet.
    if (startAt !== 0 || result.sitemapTimedOut || !result.crawlList) return null;
    const id = randomUUID();
    const list = result.crawlList.slice(0, CRAWL_LIST_CAP);
    await db.insertLinkCrawl(sdb, { id, companyId: sprint.companyId, sprintId: sprint.id, crawlList: list, keyPages: plan.keyPages ?? [] });
    if (result.crawlList.length > CRAWL_LIST_CAP || result.crawlListPartial) await db.markLinkCrawlSkipped(sdb, sprint.companyId, id);
    crawl = await db.getLinkCrawl(sdb, sprint.companyId, id);
    if (!crawl) return null;
    await db.pruneLinkCrawls(sdb, sprint.companyId, sprint.id, CRAWL_ABANDON_DAYS);
  }
  if (result.keyEdges?.length) await db.addLinkKeyEdges(sdb, sprint.companyId, crawl.id, result.keyEdges);
  if (result.skippedPages.length > 0) await db.markLinkCrawlSkipped(sdb, sprint.companyId, crawl.id);
  if (result.nextStartAt !== null) {
    return { crawlId: crawl.id, finished: false, complete: null, note: `Key-page crawl ${crawl.id}: call again with startAt ${result.nextStartAt} and crawlId ${crawl.id}.` };
  }
  const done = (await db.finishLinkCrawl(sdb, sprint.companyId, crawl.id)) ?? crawl;
  await db.pruneLinkCrawls(sdb, sprint.companyId, sprint.id, CRAWL_ABANDON_DAYS);
  if (!done.complete) {
    return { crawlId: crawl.id, finished: true, complete: false, note: `Key-page crawl ${crawl.id} is not complete (pages were skipped or the list was cut). No key-page links were judged. ${KEY_LINK_RERUN}` };
  }
  const counts = await db.countKeyEdges(sdb, sprint.companyId, crawl.id);
  const keyPages = done.keyPages.map((url) => ({ url, inbound: counts.get(url) ?? 0 }));
  await record(
    env,
    sprint,
    KEY_LINK_SOURCE,
    keyPages.filter((k) => k.inbound < KEY_LINK_MIN_INBOUND).map((k) => ({ category: KEY_LINK_CATEGORY, severity: "high" as const, url: k.url, finding: keyLinkFinding(k) })),
    keyPages.map((k) => ({ category: KEY_LINK_CATEGORY, url: k.url })),
  );
  const low = keyPages.filter((k) => k.inbound < KEY_LINK_MIN_INBOUND).length;
  return {
    crawlId: crawl.id,
    finished: true,
    complete: true,
    keyPages,
    note: keyPages.length === 0 ? "Key-page crawl complete: the sprint has no approved money pages yet." : low > 0 ? `Key-page crawl complete: ${low} of ${keyPages.length} key pages have fewer than ${KEY_LINK_MIN_INBOUND} internal links. Add links to them, then run the audit again from startAt 0.` : `Key-page crawl complete: every key page has ${KEY_LINK_MIN_INBOUND}+ internal links.`,
  };
}

/**
 * What still stops a money-page task from closing, or null. Runs next to `groupBlockerFor` on both close paths. Only a v5
 * sprint's money-page task is judged; a task without an approved page, or a v4 sprint, is never blocked.
 */
export async function keyPageLinkBlocker(
  sdb: db.SeoDb,
  companyId: string,
  task: Pick<db.SprintTask, "id" | "sprintId" | "taskType">,
): Promise<string | null> {
  if (!isMoneyPageType(task.taskType)) return null;
  const sprint = await db.getSprint(sdb, companyId, task.sprintId);
  if (!sprint || !keyLinksApply(sprint)) return null;
  const { urls, latestDecidedAt } = await keyPagesOf(sdb, companyId, sprint.id, task.id);
  if (urls.length === 0) return null;
  if (!(await db.hasCompleteLinkCrawlSince(sdb, companyId, sprint.id, latestDecidedAt))) {
    return `This money page has no complete internal-link crawl since it was approved. ${KEY_LINK_COMMAND} It needs ${KEY_LINK_MIN_INBOUND}+ internal links from other pages.`;
  }
  const open = await db.openKeyLinkFindingUrls(sdb, companyId, sprint.id, KEY_LINK_CATEGORY, urls);
  if (open.length > 0) {
    return `${open.length === 1 ? open[0] : `${open.length} key pages`} ${open.length === 1 ? "has" : "have"} fewer than ${KEY_LINK_MIN_INBOUND} internal links (open links-key finding). Add links from related pages, then run internal-link-audit with sprintId again from startAt 0 until nextStartAt is null.`;
  }
  return null;
}
