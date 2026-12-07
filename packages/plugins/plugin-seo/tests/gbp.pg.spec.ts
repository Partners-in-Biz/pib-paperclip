/**
 * PAR-16197 T5a: the Google Business Profile snapshot reads and the two tools on the real tables (all migrations) in an embedded
 * Postgres: the "nearest N days before" query, record-gbp-snapshot and gbp-check kept to their company, and both refused for an
 * agent on a paused sprint. Skipped where embedded Postgres is not available.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as db from "../src/db.js";
import { HANDLERS } from "../src/dispatch.js";
import { heldSprintRefusal } from "../src/held-tools.js";
import { NAMESPACE } from "../src/namespace.js";
import { runCitationsCheck } from "../src/service/checks.js";
import { createEnv, type Actor, type CompanyInfo, type Env } from "../src/service/common.js";
import { gbpCheckTool, recordGbpSnapshotTool, runMonthlyGbp } from "../src/service/gbp.js";
import { resolveNeedsYou } from "../src/service/needs-you.js";
import { PLAN_TEMPLATE_IDS } from "../src/templates/plans.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const SITE = "https://acme.co.za";
const agent: Actor = { kind: "agent", agentId: "agent-1", runId: null, responsibleUserId: null };
const person: Actor = { kind: "user", userId: "user-1" };

describe.skipIf(!available)("Google Business Profile snapshots and checks on Postgres", () => {
  let pg: PgHarness;
  let env: Env;

  beforeAll(async () => {
    pg = await startPg();
    env = createEnv(pg.ctx, { now: () => new Date("2026-12-07T10:00:00Z") });
  }, 60_000);
  afterAll(async () => pg?.stop());
  beforeEach(async () => {
    for (const t of ["needs_you", "audits", "backlinks", "gbp_snapshots", "sprints"]) await pg.client.query(`DELETE FROM ${NAMESPACE}.${t}`);
    await sprint("sp-1", "co-1");
    await sprint("sp-2", "co-2");
    await sprint("sp-p", "co-1", "paused");
  });

  async function sprint(id: string, company: string, status = "active") {
    await pg.client.query(
      `INSERT INTO ${NAMESPACE}.sprints (id, company_id, name, site_url, site_name, start_date, template_version, status, paused_reason) VALUES ($1, $2, 'Acme', $3, 'Acme', '2026-11-01', 5, $4, $5)`,
      [id, company, SITE, status, status === "paused" ? "client away" : null],
    );
  }
  async function snap(company: string, sprintId: string, location: string, on: string, reviews: number | null, extra: Partial<db.GbpSnapshot> = {}) {
    await db.upsertGbpSnapshot(env.ctx.db, {
      id: `${sprintId}-${location}-${on}`,
      companyId: company,
      sprintId,
      location,
      recordedOn: on,
      primaryCategory: null,
      websiteUrl: null,
      rating: null,
      reviewsTotal: reviews,
      unrepliedOver48h: null,
      source: "person",
      recordedBy: "user-1",
      ...extra,
    });
  }
  const openGbp = async (sprintId: string) =>
    (await pg.client.query(`SELECT company_id, finding FROM ${NAMESPACE}.audits WHERE sprint_id = $1 AND category = 'gbp' AND status = 'open' ORDER BY finding`, [sprintId])).rows as Array<{ company_id: string; finding: string }>;

  it("nearest N days before: the closest day strictly before, a tie takes the older, rows without a count and other locations are skipped", async () => {
    await snap("co-1", "sp-1", "main", "2026-08-03", 4);
    await snap("co-1", "sp-1", "main", "2026-10-01", 10);
    await snap("co-1", "sp-1", "main", "2026-10-03", 12);
    await snap("co-1", "sp-1", "main", "2026-10-02", null);
    await snap("co-1", "sp-1", "main", "2026-11-01", 20);
    await snap("co-1", "sp-1", "sandton", "2026-10-02", 99);
    const near = (on: string, days: number, location = "main") => db.nearestGbpSnapshotBefore(env.ctx.db, "co-1", "sp-1", location, on, days).then((s) => s?.recordedOn ?? null);
    expect(await near("2026-11-01", 30)).toBe("2026-10-01");
    expect(await near("2026-11-01", 90)).toBe("2026-08-03");
    expect(await near("2026-11-01", 1)).toBe("2026-10-03");
    expect(await near("2026-08-03", 30)).toBeNull();
    expect(await near("2026-11-01", 30, "sandton")).toBe("2026-10-02");
    // The newest snapshot per location.
    expect((await db.latestGbpSnapshots(env.ctx.db, "co-1", "sp-1")).map((s) => [s.location, s.recordedOn])).toEqual([
      ["main", "2026-11-01"],
      ["sandton", "2026-10-02"],
    ]);
  });

  it("the nearest query and the newest read never cross companies", async () => {
    await snap("co-2", "sp-2", "main", "2026-10-01", 50);
    await snap("co-2", "sp-2", "main", "2026-11-01", 60);
    expect(await db.nearestGbpSnapshotBefore(env.ctx.db, "co-1", "sp-2", "main", "2026-11-01", 30)).toBeNull();
    expect(await db.latestGbpSnapshots(env.ctx.db, "co-1", "sp-2")).toEqual([]);
    expect(await db.listGbpSnapshots(env.ctx.db, "co-1", "sp-2")).toEqual([]);
    expect((await db.nearestGbpSnapshotBefore(env.ctx.db, "co-2", "sp-2", "main", "2026-11-01", 30))?.reviewsTotal).toBe(50);
  });

  it("record-gbp-snapshot writes in its own company only, replaces the same day, and refuses another company's sprint", async () => {
    const r = await HANDLERS["record-gbp-snapshot"]!(env, "co-1", agent, { sprintId: "sp-1", reviewsTotal: 12, rating: 4.6, unrepliedOver48h: 1, primaryCategory: "Lawyer", websiteUrl: `${SITE}/` });
    expect(r).toMatchObject({ sprintId: "sp-1", location: "main", recordedOn: "2026-12-07", source: "agent", saved: true });
    await recordGbpSnapshotTool(env, "co-1", person, { sprintId: "sp-1", reviewsTotal: 13 });
    const rows = await db.listGbpSnapshots(env.ctx.db, "co-1", "sp-1");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ companyId: "co-1", reviewsTotal: 13, rating: null, source: "person", recordedBy: "user-1" });
    // co-2 cannot write into co-1's sprint, and co-1 cannot write into co-2's.
    await expect(recordGbpSnapshotTool(env, "co-2", agent, { sprintId: "sp-1", reviewsTotal: 1 })).rejects.toThrow(/not found in this company/);
    await expect(recordGbpSnapshotTool(env, "co-1", agent, { sprintId: "sp-2", reviewsTotal: 1 })).rejects.toThrow(/not found in this company/);
    expect(await db.listGbpSnapshots(env.ctx.db, "co-2", "sp-2")).toEqual([]);
    // Bad input.
    await expect(recordGbpSnapshotTool(env, "co-1", agent, { sprintId: "sp-1" })).rejects.toThrow(/at least one/);
    await expect(recordGbpSnapshotTool(env, "co-1", agent, { sprintId: "sp-1", reviewsTotal: 1, recordedOn: "2026-12-08" })).rejects.toThrow(/future/);
    await expect(recordGbpSnapshotTool(env, "co-1", agent, { sprintId: "sp-1", rating: 6 })).rejects.toThrow();
  });

  it("gbp-check writes gbp findings for its own company only and resolves the fixed ones on the next run", async () => {
    await snap("co-1", "sp-1", "main", "2026-11-01", 10, { primaryCategory: "Lawyer", websiteUrl: `${SITE}/`, unrepliedOver48h: 2 });
    await snap("co-1", "sp-1", "sandton", "2026-11-01", 5, { primaryCategory: "Divorce lawyer", websiteUrl: `${SITE}/sandton` });
    await snap("co-2", "sp-2", "main", "2026-11-01", 10, { primaryCategory: "Store" });
    const r = await HANDLERS["gbp-check"]!(env, "co-1", agent, { sprintId: "sp-1", services: ["Family law"] });
    expect(r).toMatchObject({ multiLocation: true, recorded: 3 });
    const mine = await openGbp("sp-1");
    expect(mine.map((f) => f.company_id)).toEqual(["co-1", "co-1", "co-1"]);
    expect(mine.map((f) => f.finding).join("\n")).toMatch(/GBP "main": The primary category "Lawyer" is generic.*"Family law"/);
    expect(mine.map((f) => f.finding).join("\n")).toMatch(/GBP "main": The profile links to the home page/);
    expect(mine.map((f) => f.finding).join("\n")).toMatch(/GBP "main": 2 reviews have waited/);
    // Nothing was written for the other company's sprint, and co-1 cannot check co-2's sprint.
    expect(await openGbp("sp-2")).toEqual([]);
    await expect(gbpCheckTool(env, "co-1", { sprintId: "sp-2" })).rejects.toThrow(/not found in this company/);
    await expect(gbpCheckTool(env, "co-2", { sprintId: "sp-1" })).rejects.toThrow(/not found in this company/);
    // co-2's own run sees only its own snapshot.
    const theirs = await gbpCheckTool(env, "co-2", { sprintId: "sp-2" });
    expect((theirs.locations as Array<{ location: string }>).map((l) => l.location)).toEqual(["main"]);
    expect((await openGbp("sp-2")).map((f) => f.company_id)).toEqual(["co-2"]);
    expect(await openGbp("sp-1")).toHaveLength(3);
    // Fixed: a new snapshot with a specific category, a location page and no waiting reviews resolves co-1's findings.
    await snap("co-1", "sp-1", "main", "2026-12-01", 16, { primaryCategory: "Family law attorney", websiteUrl: `${SITE}/pretoria`, unrepliedOver48h: 0 });
    const again = await gbpCheckTool(env, "co-1", { sprintId: "sp-1" });
    expect(again).toMatchObject({ recorded: 0, resolved: 3 });
    expect(await openGbp("sp-1")).toEqual([]);
    expect(await openGbp("sp-2")).toHaveLength(1);
    // Velocity from the real nearest query: 30 days before 2026-12-01 is the 2026-11-01 count.
    const main = (again.locations as Array<{ location: string; velocity: Record<string, unknown> }>).find((l) => l.location === "main")!;
    expect(main.velocity["30d"]).toMatchObject({ enough: true, gained: 6, fromOn: "2026-11-01" });
    expect(main.velocity["90d"]).toMatchObject({ enough: false });
  });

  it("a newer snapshot with only the review count leaves the category, reply and website findings open", async () => {
    await snap("co-1", "sp-1", "main", "2026-11-01", 10, { primaryCategory: "Lawyer", websiteUrl: `${SITE}/`, unrepliedOver48h: 2, rating: 4.1 });
    await snap("co-1", "sp-1", "sandton", "2026-11-01", 5, { primaryCategory: "Divorce lawyer", websiteUrl: `${SITE}/sandton` });
    expect(await gbpCheckTool(env, "co-1", { sprintId: "sp-1" })).toMatchObject({ recorded: 3 });
    await recordGbpSnapshotTool(env, "co-1", agent, { sprintId: "sp-1", location: "  Main ", recordedOn: "2026-12-01", reviewsTotal: 16 });
    // The newest day and count come from the newest row; each fact is the last one recorded.
    const main = (await db.latestGbpSnapshots(env.ctx.db, "co-1", "sp-1")).find((s) => s.location === "main")!;
    expect(main).toMatchObject({ recordedOn: "2026-12-01", reviewsTotal: 16, primaryCategory: "Lawyer", websiteUrl: `${SITE}/`, unrepliedOver48h: 2, rating: 4.1 });
    const again = await gbpCheckTool(env, "co-1", { sprintId: "sp-1" });
    expect(again).toMatchObject({ resolved: 0 });
    expect(await openGbp("sp-1")).toHaveLength(3);
    // A later 0 is a recorded value: the reply finding resolves, the others stay.
    await recordGbpSnapshotTool(env, "co-1", agent, { sprintId: "sp-1", recordedOn: "2026-12-02", unrepliedOver48h: 0 });
    expect(await gbpCheckTool(env, "co-1", { sprintId: "sp-1" })).toMatchObject({ resolved: 1 });
    expect((await openGbp("sp-1")).map((f) => f.finding).join("\n")).not.toMatch(/waited/);
    expect(await openGbp("sp-1")).toHaveLength(2);
    // Another company's facts never fill in ours.
    await snap("co-2", "sp-1", "main", "2026-12-03", null, { primaryCategory: "Family law attorney" });
    expect((await db.latestGbpSnapshots(env.ctx.db, "co-1", "sp-1")).find((s) => s.location === "main")!.primaryCategory).toBe("Lawyer");
  });

  it("gbp-check with nothing recorded asks for the numbers", async () => {
    const r = await gbpCheckTool(env, "co-1", { sprintId: "sp-1" });
    expect(r.locations).toEqual([]);
    expect((await openGbp("sp-1")).map((f) => f.finding)).toEqual([expect.stringMatching(/^No Google Business Profile numbers are recorded/)]);
  });

  it("both tools are refused for an agent on a paused sprint and run on an active one", async () => {
    for (const tool of ["record-gbp-snapshot", "gbp-check"]) {
      expect(await heldSprintRefusal(env, "co-1", tool, { sprintId: "sp-p" }), tool).toBe("This sprint is paused (client away). Nothing runs until it is resumed.");
      expect(await heldSprintRefusal(env, "co-1", tool, { sprintId: "sp-1" }), tool).toBeNull();
      // Another company's id resolves to no sprint here, so nothing is held, and the tool itself refuses it.
      expect(await heldSprintRefusal(env, "co-2", tool, { sprintId: "sp-p" }), tool).toBeNull();
    }
    await pg.client.query(`UPDATE ${NAMESPACE}.sprints SET status = 'archived' WHERE id = 'sp-p'`);
    expect(await heldSprintRefusal(env, "co-1", "gbp-check", { sprintId: "sp-p" })).toBe("This sprint is archived. Nothing runs until it is resumed.");
    await expect(recordGbpSnapshotTool(env, "co-1", person, { sprintId: "sp-p", reviewsTotal: 1 })).rejects.toThrow(/archived/);
  });

  // ---- PAR-16197 T5b: the monthly lines and the citation count ----

  const infoOn = (today: string) => ({ companyId: "co-1", today, timezone: "UTC", hour: 9, prefix: null, loaded: { config: { timezone: "UTC" } } }) as unknown as CompanyInfo;
  const sprintRow = async (id = "sp-1") => (await db.getSprint(env.ctx.db, "co-1", id))!;
  /** The sprint becomes a seeded local-plan sprint (the v5 plan with a Google Business Profile). */
  const seeded = async (id = "sp-1") => {
    await pg.client.query(`UPDATE ${NAMESPACE}.sprints SET template_id = $2, seeded_at = now() WHERE id = $1`, [id, PLAN_TEMPLATE_IDS.local]);
    return sprintRow(id);
  };
  const lines = async (sprintId = "sp-1") =>
    (await db.recentNeedsYouDigests(env.ctx.db, "co-1", sprintId, 26)).flatMap((d) => d.items.filter((i) => i.key.startsWith("gbp-")).map((i) => ({ week: d.weekStart, key: i.key, title: i.title, why: i.why, status: i.status, copy: i.copy ?? null })));
  const keys = async (sprintId = "sp-1") => [...new Set((await lines(sprintId)).map((l) => l.key))].sort();

  it("one run per sprint per month: a second run, a done line and the next weeks of the same month raise nothing; the next month raises again", async () => {
    const sprint = await seeded();
    await snap("co-1", "sp-1", "main", "2026-11-01", 10); // 36 days old on 2026-12-07: both lines are due
    expect(await runMonthlyGbp(env, infoOn("2026-12-07"), sprint)).toEqual({ applies: true, added: ["gbp-record:2026-12", "gbp-reviews:2026-12"] });
    expect(await runMonthlyGbp(env, infoOn("2026-12-07"), sprint)).toEqual({ applies: true, added: [] });
    expect(await runMonthlyGbp(env, infoOn("2026-12-08"), sprint)).toEqual({ applies: true, added: [] });
    // A person says the review line is done. The next week's digest carries only open lines, so the done one is gone from it:
    // the month is still remembered from the earlier digest.
    expect((await resolveNeedsYou(env, infoOn("2026-12-07"), sprint, "gbp-reviews:2026-12", "user-1")).resolved).toBe(true);
    expect(await runMonthlyGbp(env, infoOn("2026-12-14"), sprint)).toEqual({ applies: true, added: [] });
    expect(await runMonthlyGbp(env, infoOn("2026-12-28"), sprint)).toEqual({ applies: true, added: [] });
    expect(await keys()).toEqual(["gbp-record:2026-12", "gbp-reviews:2026-12"]);
    expect((await lines()).filter((l) => l.key === "gbp-reviews:2026-12").map((l) => [l.week, l.status])).toEqual([["2026-12-07", "done"]]); // only in its own week, done
    // The next month is a new key: both lines again, and the old month's open record line is over by itself.
    expect(await runMonthlyGbp(env, infoOn("2027-01-04"), sprint)).toEqual({ applies: true, added: ["gbp-record:2027-01", "gbp-reviews:2027-01"] });
    expect(await keys()).toEqual(["gbp-record:2026-12", "gbp-record:2027-01", "gbp-reviews:2026-12", "gbp-reviews:2027-01"]);
  });

  it("a v4 sprint, a v5 software or ecommerce sprint and an unknown plan get no line; the local and professional plans do; an unseeded or paused sprint gets none", async () => {
    await pg.client.query(`UPDATE ${NAMESPACE}.sprints SET template_version = 4 WHERE id = 'sp-1'`);
    expect(await runMonthlyGbp(env, infoOn("2026-12-07"), await seeded())).toEqual({ applies: false, added: [] });
    // Every plan is template version 5: the version alone does not decide, the plan does.
    for (const templateId of [PLAN_TEMPLATE_IDS.saas, PLAN_TEMPLATE_IDS.ecommerce, "not-a-plan"]) {
      await pg.client.query(`UPDATE ${NAMESPACE}.sprints SET template_version = 5, template_id = $1, seeded_at = now() WHERE id = 'sp-1'`, [templateId]);
      expect(await runMonthlyGbp(env, infoOn("2026-12-07"), await sprintRow()), templateId).toEqual({ applies: false, added: [] });
    }
    await pg.client.query(`UPDATE ${NAMESPACE}.sprints SET template_id = $1, seeded_at = NULL WHERE id = 'sp-1'`, [PLAN_TEMPLATE_IDS.local]);
    expect(await runMonthlyGbp(env, infoOn("2026-12-07"), await sprintRow())).toEqual({ applies: false, added: [] });
    expect((await runMonthlyGbp(env, infoOn("2026-12-07"), await seeded("sp-p"))).applies).toBe(false);
    expect(await lines("sp-1")).toEqual([]);
    expect(await lines("sp-p")).toEqual([]);
    // Controls: the local and the professional plan both get the record line.
    for (const templateId of [PLAN_TEMPLATE_IDS.local, PLAN_TEMPLATE_IDS.professional]) {
      await pg.client.query(`DELETE FROM ${NAMESPACE}.needs_you`);
      await pg.client.query(`UPDATE ${NAMESPACE}.sprints SET template_id = $1, seeded_at = now() WHERE id = 'sp-1'`, [templateId]);
      expect(await runMonthlyGbp(env, infoOn("2026-12-07"), await sprintRow()), templateId).toEqual({ applies: true, added: ["gbp-record:2026-12"] });
    }
  });

  it("the record line shows when there is no snapshot, or the newest is 30 days old; not when it is newer", async () => {
    const sprint = await seeded();
    await snap("co-1", "sp-1", "main", "2026-11-09", 10); // 28 days before 2026-12-07
    expect((await runMonthlyGbp(env, infoOn("2026-12-07"), sprint)).added).toEqual(["gbp-reviews:2026-12"]);
    await pg.client.query(`DELETE FROM ${NAMESPACE}.needs_you`);
    await pg.client.query(`DELETE FROM ${NAMESPACE}.gbp_snapshots`);
    await snap("co-1", "sp-1", "main", "2026-11-07", 11); // 30 days: the line is due
    expect((await runMonthlyGbp(env, infoOn("2026-12-07"), sprint)).added).toEqual(["gbp-record:2026-12", "gbp-reviews:2026-12"]);
    // Another company's snapshot never counts for this sprint.
    await pg.client.query(`DELETE FROM ${NAMESPACE}.needs_you`);
    await pg.client.query(`DELETE FROM ${NAMESPACE}.gbp_snapshots`);
    await snap("co-2", "sp-1", "main", "2026-12-06", 99);
    expect((await runMonthlyGbp(env, infoOn("2026-12-07"), sprint)).added).toEqual(["gbp-record:2026-12"]);
  });

  it("the review line names the location with the fewest new reviews in 30 days, shows the 90-day number once it exists, and sends nothing", async () => {
    const sprint = await seeded();
    await snap("co-1", "sp-1", "main", "2026-09-03", 100);
    await snap("co-1", "sp-1", "main", "2026-11-06", 120);
    await snap("co-1", "sp-1", "main", "2026-12-06", 130);
    await snap("co-1", "sp-1", "sandton", "2026-09-03", 30);
    await snap("co-1", "sp-1", "sandton", "2026-11-06", 40);
    await snap("co-1", "sp-1", "sandton", "2026-12-06", 41);
    await runMonthlyGbp(env, infoOn("2026-12-07"), sprint);
    const review = (await lines()).find((l) => l.key === "gbp-reviews:2026-12")!;
    expect(review.title).toBe("Ask for Google reviews this month: sandton");
    expect(review.why).toContain('"sandton" gained 1 new review in the last 30 days (the fewest of 2 locations)');
    expect(review.why).toContain("Over 90 days: 11 new reviews.");
    expect(review.copy).toBeNull();
    expect((await lines()).some((l) => l.key === "gbp-record:2026-12")).toBe(false); // snapshots are 1 day old
  });

  it("under 25 days of history it ranks by lowest reviews_total, then lowest rating, and shows no 90-day number", async () => {
    const sprint = await seeded();
    await snap("co-1", "sp-1", "main", "2026-12-01", 50, { rating: 4.9 });
    await snap("co-1", "sp-1", "sandton", "2026-12-01", 8, { rating: 4.7 });
    await snap("co-1", "sp-1", "pretoria", "2026-12-01", 8, { rating: 4.2 });
    await snap("co-1", "sp-1", "pretoria", "2026-11-20", 7); // 11 days of history: not enough for a 30-day velocity
    await runMonthlyGbp(env, infoOn("2026-12-07"), sprint);
    const review = (await lines()).find((l) => l.key === "gbp-reviews:2026-12")!;
    expect(review.title).toBe("Ask for Google reviews this month: pretoria");
    expect(review.why).toContain("not yet 25 days of review history");
    expect(review.why).toContain("It has 8 reviews, rating 4.2");
    expect(review.why).not.toContain("90 days");
  });

  it("the live citation count is this sprint's live directory and citation backlinks only", async () => {
    const add = (id: string, sprintId: string, company: string, type: string, status: string) =>
      pg.client.query(`INSERT INTO ${NAMESPACE}.backlinks (id, company_id, sprint_id, source, domain, type, status) VALUES ($1, $2, $3, 's', $1 || '.co.za', $4, $5)`, [id, company, sprintId, type, status]);
    await add("a", "sp-1", "co-1", "directory", "live");
    await add("b", "sp-1", "co-1", "citation", "live");
    await add("c", "sp-1", "co-1", "citation", "submitted");
    await add("d", "sp-1", "co-1", "directory", "not_started");
    await add("e", "sp-1", "co-1", "guest_post", "live");
    await add("f", "sp-2", "co-2", "directory", "live");
    expect(await db.countLiveCitations(env.ctx.db, "co-1", "sp-1")).toBe(2);
    expect(await db.countLiveCitations(env.ctx.db, "co-2", "sp-1")).toBe(0); // company-scoped
    expect(await db.countLiveCitations(env.ctx.db, "co-2", "sp-2")).toBe(1);
  });

  it("the citations finding: below 80 from week 9 on v5, resolved at 80, nothing before week 9 or on a v4 sprint", async () => {
    const openCitations = async (sprintId = "sp-1") =>
      (await pg.client.query(`SELECT finding, company_id FROM ${NAMESPACE}.audits WHERE sprint_id = $1 AND category = 'citations' AND status = 'open'`, [sprintId])).rows as Array<{ finding: string; company_id: string }>;
    const live = (n: number) =>
      pg.client.query(`INSERT INTO ${NAMESPACE}.backlinks (id, company_id, sprint_id, source, domain, type, status) SELECT 'l' || g, 'co-1', 'sp-1', 's', 'd' || g || '.co.za', 'directory', 'live' FROM generate_series(1, $1::int) g`, [n]);
    await live(3);
    const sprint = await sprintRow();
    expect(await runCitationsCheck(env, sprint, 8)).toEqual({ applies: false, live: 0, finding: null });
    expect(await openCitations()).toEqual([]);
    const at9 = await runCitationsCheck(env, sprint, 9);
    expect(at9).toMatchObject({ applies: true, live: 3 });
    expect((await openCitations()).map((f) => [f.company_id, f.finding])).toEqual([["co-1", expect.stringMatching(/^3 of 80 citation and directory listings are live/)]]);
    // The count moves: the finding text follows it (one open finding, the old text resolved).
    await pg.client.query(`UPDATE ${NAMESPACE}.backlinks SET status = 'not_started' WHERE id = 'l1'`);
    await runCitationsCheck(env, sprint, 10);
    expect((await openCitations()).map((f) => f.finding)).toEqual([expect.stringMatching(/^2 of 80/)]);
    // At the target it resolves.
    await pg.client.query(`DELETE FROM ${NAMESPACE}.backlinks`);
    await live(80);
    expect(await runCitationsCheck(env, sprint, 13)).toMatchObject({ applies: true, live: 80, finding: null });
    expect(await openCitations()).toEqual([]);
    // A v4 sprint gets nothing, however few it has.
    await pg.client.query(`DELETE FROM ${NAMESPACE}.backlinks`);
    await pg.client.query(`UPDATE ${NAMESPACE}.sprints SET template_version = 4 WHERE id = 'sp-1'`);
    expect(await runCitationsCheck(env, await sprintRow(), 13)).toEqual({ applies: false, live: 0, finding: null });
    expect(await openCitations()).toEqual([]);
  });
});
