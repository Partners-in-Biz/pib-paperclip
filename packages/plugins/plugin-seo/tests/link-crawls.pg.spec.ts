/**
 * PAR-16197 T2b: key-page inbound links across a paged internal-link crawl, on the real tables (all migrations) in an embedded
 * Postgres: the pinned crawl list, idempotent edges, completion, findings, retention and the money-page close blocker.
 * Skipped where embedded Postgres is not available.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearLinkAuditCache, type SiteFetcher } from "../src/checks/site.js";
import * as db from "../src/db.js";
import { NAMESPACE } from "../src/namespace.js";
import { internalLinkAuditTool } from "../src/service/checks.js";
import { createEnv, type Env } from "../src/service/common.js";
import { keyPageLinkBlocker } from "../src/service/key-page-links.js";
import { checkTaskClose } from "../src/service/done-checks.js";
import { completeTask } from "../src/service/tasks.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const NS = NAMESPACE;
const SITE = "https://acme.co.za";
const MONEY = `${SITE}/electrician-sandton`;

interface Site {
  /** Paths in the sitemap (the crawl list is home + these). */
  sitemap: string[];
  /** Page path -> paths it links to. */
  links: Record<string, string[]>;
  /** Paths whose fetch throws. */
  broken?: Set<string>;
}

function fetcherFor(site: Site): SiteFetcher {
  const reply = (url: string, status: number, text: string) => ({ status, url, redirects: [], headers: {}, text, ms: 1 });
  return async (url) => {
    const path = new URL(url).pathname;
    if (path === "/sitemap.xml") return reply(url, 200, `<urlset>${site.sitemap.map((p) => `<url><loc>${SITE}${p}</loc></url>`).join("")}</urlset>`);
    if (path === "/robots.txt" || path.endsWith(".xml")) return reply(url, 404, "");
    if (site.broken?.has(path)) throw new Error("fetch failed");
    return reply(url, 200, `<html><body>${(site.links[path] ?? []).map((p) => `<a href="${p}">link</a>`).join("")}</body></html>`);
  };
}

describe.skipIf(!available)("key-page link crawls on Postgres", () => {
  let pg: PgHarness;
  let env: Env;
  let site: Site;

  beforeAll(async () => {
    pg = await startPg();
    env = createEnv(pg.ctx);
  }, 60_000);
  afterAll(async () => pg?.stop());

  beforeEach(async () => {
    clearLinkAuditCache();
    for (const t of ["link_key_edges", "link_crawls", "audits", "previews", "sprint_tasks", "sprints"]) await pg.client.query(`DELETE FROM ${NS}.${t}`);
    await sprint("sp-1", "co-1", 5);
    await sprint("sp-2", "co-2", 5);
    await sprint("sp-v4", "co-1", 4);
    await task("t-1", "co-1", "sp-1", "area-pages");
    await task("t-2", "co-2", "sp-2", "area-pages");
    await task("t-v4", "co-1", "sp-v4", "area-pages");
    await approve("pv-1", "co-1", "sp-1", "t-1", MONEY);
    await approve("pv-2", "co-2", "sp-2", "t-2", MONEY);
    await approve("pv-v4", "co-1", "sp-v4", "t-v4", MONEY);
    site = { sitemap: ["/a", "/b", "/c", "/electrician-sandton"], links: {}, broken: new Set() };
    useSite();
  });

  const useSite = () => {
    env = createEnv(hostCtx(), { site: fetcherFor(site) });
  };
  /** The host's config, state and company reads are not part of the pg harness: a bare answer is enough for complete-task. */
  const hostCtx = () => ({ ...pg.ctx, config: { get: async () => ({}) }, state: { get: async () => null, set: async () => undefined }, companies: { get: async () => null } }) as never;
  async function sprint(id: string, company: string, version: number) {
    await pg.client.query(
      `INSERT INTO ${NS}.sprints (id, company_id, name, site_url, site_name, start_date, template_version) VALUES ($1, $2, 'Acme', $3, 'Acme', '2026-11-01', $4)`,
      [id, company, SITE, version],
    );
  }
  async function task(id: string, company: string, sprintId: string, taskType: string) {
    await pg.client.query(`INSERT INTO ${NS}.sprint_tasks (id, company_id, sprint_id, title, task_type) VALUES ($1, $2, $3, 'T', $4)`, [id, company, sprintId, taskType]);
  }
  async function approve(id: string, company: string, sprintId: string, taskId: string, page: string, decidedAgoMin = 60) {
    await pg.client.query(
      `INSERT INTO ${NS}.previews (id, company_id, sprint_id, task_id, page_url, title, html, status, decided_at, expires_at) VALUES ($1, $2, $3, $4, $5, 'T', '<html></html>', 'approved', now() - ($6 || ' minutes')::interval, now() + interval '30 days')`,
      [id, company, sprintId, taskId, page, String(decidedAgoMin)],
    );
  }
  /** Runs the whole crawl in slices of two pages; returns the last slice. */
  async function crawl(sprintId = "sp-1", companyId = "co-1") {
    let startAt = 0;
    let crawlId: string | undefined;
    let last: Awaited<ReturnType<typeof internalLinkAuditTool>>;
    for (let i = 0; i < 20; i += 1) {
      last = await internalLinkAuditTool(env, companyId, { sprintId, maxPages: 2, startAt, ...(crawlId ? { crawlId } : {}) });
      crawlId = (last as { crawlId?: string }).crawlId ?? crawlId;
      if (last.nextStartAt === null) return last as typeof last & { crawlId?: string; keyPageLinks?: { complete: boolean | null; keyPages?: Array<{ url: string; inbound: number }>; note: string } };
      startAt = last.nextStartAt;
    }
    throw new Error("crawl did not end");
  }
  const openKeyFindings = async (sprintId = "sp-1") =>
    (await db.listFindings(pg.ctx.db, sprintId === "sp-2" ? "co-2" : "co-1", sprintId, { status: "open" })).filter((f) => f.category === "links-key");

  it("the pinned crawl list survives a changed sitemap", async () => {
    site.links = { "/a": ["/electrician-sandton"], "/b": ["/electrician-sandton"] };
    const first = await internalLinkAuditTool(env, "co-1", { sprintId: "sp-1", maxPages: 2, startAt: 0 });
    const crawlId = (first as { crawlId?: string }).crawlId!;
    expect(crawlId).toBeTruthy();
    expect(first.crawledPages).toEqual([`${SITE}/`, `${SITE}/a`]);
    // The sitemap now lists other pages: the later slices still read the pinned list.
    site.sitemap = ["/x", "/y", "/z", "/w"];
    clearLinkAuditCache();
    useSite();
    const second = await internalLinkAuditTool(env, "co-1", { sprintId: "sp-1", maxPages: 2, startAt: first.nextStartAt!, crawlId });
    expect(second.crawledPages).toEqual([`${SITE}/b`, `${SITE}/c`]);
    const third = await internalLinkAuditTool(env, "co-1", { sprintId: "sp-1", maxPages: 2, startAt: second.nextStartAt!, crawlId });
    expect(third.crawledPages).toEqual([MONEY]);
    expect(third.nextStartAt).toBeNull();
    expect((await db.getLinkCrawl(pg.ctx.db, "co-1", crawlId))!.crawlList).toEqual([`${SITE}/`, `${SITE}/a`, `${SITE}/b`, `${SITE}/c`, MONEY]);
  });

  it("a replayed slice adds no edge twice", async () => {
    site.links = { "/a": ["/electrician-sandton"], "/b": ["/electrician-sandton", "/electrician-sandton/"] };
    const first = await internalLinkAuditTool(env, "co-1", { sprintId: "sp-1", maxPages: 2, startAt: 0 });
    const crawlId = (first as { crawlId?: string }).crawlId!;
    const slice = { sprintId: "sp-1", maxPages: 2, startAt: first.nextStartAt!, crawlId };
    await internalLinkAuditTool(env, "co-1", slice);
    const edges = async () => Number(((await pg.client.query(`SELECT count(*) AS n FROM ${NS}.link_key_edges WHERE crawl_id = $1`, [crawlId])).rows[0] as { n: string }).n);
    const once = await edges();
    await internalLinkAuditTool(env, "co-1", slice);
    clearLinkAuditCache();
    await internalLinkAuditTool(env, "co-1", slice);
    expect(await edges()).toBe(once);
    expect(once).toBe(2); // /a and /b, each once, trailing-slash links merged
  });

  it("counts distinct inbound pages per key page: 1 is a high links-key finding, 2 resolves it", async () => {
    site.links = { "/a": ["/electrician-sandton"] };
    const one = await crawl();
    expect(one.keyPageLinks).toMatchObject({ complete: true, keyPages: [{ url: MONEY, inbound: 1 }] });
    const open = await openKeyFindings();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ severity: "high", url: MONEY });
    expect(await keyPageLinkBlocker(pg.ctx.db, "co-1", { id: "t-1", sprintId: "sp-1", taskType: "area-pages" })).toMatch(/fewer than 2 internal links/);
    site.links = { "/a": ["/electrician-sandton"], "/c": ["/electrician-sandton"] };
    clearLinkAuditCache();
    useSite();
    const two = await crawl();
    expect(two.keyPageLinks).toMatchObject({ complete: true, keyPages: [{ url: MONEY, inbound: 2 }] });
    expect(await openKeyFindings()).toHaveLength(0);
    expect(await keyPageLinkBlocker(pg.ctx.db, "co-1", { id: "t-1", sprintId: "sp-1", taskType: "area-pages" })).toBeNull();
  });

  it("a skipped page sets had_skip: no finding, not complete, and the answer says to run again", async () => {
    site.links = { "/a": ["/electrician-sandton"] };
    site.broken = new Set(["/b"]);
    useSite();
    const result = await crawl();
    expect(result.keyPageLinks?.complete).toBe(false);
    expect(result.keyPageLinks?.note).toMatch(/startAt 0/);
    expect(await openKeyFindings()).toHaveLength(0);
    const row = (await pg.client.query(`SELECT had_skip, complete, completed_at FROM ${NS}.link_crawls WHERE sprint_id = 'sp-1'`)).rows[0] as { had_skip: boolean; complete: boolean; completed_at: Date | null };
    expect(row.had_skip).toBe(true);
    expect(row.complete).toBe(false);
    expect(row.completed_at).not.toBeNull();
    // No complete crawl yet: the close blocker names the command.
    expect(await keyPageLinkBlocker(pg.ctx.db, "co-1", { id: "t-1", sprintId: "sp-1", taskType: "area-pages" })).toMatch(/internal-link-audit/);
  });

  it("retention keeps the newest complete crawl when two later crawls were abandoned", async () => {
    site.links = { "/a": ["/electrician-sandton"], "/b": ["/electrician-sandton"] };
    const done = await crawl();
    const keep = done.crawlId!;
    // The complete crawl is 10 days old; two crawls started after it (9 days ago) were never finished.
    await pg.client.query(`UPDATE ${NS}.link_crawls SET started_at = now() - interval '10 days' WHERE id = $1`, [keep]);
    for (const id of ["ab-1", "ab-2"]) {
      await db.insertLinkCrawl(pg.ctx.db, { id, companyId: "co-1", sprintId: "sp-1", crawlList: [SITE], keyPages: [] });
      await pg.client.query(`UPDATE ${NS}.link_crawls SET started_at = now() - interval '9 days' WHERE id = $1`, [id]);
    }
    await db.pruneLinkCrawls(pg.ctx.db, "co-1", "sp-1", 7);
    const ids = (await pg.client.query(`SELECT id FROM ${NS}.link_crawls WHERE sprint_id = 'sp-1' ORDER BY id`)).rows.map((r) => (r as { id: string }).id);
    expect(ids).toEqual([keep]);
    // A fresh unfinished crawl is kept too, and the complete one still stands.
    await db.insertLinkCrawl(pg.ctx.db, { id: "live", companyId: "co-1", sprintId: "sp-1", crawlList: [SITE], keyPages: [] });
    await db.pruneLinkCrawls(pg.ctx.db, "co-1", "sp-1", 7);
    const after = (await pg.client.query(`SELECT id FROM ${NS}.link_crawls WHERE sprint_id = 'sp-1' ORDER BY id`)).rows.map((r) => (r as { id: string }).id);
    expect(after).toEqual([keep, "live"].sort());
  });

  it("two companies: crawls, edges, findings and the blocker never cross", async () => {
    site.links = { "/a": ["/electrician-sandton"], "/b": ["/electrician-sandton"] };
    const mine = await crawl("sp-1", "co-1");
    expect(mine.keyPageLinks?.complete).toBe(true);
    expect(await db.getLinkCrawl(pg.ctx.db, "co-2", mine.crawlId!)).toBeNull();
    expect((await db.countKeyEdges(pg.ctx.db, "co-2", mine.crawlId!)).size).toBe(0);
    expect(await db.hasCompleteLinkCrawlSince(pg.ctx.db, "co-2", "sp-2", null)).toBe(false);
    // co-2 has no crawl: its money task is blocked, ours is not.
    expect(await keyPageLinkBlocker(pg.ctx.db, "co-2", { id: "t-2", sprintId: "sp-2", taskType: "area-pages" })).toMatch(/internal-link-audit/);
    expect(await keyPageLinkBlocker(pg.ctx.db, "co-1", { id: "t-1", sprintId: "sp-1", taskType: "area-pages" })).toBeNull();
    // co-1 cannot continue a crawl of co-2's sprint with its crawlId.
    await expect(internalLinkAuditTool(env, "co-2", { sprintId: "sp-2", startAt: 2, crawlId: mine.crawlId })).rejects.toThrow(/Unknown crawlId/);
    expect(await openKeyFindings("sp-2")).toHaveLength(0);
  });

  it("blocker: a crawl that started before the approval does not count; no crawlId, no sprint and v4 keep today's answer", async () => {
    site.links = { "/a": ["/electrician-sandton"], "/b": ["/electrician-sandton"] };
    const done = await crawl();
    await pg.client.query(`UPDATE ${NS}.link_crawls SET started_at = now() - interval '2 hours' WHERE id = $1`, [done.crawlId]);
    expect(await keyPageLinkBlocker(pg.ctx.db, "co-1", { id: "t-1", sprintId: "sp-1", taskType: "area-pages" })).toMatch(/no complete internal-link crawl/);
    // Not a money-page task, and a v4 sprint: never blocked.
    expect(await keyPageLinkBlocker(pg.ctx.db, "co-1", { id: "t-1", sprintId: "sp-1", taskType: "post-publish" })).toBeNull();
    expect(await keyPageLinkBlocker(pg.ctx.db, "co-1", { id: "t-v4", sprintId: "sp-v4", taskType: "area-pages" })).toBeNull();
    // A v4 sprint's audit mints no crawl; a later slice without crawlId and a call without sprintId answer as before.
    const v4 = await internalLinkAuditTool(env, "co-1", { sprintId: "sp-v4", maxPages: 2 });
    expect(v4).not.toHaveProperty("crawlId");
    const noId = await internalLinkAuditTool(env, "co-1", { sprintId: "sp-1", maxPages: 2, startAt: 2 });
    expect(noId).not.toHaveProperty("crawlId");
    const noSprint = await internalLinkAuditTool(env, "co-1", { url: SITE, maxPages: 2 });
    expect(noSprint).not.toHaveProperty("crawlId");
    expect(Number(((await pg.client.query(`SELECT count(*) AS n FROM ${NS}.link_crawls WHERE sprint_id = 'sp-v4'`)).rows[0] as { n: string }).n)).toBe(0);
  });

  it("complete-task by an agent is refused with the command until a complete crawl finds 2+ links; a person is not held", async () => {
    const agent = { kind: "agent" as const, agentId: "agent-1", runId: "run-1", responsibleUserId: null };
    const person = { kind: "user" as const, userId: "user-1" };
    await pg.client.query(`UPDATE ${NS}.sprints SET autopilot_mode = 'full' WHERE id = 'sp-1'`);
    const closeCheck = async () => checkTaskClose({ id: "issue-1", companyId: "co-1", originId: "seo:task:t-1" } as never, pg.ctx);
    expect(await closeCheck()).toMatchObject({ done: false, missing: expect.arrayContaining([expect.stringMatching(/no complete internal-link crawl.*internal-link-audit/)]) });
    await expect(completeTask(env, "co-1", agent, { taskId: "t-1", summary: "page live" })).rejects.toThrow(/no complete internal-link crawl.*internal-link-audit/);
    site.links = { "/a": ["/electrician-sandton"] };
    await crawl();
    expect(await closeCheck()).toMatchObject({ done: false });
    await expect(completeTask(env, "co-1", agent, { taskId: "t-1", summary: "page live" })).rejects.toThrow(/fewer than 2 internal links/);
    site.links = { "/a": ["/electrician-sandton"], "/b": ["/electrician-sandton"] };
    clearLinkAuditCache();
    useSite();
    await crawl();
    expect(await closeCheck()).toMatchObject({ done: false, missing: [expect.stringMatching(/Record the result/)] });
    await expect(completeTask(env, "co-1", agent, { taskId: "t-1", summary: "page live" })).resolves.toMatchObject({ status: "done" });
    await expect(completeTask(env, "co-2", person, { taskId: "t-2", summary: "done by hand" })).resolves.toMatchObject({ status: "done" });
  });
});
