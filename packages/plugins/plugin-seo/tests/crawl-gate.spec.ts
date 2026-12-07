/**
 * PAR-16197 T2a: the crawl gate. The pure rule (what holds and what never does), then the hold on a v5 sprint's ranking
 * work through the daily run, the queue, start-now and re-issue, against a fake host whose `audits` rows follow the plugin's
 * own writes. Each "held" case has its control (gate passing, or a v4 sprint), so a gate that is too wide fails a test.
 */
import { describe, expect, it } from "vitest";
import * as db from "../src/db.js";
import { parseRobots } from "../src/checks/parse.js";
import { crawlGate, crawlReasonPart, RANKING_TASK_TYPES, xRobotsNoindexForGoogle, type CrawlProbe } from "../src/engine/crawl-gate.js";
import { weeklyNeedsYouDescription, type NewNeedsYouItem } from "../src/engine/needs-you.js";
import { addNeedsYou } from "../src/service/needs-you.js";
import { sprintOverviews } from "../src/service/overview.js";
import { companyInfo, type Actor } from "../src/service/common.js";
import { resolveFindingTool } from "../src/service/data.js";
import { runDailyForSprint } from "../src/service/jobs.js";
import { getSprintTool, sprintToday } from "../src/service/sprints.js";
import { materialiseDueTasks, openNextQueuedTask, reissueTask, startTasksNow } from "../src/service/tasks.js";
import { reply } from "./helpers/geo-site.js";
import { sprintFor, world } from "./helpers/rehearsal-world.js";
import { taskRow, type Route, type Row } from "./helpers/seo-host.js";

const SITE = "https://agristudies.co.za";
const ok = { status: 200, robots: parseRobots("User-agent: *\nAllow: /\n") };
const home = { status: 200, finalUrl: `${SITE}/`, robotsMeta: null, xRobotsTag: null };
const probe = (o: Partial<CrawlProbe> = {}): CrawlProbe => ({ siteUrl: SITE, robots: ok, home, ...o });

describe("crawlGate (pure)", () => {
  it("fails on the three site-level blocks, each with its reason", () => {
    expect(crawlGate(probe({ robots: { status: 200, robots: parseRobots("User-agent: Googlebot\nDisallow: /\n") } }))).toMatchObject({ failing: true, reasons: [expect.stringMatching(/Googlebot/)] });
    expect(crawlGate(probe({ home: { ...home, status: 503 } })).reasons).toEqual(["The home page answers HTTP 503"]);
    expect(crawlGate(probe({ home: { ...home, status: 404 } })).failing).toBe(true);
    expect(crawlGate(probe({ home: { ...home, robotsMeta: "noindex, follow" } })).reasons).toEqual(["The home page is set to noindex (robots meta)"]);
    expect(crawlGate(probe({ home: { ...home, xRobotsTag: "noindex" } })).reasons).toEqual(["The home page is set to noindex (X-Robots-Tag)"]);
    expect(crawlGate(probe({ home: { ...home, finalUrl: "https://parked-domains.example/" } })).reasons).toEqual(["The home page redirects to another site (parked-domains.example)"]);
  });

  it("does not fail on a *-only robots block, www or a trailing slash, an error page for robots.txt, or our own fetch error", () => {
    expect(crawlGate(probe({ robots: { status: 200, robots: parseRobots("User-agent: *\nDisallow: /\n\nUser-agent: Googlebot\nAllow: /\n") } })).failing).toBe(false);
    // `*` alone also blocks Googlebot (it has no group of its own): that is the critical case, not the *-only one.
    expect(crawlGate(probe({ robots: { status: 200, robots: parseRobots("User-agent: *\nDisallow: /\n") } })).failing).toBe(true);
    expect(crawlGate(probe({ home: { ...home, finalUrl: "https://www.agristudies.co.za" } })).failing).toBe(false);
    expect(crawlGate(probe({ robots: { status: 404, robots: { groups: [], sitemaps: [] } } })).failing).toBe(false);
    const unreachable = crawlGate(probe({ robots: null, home: null }));
    expect(unreachable).toEqual({ failing: false, reasons: [], unjudged: ["robots", "home"] });
    expect(crawlGate(probe({ robots: { status: 503, robots: { groups: [], sitemaps: [] } } })).unjudged).toEqual(["robots"]);
    expect(crawlGate(probe({ home: { ...home, status: 0 } })).unjudged).toEqual(["home"]);
  });

  it("reads X-Robots-Tag for Google only: unprefixed or googlebot: holds, another bot's prefix does not", () => {
    expect(xRobotsNoindexForGoogle("noindex")).toBe(true);
    expect(xRobotsNoindexForGoogle("googlebot: noindex")).toBe(true);
    expect(xRobotsNoindexForGoogle("bingbot: noindex")).toBe(false);
    expect(xRobotsNoindexForGoogle("bingbot: noindex, nofollow")).toBe(false);
    expect(xRobotsNoindexForGoogle("bingbot: noindex, googlebot: none")).toBe(true);
    expect(xRobotsNoindexForGoogle("max-snippet: 20, noindex")).toBe(true);
    expect(xRobotsNoindexForGoogle("unavailable_after: 2027-01-01, nofollow")).toBe(false);
    expect(xRobotsNoindexForGoogle(null)).toBe(false);
    expect(crawlGate(probe({ home: { ...home, xRobotsTag: "bingbot: noindex" } })).failing).toBe(false);
  });

  it("tells a stored reason's part apart (a part we could not fetch keeps its reasons open)", () => {
    expect(crawlReasonPart("The home page answers HTTP 503")).toBe("home");
    expect(crawlReasonPart("robots.txt blocks Googlebot from the whole site (Disallow: /)")).toBe("robots");
  });

  it("holds the ranking task types the plan names, and no technical type", () => {
    for (const t of ["post-publish", "post-repurpose", "pillar-publish", "cluster-publish", "page-write", "area-pages", "collection-pages", "guest-post-pitch"]) expect(RANKING_TASK_TYPES.has(t)).toBe(true);
    for (const t of ["meta-tag-audit", "schema-add", "gbp-claim", "code-fix", "cluster-pick"]) expect(RANKING_TASK_TYPES.has(t)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The hold, end to end against a fake host
// ---------------------------------------------------------------------------

type Audit = { id: string; company_id: string; sprint_id: string; finding: string; category: string; url: string; source: string; status: string; updated_at: string };

/** The `audits` rows as the plugin writes them (upsert, resolve stale, resolve one), and the gate read over them. */
function auditsStore() {
  const rows: Audit[] = [];
  const route: Route = [/SELECT sprint_id, finding, updated_at FROM plugin_seo_8099f8879a\.audits/, (p) =>
    rows.filter((r) => r.company_id === p[0] && r.source === p[1] && r.category === p[2] && r.status === "open" && (p[4] === undefined || r.sprint_id === p[4])
      && Date.now() - Date.parse(r.updated_at) < Number(p[3]) * 3_600_000)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))];
  const sourceRoute: Route = [/SELECT source FROM plugin_seo_8099f8879a\.audits WHERE id = \$1 AND company_id = \$2/, (p) => rows.filter((r) => r.id === p[0] && r.company_id === p[1])];
  function wrap(ctx: { db: { execute: (sql: string, params?: unknown[]) => Promise<{ rowCount: number }> } }) {
    const execute = ctx.db.execute.bind(ctx.db);
    ctx.db.execute = async (sql: string, params: unknown[] = []) => {
      if (/^INSERT INTO plugin_seo_8099f8879a\.audits /.test(sql)) {
        const [id, company_id, sprint_id, finding, , category, url, source] = params.map(String);
        const open = rows.find((r) => r.sprint_id === sprint_id && r.category === category && r.url === url && r.finding === finding && r.status === "open");
        if (open) open.updated_at = new Date().toISOString();
        else rows.push({ id: id!, company_id: company_id!, sprint_id: sprint_id!, finding: finding!, category: category!, url: url!, source: source!, status: "open", updated_at: new Date().toISOString() });
      }
      if (/^UPDATE plugin_seo_8099f8879a\.audits SET status = 'resolved'/.test(sql) && /finding NOT IN/.test(sql)) {
        const current = JSON.parse(String(params[4])) as string[];
        for (const r of rows) if (r.sprint_id === params[0] && r.category === params[1] && r.url === params[2] && r.source === params[3] && r.status === "open" && !current.includes(r.finding)) r.status = "resolved";
      }
      return execute(sql, params);
    };
  }
  const textsRoute: Route = [/SELECT finding FROM plugin_seo_8099f8879a\.audits WHERE sprint_id = \$1 AND category = \$2 AND url = \$3 AND source = \$4 AND status = 'open'/, (p) =>
    rows.filter((r) => r.sprint_id === p[0] && r.category === p[1] && r.url === p[2] && r.source === p[3] && r.status === "open")];
  return { rows, routes: [route, sourceRoute, textsRoute], wrap };
}

const GOOGLEBOT_BLOCKED = "User-agent: Googlebot\nDisallow: /\n";
const user: Actor = { kind: "user", userId: "user-peet" };

/** A v5 sprint on day 32 with a due post (ranking work) ahead of a due technical task in plan order. */
function gateWorld(o: { version?: number; robots?: () => string; tasks?: Row[] } = {}) {
  const audits = auditsStore();
  const robots = o.robots ?? (() => "User-agent: *\nAllow: /\n");
  const tasks = o.tasks ?? [
    taskRow({ id: "post", sprint_id: "sp-real", template_key: "w5-post-1", title: "Publish post 1", task_type: "post-publish", week: 5, due_day: 30, autopilot_eligible: false }),
    taskRow({ id: "tech", sprint_id: "sp-real", template_key: "w5-internal-links", title: "Fix the internal links", task_type: "internal-link-audit", week: 5, due_day: 30 }),
  ];
  const w = world({
    sprints: [sprintFor("real", { root_issue_id: "root-1", template_version: o.version ?? 5 })],
    tasks,
    routes: audits.routes,
    siteRoutes: {
      [`${SITE}/robots.txt`]: () => reply(200, robots()),
      [`${SITE}/`]: () => reply(200, "<html><head><title>Agri Studies</title></head><body><h1>Agri Studies</h1></body></html>", {}, `${SITE}/`),
    },
  });
  audits.wrap(w.ctx as never);
  const issueOf = (id: string) => w.store.tasks.find((t) => t.id === id)!.issue_id ?? null;
  const sprint = async () => (await db.getSprint(w.env.ctx.db, "co-1", "sp-real"))!;
  const mc = async () => ({ info: await companyInfo(w.env, "co-1"), sprint: await sprint(), day: 32, agent: { id: "agent-1", status: "idle" }, projectId: "proj-seo" });
  const daily = async () => runDailyForSprint(w.env, await companyInfo(w.env, "co-1"), await sprint(), { agent: { id: "agent-1", status: "idle" }, projectId: "proj-seo" });
  return { w, audits, issueOf, sprint, mc, daily };
}

const gateRow = (o: Partial<Audit> = {}): Audit => ({ id: "f-1", company_id: "co-1", sprint_id: "sp-real", finding: "robots.txt blocks Googlebot from the whole site (Disallow: /)", category: "crawl-gate", url: `${SITE}/`, source: "crawl-gate", status: "open", updated_at: new Date().toISOString(), ...o });

describe("crawl gate hold on a v5 sprint", () => {
  it("daily run: Googlebot blocked → the post waits and the technical task opens; a passing probe releases the post next run", async () => {
    let robots = GOOGLEBOT_BLOCKED;
    const g = gateWorld({ robots: () => robots });
    await g.daily();
    expect(g.audits.rows).toMatchObject([{ source: "crawl-gate", category: "crawl-gate", status: "open", finding: expect.stringMatching(/Googlebot/) }]);
    expect(g.issueOf("tech")).toBeTruthy();
    expect(g.issueOf("post")).toBeNull();
    const today = await sprintToday(g.w.env, await companyInfo(g.w.env, "co-1"), await g.sprint());
    expect(today.next.join(" ")).toMatch(/Ranking work waits: fix crawl first \(robots\.txt blocks Googlebot/);

    robots = "User-agent: *\nAllow: /\n";
    await g.daily();
    expect(g.audits.rows[0]!.status).toBe("resolved");
    expect(g.issueOf("post")).toBeTruthy();
  });

  it("our fetch error neither holds nor releases: the stored reason stays as it was", async () => {
    let fail = false;
    const g = gateWorld({ robots: () => { if (fail) throw new Error("ETIMEDOUT"); return GOOGLEBOT_BLOCKED; } });
    await g.daily();
    fail = true;
    await g.daily();
    expect(g.audits.rows).toMatchObject([{ status: "open" }]);
    expect(g.issueOf("post")).toBeNull();

    const fresh = gateWorld({ robots: () => { throw new Error("ENOTFOUND"); } });
    await fresh.daily();
    expect(fresh.audits.rows).toEqual([]);
    expect(fresh.issueOf("post")).toBeTruthy();
  });

  it("a gate finding older than 48 h holds nothing", async () => {
    const g = gateWorld();
    g.audits.rows.push(gateRow({ updated_at: new Date(Date.now() - 72 * 3_600_000).toISOString() }));
    expect((await materialiseDueTasks(g.w.env, await g.mc())).held).toBeUndefined();
    expect(g.issueOf("post")).toBeTruthy();
  });

  it("a v4 sprint is never probed or held", async () => {
    const g = gateWorld({ version: 4, robots: () => GOOGLEBOT_BLOCKED });
    g.audits.rows.push(gateRow());
    await g.daily();
    expect(g.audits.rows).toHaveLength(1);
    expect(g.w.siteCalls.some((c) => c.includes("/robots.txt"))).toBe(false);
    expect(g.issueOf("post")).toBeTruthy();
  });

  it("materialise says why it held, and the 8 callers' shared path drops only ranking types", async () => {
    const g = gateWorld();
    g.audits.rows.push(gateRow());
    const result = await materialiseDueTasks(g.w.env, await g.mc());
    expect(result).toMatchObject({ created: 1, held: "Ranking work waits: fix crawl first (robots.txt blocks Googlebot from the whole site (Disallow: /))" });
    expect(g.issueOf("tech")).toBeTruthy();
    expect(g.issueOf("post")).toBeNull();
  });

  it("the queue opens the next task the gate does not hold; without the gate the post opens first", async () => {
    const tasks = [
      taskRow({ id: "done-1", sprint_id: "sp-real", template_key: "w5-keywords", status: "done", issue_id: "iss-9", week: 5, due_day: 30 }),
      taskRow({ id: "post", sprint_id: "sp-real", template_key: "w5-post-1", task_type: "post-publish", week: 5, due_day: 30 }),
      taskRow({ id: "tech", sprint_id: "sp-real", template_key: "w5-internal-links", task_type: "internal-link-audit", week: 5, due_day: 30 }),
    ];
    const g = gateWorld({ tasks });
    g.audits.rows.push(gateRow());
    expect(await openNextQueuedTask(g.w.env, "co-1", { sprintId: "sp-real", week: 5, id: "done-1" })).toBe("tech");
    expect(g.issueOf("post")).toBeNull();
    // Control: no gate, the post is first in plan order.
    const control = gateWorld({ tasks: tasks.map((t) => ({ ...t })) });
    expect(await openNextQueuedTask(control.w.env, "co-1", { sprintId: "sp-real", week: 5, id: "done-1" })).toBe("post");
  });

  it("start-now answers held for a held task and opens nothing for it; without the gate it opens", async () => {
    const later = [taskRow({ id: "post", sprint_id: "sp-real", template_key: "w6-post-2", task_type: "post-publish", week: 6, due_day: 40 })];
    const g = gateWorld({ tasks: later });
    g.audits.rows.push(gateRow());
    const result = (await startTasksNow(g.w.env, "co-1", user, { sprintId: "sp-real", taskId: "post" })) as Record<string, unknown>;
    expect(result).toMatchObject({ started: 1, issuesOpened: 0, held: expect.stringMatching(/^Ranking work waits: fix crawl first \(robots/) });
    expect(g.issueOf("post")).toBeNull();
    const control = gateWorld({ tasks: later.map((t) => ({ ...t })) });
    const opened = (await startTasksNow(control.w.env, "co-1", user, { sprintId: "sp-real", taskId: "post" })) as Record<string, unknown>;
    expect(opened).toMatchObject({ issuesOpened: 1 });
    expect(opened.held).toBeUndefined();
  });

  it("start-now on a week opens its first task the gate does not hold (not the post ahead of it) and answers held", async () => {
    const week = () => [
      taskRow({ id: "post", sprint_id: "sp-real", template_key: "w6-post-2", title: "Publish post 2", task_type: "post-publish", week: 6, due_day: 40 }),
      taskRow({ id: "tech", sprint_id: "sp-real", template_key: "w6-schema", title: "Add schema", task_type: "schema-add", week: 6, due_day: 41 }),
    ];
    const g = gateWorld({ tasks: week() });
    g.audits.rows.push(gateRow());
    const result = (await startTasksNow(g.w.env, "co-1", user, { sprintId: "sp-real", week: 6 })) as Record<string, unknown>;
    expect(result).toMatchObject({ started: 2, issuesOpened: 1, held: expect.stringMatching(/^Ranking work waits: fix crawl first/) });
    expect(g.issueOf("tech")).toBeTruthy();
    expect(g.issueOf("post")).toBeNull();
    // Control: no gate, the post is first and opens.
    const control = gateWorld({ tasks: week() });
    expect(await startTasksNow(control.w.env, "co-1", user, { sprintId: "sp-real", week: 6 })).toMatchObject({ issuesOpened: 1 });
    expect(control.issueOf("post")).toBeTruthy();
    expect(control.issueOf("tech")).toBeNull();
  });

  it("re-issue reopens a held-type task that had started before the hold", async () => {
    const started = [taskRow({ id: "post", sprint_id: "sp-real", template_key: "w5-post-1", task_type: "post-publish", week: 5, due_day: 30, status: "in_progress", issue_id: "iss-old", assignee_kind: "agent" })];
    const g = gateWorld({ tasks: started });
    g.w.sprintRow("sp-real").client_signoff = "auto";
    g.audits.rows.push(gateRow());
    expect(await reissueTask(g.w.env, "co-1", "post", "iss-old", "test")).toBe(true);
    expect(g.issueOf("post")).toBeTruthy();
    expect(g.issueOf("post")).not.toBe("iss-old");
  });

  it("resolve-finding refuses the gate's own finding and resolves any other", async () => {
    const g = gateWorld();
    g.audits.rows.push(gateRow(), gateRow({ id: "f-2", source: "check-robots", category: "robots" }));
    await expect(resolveFindingTool(g.w.env, "co-1", { findingId: "f-1" })).rejects.toThrow(/clears itself when the daily live check passes/);
    await expect(resolveFindingTool(g.w.env, "co-1", { findingId: "f-2" })).resolves.toMatchObject({ status: "resolved" });
  });
});

describe("reason line at its entry points", () => {
  /** sp-real (v5, gate open), sp-other (v5, no gate), sp-old (v4, a stale v5-era gate row would not count anyway). */
  function threeSprints() {
    const audits = auditsStore();
    const w = world({
      sprints: [
        sprintFor("real", { root_issue_id: "root-1" }),
        sprintFor("real", { id: "sp-other", name: "Other", root_issue_id: "root-2" }),
        sprintFor("real", { id: "sp-old", name: "Old", root_issue_id: "root-3", template_version: 4 }),
      ],
      tasks: [],
      routes: audits.routes,
    });
    audits.wrap(w.ctx as never);
    audits.rows.push(gateRow(), gateRow({ id: "f-old", sprint_id: "sp-old" }));
    return { w, audits };
  }

  it("sprintOverviews and get-sprint carry crawlHold for the held sprint only (not another sprint, not v4)", async () => {
    const { w } = threeSprints();
    const sprints = await Promise.all(["sp-real", "sp-other", "sp-old"].map(async (id) => (await db.getSprint(w.env.ctx.db, "co-1", id))!));
    const overviews = await sprintOverviews(w.env.ctx.db, "co-1", sprints, "2026-12-07", { status: "idle" });
    expect(overviews.get("sp-real")?.crawlHold).toBe("Ranking work waits: fix crawl first (robots.txt blocks Googlebot from the whole site (Disallow: /))");
    expect(overviews.get("sp-other")?.crawlHold).toBeUndefined();
    expect(overviews.get("sp-old")?.crawlHold).toBeUndefined();
    // get-sprint (sprintView over the same overview) shows it to the agent and the page.
    const view = async (sprintId: string) => (await getSprintTool(w.env, "co-1", { sprintId })) as { crawlHold?: string };
    expect((await view("sp-real")).crawlHold).toMatch(/^Ranking work waits: fix crawl first \(robots\.txt/);
    expect((await view("sp-other")).crawlHold).toBeUndefined();
    expect((await view("sp-old")).crawlHold).toBeUndefined();
  });

  it("the weekly Needs you issue names the hold for the held sprint, not for a sprint without a gate", async () => {
    const item: NewNeedsYouItem = { key: "manual-1", kind: "grant", title: "Give the agent Search Console access", why: "w", steps: [], links: [], after: "a", check: "manual" };
    const held = threeSprints();
    await addNeedsYou(held.w.env, await companyInfo(held.w.env, "co-1"), (await db.getSprint(held.w.env.ctx.db, "co-1", "sp-real"))!, item);
    const issue = held.w.created.find((c) => /^SEO week of /.test(String(c.input.title)));
    expect(String(issue?.input.description)).toMatch(/\*\*Ranking work waits: fix crawl first \(robots\.txt blocks Googlebot/);
    const other = threeSprints();
    await addNeedsYou(other.w.env, await companyInfo(other.w.env, "co-1"), (await db.getSprint(other.w.env.ctx.db, "co-1", "sp-other"))!, item);
    const control = other.w.created.find((c) => /^SEO week of /.test(String(c.input.title)));
    expect(control).toBeTruthy();
    expect(String(control?.input.description)).not.toMatch(/Ranking work waits/);
  });
});

describe("Needs you line", () => {
  it("names the hold and its top reason for the sprint, even with nothing else open", () => {
    const text = weeklyNeedsYouDescription([{ sprint: { siteName: "Agri Studies", clientName: "Agri Studies" } as never, items: [], cockpitPath: null, crawlHold: "Ranking work waits: fix crawl first (The home page is set to noindex (robots meta))" }], "2026-12-07");
    expect(text).toMatch(/\*\*Ranking work waits: fix crawl first \(The home page is set to noindex \(robots meta\)\)\.\*\*/);
    expect(weeklyNeedsYouDescription([{ sprint: { siteName: "Agri Studies" } as never, items: [], cockpitPath: null }], "2026-12-07")).toMatch(/Nothing needs you/);
  });
});
