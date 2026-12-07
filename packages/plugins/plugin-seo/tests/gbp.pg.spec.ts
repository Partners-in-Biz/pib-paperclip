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
import { createEnv, type Actor, type Env } from "../src/service/common.js";
import { gbpCheckTool, recordGbpSnapshotTool } from "../src/service/gbp.js";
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
    for (const t of ["audits", "gbp_snapshots", "sprints"]) await pg.client.query(`DELETE FROM ${NAMESPACE}.${t}`);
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
});
