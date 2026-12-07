/**
 * The site-live gate (PAR-15787, plan T3): a sprint whose site is not live does no SEO work and starts the day the site goes live.
 * The classifier table (one row per kind, new and grandfathered, with the live tvisha.co.za placeholder of fact F1), then the
 * gate in a world: enforce holds, observe only records, off releases gate holds but never a person's pause, the live day is Day 0,
 * a person's "the site is live" wins a race with a running check, and an established sprint on a 503 keeps running with a warning.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { SafeFetchResult } from "@partnersinbiz/pib-plugin-kit";
import * as db from "../src/db.js";
import { parseSeoConfig, validateSeoConfig } from "../src/config.js";
import { HANDLERS } from "../src/dispatch.js";
import { classifyLaunch, pageTitle } from "../src/engine/launch.js";
import { companyInfo, type Actor } from "../src/service/common.js";
import { runDailyForSprint, runDailyJob } from "../src/service/jobs.js";
import { checkLaunch, isGateHeld, launchOf, LAUNCH_NOTICE_DAYS } from "../src/service/launch.js";
import { createSprint, setSprintStatus, sprintView } from "../src/service/sprints.js";
import { HELD_TOOLS } from "../src/held-tools.js";
import { ACCESS_TABLE, seoCallAction } from "../src/access-table.js";
import { reply } from "./helpers/geo-site.js";
import { planTasks, REAL_ID, sprintFor, world, type World } from "./helpers/rehearsal-world.js";
import { taskRow } from "./helpers/seo-host.js";

const TVISHA = readFileSync(new URL("./fixtures/tvisha-coming-soon.html", import.meta.url), "utf8");
const HOME = "https://agristudies.co.za";
const user: Actor = { kind: "user", userId: "user-peet" };
const agent: Actor = { kind: "agent", agentId: "agent-1", runId: "run-1", responsibleUserId: "user-peet" };
const AGENT = { id: "agent-1", status: "idle" };

const page = (title: string, body = "<p>Welcome.</p>") => `<html><head><title>${title}</title></head><body>${body}</body></html>`;
const ok = (text: string, url = "https://example.co.za/") => ({ status: 200, url, text });

describe("classifyLaunch: one row per kind, for a new and a grandfathered sprint", () => {
  const cases: Array<{ name: string; input: Parameters<typeof classifyLaunch>[0]; kind: string; fresh: string; grandfathered: string }> = [
    { name: "tvisha.co.za placeholder (fact F1)", input: ok(TVISHA, "https://tvisha.co.za/"), kind: "marker", fresh: "waiting", grandfathered: "waiting" },
    { name: "launching soon title", input: ok(page("Acme | Launching Soon")), kind: "marker", fresh: "waiting", grandfathered: "waiting" },
    { name: "under construction title", input: ok(page("Under construction")), kind: "marker", fresh: "waiting", grandfathered: "waiting" },
    { name: "domain for sale title", input: ok(page("acme.co.za - Domain for sale")), kind: "marker", fresh: "waiting", grandfathered: "waiting" },
    { name: "parked domain title", input: ok(page("Parked Domain name on Hostinger")), kind: "marker", fresh: "waiting", grandfathered: "waiting" },
    { name: "redirect to a parking host", input: ok(page("acme.co.za"), "https://www.sedo.com/search/details/?domain=acme.co.za"), kind: "parking", fresh: "waiting", grandfathered: "waiting" },
    { name: "redirect to dan.com", input: ok(page("Buy acme.co.za"), "https://dan.com/buy-domain/acme.co.za"), kind: "parking", fresh: "waiting", grandfathered: "waiting" },
    { name: "401 (staging auth)", input: { status: 401, url: "https://acme.co.za/", text: "" }, kind: "status", fresh: "waiting", grandfathered: "unknown" },
    { name: "404", input: { status: 404, url: "https://acme.co.za/", text: page("Not found") }, kind: "status", fresh: "waiting", grandfathered: "unknown" },
    { name: "503 (maintenance)", input: { status: 503, url: "https://acme.co.za/", text: page("Maintenance") }, kind: "status", fresh: "waiting", grandfathered: "unknown" },
    { name: "DNS", input: { error: new Error("DNS resolution failed for acme.co.za: getaddrinfo ENOTFOUND acme.co.za") }, kind: "dns", fresh: "waiting", grandfathered: "unknown" },
    { name: "refused", input: { error: new Error("connect ECONNREFUSED 1.2.3.4:443") }, kind: "refused", fresh: "waiting", grandfathered: "unknown" },
    { name: "TLS", input: { error: new Error("unable to verify the first certificate") }, kind: "tls", fresh: "waiting", grandfathered: "unknown" },
    { name: "timeout", input: { error: new Error("timed out after 20 s") }, kind: "timeout", fresh: "waiting", grandfathered: "unknown" },
    { name: "redirect loop", input: { error: new Error("Too many redirects fetching https://acme.co.za") }, kind: "redirects", fresh: "waiting", grandfathered: "unknown" },
    { name: "SSRF refusal", input: { error: new Error("All resolved IPs for acme.co.za are in private/reserved ranges") }, kind: "blocked", fresh: "waiting", grandfathered: "unknown" },
    { name: "bad scheme", input: { error: new Error("Redirect to disallowed scheme: ftp:") }, kind: "blocked", fresh: "waiting", grandfathered: "unknown" },
    { name: "anything else", input: { error: new Error("socket closed oddly") }, kind: "error", fresh: "waiting", grandfathered: "unknown" },
    { name: "a normal home page", input: ok(page("Acme Accounting | Bookkeeping in Durban")), kind: "ok", fresh: "live", grandfathered: "live" },
    { name: "'coming soon' in the body of a normal page", input: ok(page("Acme Accounting", "<h2>New branch coming soon</h2><p>Under construction: our Cape Town office.</p>")), kind: "ok", fresh: "live", grandfathered: "live" },
  ];
  it.each(cases)("$name → $kind ($fresh new, $grandfathered grandfathered)", ({ input, kind, fresh, grandfathered }) => {
    const a = classifyLaunch(input, { grandfathered: false });
    const b = classifyLaunch(input, { grandfathered: true });
    expect([a.kind, a.verdict]).toEqual([kind, fresh]);
    expect([b.kind, b.verdict]).toEqual([kind, grandfathered]);
    expect(a.reason.length).toBeGreaterThan(0);
  });

  it("reads only the title, and the F1 fixture's title", () => {
    expect(pageTitle(TVISHA)).toBe("tvisha.co.za coming soon");
    expect(pageTitle("<html><body>coming soon</body></html>")).toBeNull();
    expect(classifyLaunch(ok("<html><body>coming soon</body></html>"), { grandfathered: false }).verdict).toBe("live");
  });

  it("launchGate: default observe, enum validated", () => {
    expect(parseSeoConfig({}).launchGate).toBe("observe");
    expect(parseSeoConfig({ launchGate: "enforce" }).launchGate).toBe("enforce");
    expect(parseSeoConfig({ launchGate: "nonsense" }).launchGate).toBe("observe");
    expect(validateSeoConfig({ launchGate: "nonsense" }).errors).toContain("Site-live gate must be off, observe or enforce");
    expect(HELD_TOOLS["check-site-live"]).toBe("allowed");
    expect(HELD_TOOLS["mark-site-live"]).toBe("allowed");
  });

  it("access: marking live starts paid work (approve tier); checking is an edit", () => {
    expect(seoCallAction("mark-site-live")).toBe("seo.call-approve");
    expect(ACCESS_TABLE["tool:mark-site-live"]).toMatchObject({ resource: "seo.work", action: "approve" });
    expect(seoCallAction("check-site-live")).toBe("seo.call-edit");
  });
});

// ---------------------------------------------------------------------------
// The gate in a world
// ---------------------------------------------------------------------------

type Home = () => SafeFetchResult | Promise<SafeFetchResult>;
const waitingHome: Home = () => reply(200, TVISHA, {}, `${HOME}/`);
const liveHome: Home = () => reply(200, page("Agri Studies | Farming courses"), {}, `${HOME}/`);

type IssueRow = { id: string; status: string; identifier: string; assigneeAgentId: string | null; assigneeUserId: string | null };

/** A world whose home page answers what `home.current` says, under the given site-live gate. */
function gateWorld(gate: "off" | "observe" | "enforce", input: Parameters<typeof world>[0] = {}, start: Home = waitingHome) {
  const home = { current: start };
  // These count the site-live check's own home fetches, so the sprints are on plan v4: a v5 sprint also gets the crawl gate's
  // daily home probe (PAR-16197 T2a, tests/crawl-gate.spec.ts), which is not the launch gate's.
  const sprints = input.sprints?.map((s) => ({ ...s, template_version: 4 }));
  const w = world({ ...input, ...(sprints ? { sprints } : {}), siteRoutes: { [HOME]: () => home.current(), [`${HOME}/`]: () => home.current() } });
  const config = { publicBaseUrl: "https://paperclip.example.com", launchGate: gate, google: { serviceAccountJson: "x" } };
  (w.ctx.config.get as ReturnType<typeof vi.fn>).mockImplementation(async () => config);
  const setGate = (next: typeof gate) => void (config.launchGate = next);
  const at = (iso: string) => void (w.env.now = () => new Date(iso));
  const homeFetches = () => w.siteCalls.filter((c) => c.startsWith(`GET ${HOME}`) && !/robots|sitemap|llms/.test(c)).length;
  return { w, home, setGate, at, homeFetches };
}

/** The issues API as a table: reads see the plugin's own patches. */
function issueTable(w: World, rows: Record<string, Partial<IssueRow> & { status: string }>) {
  const table = new Map<string, IssueRow>(Object.entries(rows).map(([id, r]) => [id, { id, identifier: `PIB-${id.replace(/\D/g, "")}`, assigneeAgentId: null, assigneeUserId: null, ...r }]));
  const read = w.ctx.issues.get;
  w.ctx.issues.get = (async (id: string, companyId: string) => (table.has(id) ? { ...table.get(id)! } : read(id, companyId))) as never;
  w.ctx.issues.update = (async (id: string, patch: Record<string, unknown>) => {
    w.updates.push({ id, patch });
    const row = table.get(id);
    if (row) Object.assign(row, patch);
    return row ? { ...row } : { id, ...patch };
  }) as never;
  return table;
}

const sprintOf = async (w: World, id = "sp-real") => (await db.getSprint(w.env.ctx.db, "co-1", id))!;
const taskIssues = (w: World) => w.created.filter((c) => /:task$/.test(String(c.input.originKind)));
const rootComments = (w: World, pattern: RegExp) => w.comments.filter((c) => c.id === "root-1" && pattern.test(c.body));
const googleWork = (w: World) => w.googleCalls.filter((c) => /searchconsole|webmasters|pagespeedonline|bing\.com/.test(c.url));
async function daily(w: World) {
  return runDailyForSprint(w.env, await companyInfo(w.env, "co-1"), await sprintOf(w), { agent: AGENT, projectId: "proj-seo" });
}

/** A running sprint that has not had a daily run yet (a new sprint), with agent task issues open. */
function runningWithIssues(gate: "off" | "observe" | "enforce", extra: Record<string, unknown> = {}) {
  const g = gateWorld(gate, {
    sprints: [sprintFor("real", { root_issue_id: "root-1", status: "active", last_daily_on: null, ...extra })],
    tasks: [
      taskRow({ id: "t-todo", sprint_id: "sp-real", template_key: "w0-meta-tags", week: 0, due_day: null, issue_id: "issue-1", issue_status: "todo", assignee_kind: "agent", status: "in_progress" }),
      taskRow({ id: "t-blocked", sprint_id: "sp-real", template_key: "w0-schema", week: 0, due_day: null, issue_id: "issue-2", issue_status: "blocked", assignee_kind: "agent", status: "blocked", blocker_reason: "Waiting on the repo" }),
      taskRow({ id: "t-gbp", sprint_id: "sp-real", template_key: "w0-gbp", week: 0, due_day: null, title: "Claim the Google Business Profile", task_type: "gbp-claim", owner: "agent" }),
    ],
    agent: AGENT,
  });
  const issues = issueTable(g.w, { "issue-1": { status: "todo", assigneeAgentId: "agent-1" }, "issue-2": { status: "blocked", assigneeAgentId: "agent-1" } });
  return { ...g, issues };
}

describe("enforce: a new sprint whose site is not live", () => {
  it("create-sprint opens no task issue, the sprint is held as Waiting for launch with one root comment, and the daily job makes no Google, PageSpeed or Bing call", async () => {
    const { w, homeFetches } = gateWorld("enforce");
    const result = (await createSprint(w.env, "co-1", user, { siteUrl: HOME, client: `company:${REAL_ID}`, businessType: "local" })) as Record<string, unknown>;
    expect(result.status).toBe("paused");
    expect(result.waitingForLaunch).toEqual({ reason: expect.stringContaining("coming soon") });
    expect(String(result.next)).toMatch(/^Waiting for launch/);
    expect(result.issuesOpened).toBe(0);
    expect(taskIssues(w)).toEqual([]);
    const sprint = await sprintOf(w, String(result.sprintId));
    expect(sprint.status).toBe("paused");
    expect(sprint.pausedReason).toMatch(/^Waiting for launch: the home page title says "tvisha\.co\.za coming soon"/);
    expect(isGateHeld(sprint)).toBe(true);
    expect(launchOf(sprint)).toMatchObject({ verdict: "waiting", kind: "marker", grandfathered: false, pausedByGate: true });
    const root = sprint.rootIssueId!;
    expect(w.comments.filter((c) => c.id === root && /^Waiting for launch/.test(c.body))).toHaveLength(1);
    expect(homeFetches()).toBe(1);
    // The same day: the daily job selects nothing (paused), the re-check already ran today, so no fetch and no paid call.
    w.googleCalls.length = 0;
    await runDailyJob(w.env, { force: true });
    expect(taskIssues(w)).toEqual([]);
    expect(googleWork(w)).toEqual([]);
    expect(homeFetches()).toBe(1);
    expect(w.comments.filter((c) => c.id === root && /^Waiting for launch/.test(c.body))).toHaveLength(1);
  });

  it("a running new sprint is held by its daily run: every agent issue parked, nothing pulled, the run ends there", async () => {
    const { w, issues } = runningWithIssues("enforce");
    const result = await daily(w);
    expect(result.status).toBe("paused");
    expect(result.issuesOpened).toBe(0);
    const sprint = await sprintOf(w);
    expect(isGateHeld(sprint)).toBe(true);
    expect(sprint.lastDailyOn).toBe("2026-10-03");
    expect(issues.get("issue-1")).toMatchObject({ status: "backlog", assigneeAgentId: null });
    expect(issues.get("issue-2")).toMatchObject({ status: "backlog", assigneeAgentId: null });
    expect((w.store.tasks.find((t) => t.id === "t-todo")!.evidence as Record<string, { reason: string }>).parked.reason).toBe("launch");
    expect(googleWork(w)).toEqual([]);
    expect(taskIssues(w)).toEqual([]);
    expect(rootComments(w, /^Waiting for launch: .*2 task issues parked/)).toHaveLength(1);
  });

  it("waiting, then live on the next daily: fetched again, liveAt set, start date today (Day 0), parked tasks back, week-0 tasks opened", async () => {
    const { w, home, at, homeFetches, issues } = runningWithIssues("enforce", { start_date: "2026-09-01" });
    await daily(w);
    expect(isGateHeld(await sprintOf(w))).toBe(true);
    expect(homeFetches()).toBe(1);
    // Next day: the site is live. The daily job's re-check starts the sprint, then its first daily run.
    home.current = liveHome;
    at("2026-10-04T08:00:00Z");
    await runDailyJob(w.env, { force: true });
    expect(homeFetches()).toBe(2);
    const sprint = await sprintOf(w);
    expect(sprint.status).toBe("pre_launch");
    expect(sprint.startDate).toBe("2026-10-04");
    expect(sprint.pausedReason).toBeNull();
    expect(launchOf(sprint)).toMatchObject({ verdict: "live", pausedByGate: false, liveAt: "2026-10-04T08:00:00.000Z" });
    expect(issues.get("issue-1")).toMatchObject({ status: "todo", assigneeAgentId: "agent-1" });
    expect(issues.get("issue-2")).toMatchObject({ status: "blocked", assigneeAgentId: "agent-1" });
    expect(taskIssues(w).map((c) => String(c.input.title))).toEqual([expect.stringContaining("Google Business Profile")]);
    expect(rootComments(w, /^Site is live: the plan starts today \(Day 0\)/)).toHaveLength(1);
    // Seen live once, the checks are over: no further fetch.
    at("2026-10-05T08:00:00Z");
    await daily(w);
    await runDailyJob(w.env, { force: true });
    expect(homeFetches()).toBe(2);
  });

  it("a later start date a person set is kept on the live day", async () => {
    const { w, home, at } = runningWithIssues("enforce", { start_date: "2026-10-01" });
    await daily(w);
    await (async () => {
      await db.updateSprint(w.env.ctx.db, "co-1", "sp-real", { start_date: "2026-10-20" });
    })();
    home.current = liveHome;
    at("2026-10-04T08:00:00Z");
    await runDailyJob(w.env, { force: true });
    const sprint = await sprintOf(w);
    expect(sprint.startDate).toBe("2026-10-20");
    expect(sprint.status).toBe("pre_launch");
    expect(rootComments(w, /the plan starts on 2026-10-20/)).toHaveLength(1);
  });

  it("the 14-day notice posts once", async () => {
    const { w, at } = runningWithIssues("enforce");
    await daily(w);
    for (let d = 4; d <= 3 + LAUNCH_NOTICE_DAYS + 3; d += 1) {
      at(`2026-10-${String(d).padStart(2, "0")}T08:00:00Z`);
      await runDailyJob(w.env, { force: true });
    }
    expect(rootComments(w, /^Still not live after 14 days: .*coming soon/)).toHaveLength(1);
    expect(launchOf(await sprintOf(w))?.notifiedAt).toBeTruthy();
    expect(isGateHeld(await sprintOf(w))).toBe(true);
  });

  it("a person resuming it while the site still waits leaves it held; check-site-live reports, and a held sprint is checked once a day", async () => {
    const { w, homeFetches } = runningWithIssues("enforce");
    await setSprintStatus(w.env, "co-1", user, { sprintId: "sp-real", reason: "client asked" }, "paused");
    expect(isGateHeld(await sprintOf(w))).toBe(false);
    const resumed = (await setSprintStatus(w.env, "co-1", user, { sprintId: "sp-real" }, "resume")) as Record<string, unknown>;
    expect(resumed.status).toBe("paused");
    expect(resumed.waitingForLaunch).toBeTruthy();
    expect(isGateHeld(await sprintOf(w))).toBe(true);
    const check = (await HANDLERS["check-site-live"]!(w.env, "co-1", agent, { sprintId: "sp-real" })) as Record<string, unknown>;
    expect(check).toMatchObject({ verdict: "waiting", kind: "marker", held: true, status: "paused" });
    const fetched = homeFetches();
    await runDailyJob(w.env, { force: true }); // checked today already
    expect(homeFetches()).toBe(fetched);
  });

  it("a person pausing a held sprint owns the pause: the gate no longer lifts it when the site goes live", async () => {
    const { w, home, at } = runningWithIssues("enforce");
    await daily(w);
    await setSprintStatus(w.env, "co-1", user, { sprintId: "sp-real", reason: "on hold for the client" }, "paused");
    const sprint = await sprintOf(w);
    expect(sprint.status).toBe("paused");
    expect(isGateHeld(sprint)).toBe(false);
    home.current = liveHome;
    at("2026-10-04T08:00:00Z");
    await runDailyJob(w.env, { force: true });
    expect((await sprintOf(w)).status).toBe("paused");
    expect((await sprintOf(w)).pausedReason).toBe("on hold for the client");
  });
});

describe("the fetch", () => {
  it("a site that never answers is a timeout (the fetcher has none of its own); a rehearsal sprint is never fetched", async () => {
    const { w } = runningWithIssues("enforce");
    const site = vi.fn(() => new Promise<never>(() => undefined));
    w.env.site = site as never;
    const info = await companyInfo(w.env, "co-1");
    const outcome = await checkLaunch(w.env, info, await sprintOf(w), { timeoutMs: 20 });
    expect(outcome).toMatchObject({ checked: true, verdict: "waiting", kind: "timeout", held: true });
    expect(site).toHaveBeenCalledWith(HOME, { maxChars: 200_000 });
    const rehearsal = gateWorld("enforce", { sprints: [sprintFor("rehearsal", { status: "active" })] });
    const skipped = await checkLaunch(rehearsal.w.env, info, (await db.getSprint(rehearsal.w.env.ctx.db, "co-1", "sp-rehearsal"))!);
    expect(skipped).toMatchObject({ checked: false, skipped: "rehearsal", held: false });
    expect(rehearsal.w.siteCalls).toEqual([]);
  });
});

describe("the 20 s deadline (fake timers)", () => {
  it("a fetch that never settles is cut at exactly 20 s, once", async () => {
    vi.useFakeTimers();
    try {
      const { w } = runningWithIssues("enforce");
      const site = vi.fn(() => new Promise<never>(() => undefined));
      w.env.site = site as never;
      const info = await companyInfo(w.env, "co-1");
      let outcome: Awaited<ReturnType<typeof checkLaunch>> | null = null;
      const running = checkLaunch(w.env, info, await sprintOf(w)).then((o) => (outcome = o));
      await vi.advanceTimersByTimeAsync(19_999);
      expect(outcome).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      await running;
      expect(outcome).toMatchObject({ kind: "timeout", verdict: "waiting", held: true });
      expect(site).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("every release branch", () => {
  it("observe: a gate hold is lifted at the next daily run (verdict recorded, no liveAt)", async () => {
    const g = runningWithIssues("enforce");
    await daily(g.w);
    expect(isGateHeld(await sprintOf(g.w))).toBe(true);
    g.setGate("observe");
    g.at("2026-10-04T08:00:00Z");
    await runDailyJob(g.w.env, { force: true });
    const sprint = await sprintOf(g.w);
    expect(sprint.status).toBe("pre_launch");
    expect(launchOf(sprint)).toMatchObject({ verdict: "waiting", pausedByGate: false, checkedOn: "2026-10-04" });
    expect(launchOf(sprint)?.liveAt).toBeUndefined();
    expect(g.issues.get("issue-1")).toMatchObject({ status: "todo", assigneeAgentId: "agent-1" });
    expect(rootComments(g.w, /^The site-live gate is set to observe/)).toHaveLength(1);
  });

  it("a release that stopped half way (liveAt written, still held) is finished without a fetch", async () => {
    const g = gateWorld("enforce", { sprints: [sprintFor("real", { root_issue_id: "root-1", status: "paused", paused_reason: "Waiting for launch: x", verification: { launch: { verdict: "live", liveAt: "2026-10-02T08:00:00Z", pausedByGate: true } } })], tasks: planTasks("sp-real") });
    const outcome = await checkLaunch(g.w.env, await companyInfo(g.w.env, "co-1"), await sprintOf(g.w));
    expect(outcome).toMatchObject({ checked: false, skipped: "live", released: "live", held: false });
    expect((await sprintOf(g.w)).status).toBe("pre_launch");
    expect(g.homeFetches()).toBe(0);
  });
});

describe("mark-site-live", () => {
  it("an agent is refused; a person starts a held sprint and is recorded", async () => {
    const { w } = runningWithIssues("enforce");
    await daily(w);
    await expect(HANDLERS["mark-site-live"]!(w.env, "co-1", agent, { sprintId: "sp-real" })).rejects.toThrow(/Only a person can mark a site live/);
    expect(isGateHeld(await sprintOf(w))).toBe(true);
    const result = (await HANDLERS["mark-site-live"]!(w.env, "co-1", user, { sprintId: "sp-real", note: "Launched on Friday" })) as Record<string, unknown>;
    expect(result).toMatchObject({ released: true, status: "pre_launch" });
    const launch = launchOf(await sprintOf(w))!;
    expect(launch).toMatchObject({ verdict: "live", kind: "override", pausedByGate: false });
    expect(launch.override).toMatchObject({ by: "user-peet", note: "Launched on Friday" });
  });

  // PAR-17088: the person who marks the site live causes the wake that hands the parked task back.
  it("PAR-17088: the wake that hands a parked task back names the person who marked the site live", async () => {
    const { w } = runningWithIssues("enforce");
    await daily(w);
    const before = w.wakeups.length;
    await HANDLERS["mark-site-live"]!(w.env, "co-1", user, { sprintId: "sp-real" });
    const i = w.wakeups.slice(before).indexOf("issue-1");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(w.wakeOptions[before + i]).toMatchObject({ actorUserId: "user-peet" });
  });

  // PAR-17088: an agent run's check that finds the site live causes the wake that hands the parked task back.
  it("PAR-17088: the wake a check-site-live tool call causes names the agent run", async () => {
    const { w, home } = runningWithIssues("enforce");
    await daily(w);
    home.current = liveHome;
    const before = w.wakeups.length;
    await HANDLERS["check-site-live"]!(w.env, "co-1", agent, { sprintId: "sp-real" });
    const i = w.wakeups.slice(before).indexOf("issue-1");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(w.wakeOptions[before + i]).toMatchObject({ actorRunId: "run-1", actorAgentId: "agent-1" });
  });

  it("during a running check: the check's write returns 0 and nothing is parked", async () => {
    const { w, home, issues } = runningWithIssues("enforce");
    // The fetch is slow; a person marks the site live while it runs.
    home.current = async () => {
      await HANDLERS["mark-site-live"]!(w.env, "co-1", user, { sprintId: "sp-real" });
      return waitingHome();
    };
    const info = await companyInfo(w.env, "co-1");
    const outcome = await checkLaunch(w.env, info, await sprintOf(w));
    expect(outcome).toMatchObject({ raced: true, held: false, verdict: "waiting" });
    const sprint = await sprintOf(w);
    expect(sprint.status).toBe("active");
    expect(launchOf(sprint)).toMatchObject({ kind: "override" });
    expect(issues.get("issue-1")).toMatchObject({ status: "todo", assigneeAgentId: "agent-1" });
    expect(rootComments(w, /^Waiting for launch/)).toEqual([]);
  });
});

describe("observe and off", () => {
  it("observe records the verdict and holds nothing", async () => {
    const { w, issues } = runningWithIssues("observe");
    const result = await daily(w);
    expect(result.status).not.toBe("paused");
    const sprint = await sprintOf(w);
    expect(sprint.status).toBe("active");
    expect(launchOf(sprint)).toMatchObject({ verdict: "waiting", kind: "marker", grandfathered: false, pausedByGate: false });
    expect(issues.get("issue-1")).toMatchObject({ status: "todo", assigneeAgentId: "agent-1" });
    expect(rootComments(w, /^Waiting for launch/)).toEqual([]);
    expect(sprintView(sprint, "2026-10-03").launch).toMatchObject({ verdict: "waiting" });
  });

  it("switching to off releases a gate hold at the next daily run, not a person's pause", async () => {
    const held = runningWithIssues("enforce");
    await daily(held.w);
    expect(isGateHeld(await sprintOf(held.w))).toBe(true);
    const person = gateWorld("enforce", { sprints: [sprintFor("real", { root_issue_id: "root-1", status: "paused", paused_reason: "client away", last_daily_on: "2026-10-01" })], tasks: planTasks("sp-real") });
    for (const g of [held, person]) {
      g.setGate("off");
      g.at("2026-10-04T08:00:00Z");
    }
    const fetchedBefore = held.homeFetches();
    await runDailyJob(held.w.env, { force: true });
    await runDailyJob(person.w.env, { force: true });
    const released = await sprintOf(held.w);
    expect(released.status).toBe("pre_launch");
    expect(launchOf(released)).toMatchObject({ pausedByGate: false });
    expect(launchOf(released)?.liveAt).toBeUndefined();
    expect(held.issues.get("issue-1")).toMatchObject({ status: "todo", assigneeAgentId: "agent-1" });
    expect(rootComments(held.w, /^The site-live gate is set to off: the Waiting for launch hold is lifted/)).toHaveLength(1);
    expect(held.homeFetches()).toBe(fetchedBefore); // off fetches nothing
    expect((await sprintOf(person.w)).status).toBe("paused");
    expect((await sprintOf(person.w)).pausedReason).toBe("client away");
  });
});

describe("an established (grandfathered) sprint", () => {
  it("a 503 keeps it running with one Today warning; a title marker still holds it", async () => {
    const down = gateWorld("enforce", { sprints: [sprintFor("real", { root_issue_id: "root-1", status: "active", last_daily_on: "2026-10-02" })], tasks: planTasks("sp-real") }, () => reply(503, page("Maintenance"), {}, `${HOME}/`));
    const result = await daily(down.w);
    expect(result.status).toBe("active");
    expect(result.warnings.filter((x) => x.startsWith("Site-live check:"))).toHaveLength(1);
    const sprint = await sprintOf(down.w);
    expect(sprint.status).toBe("active");
    expect(launchOf(sprint)).toMatchObject({ verdict: "unknown", kind: "status", grandfathered: true });
    expect(taskIssues(down.w).length).toBeGreaterThan(0);

    const marker = gateWorld("enforce", { sprints: [sprintFor("real", { root_issue_id: "root-1", status: "active", last_daily_on: "2026-10-02" })], tasks: planTasks("sp-real") });
    expect((await daily(marker.w)).status).toBe("paused");
    expect(launchOf(await sprintOf(marker.w))).toMatchObject({ verdict: "waiting", grandfathered: true, pausedByGate: true });
  });
});
