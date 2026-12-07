/**
 * PAR-16197 T1: migration 034 on embedded Postgres with every migration applied. It adds link_crawls, link_key_edges and
 * gbp_snapshots (company-scoped, cascading from sprints) and widens the switch_log feature CHECK to all six extras. The
 * 0.56.1 statements (insertSwitchLog, upsertFinding) still run on the new schema, so a rollback to the old code is safe.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as db from "../src/db.js";
import { SWITCH_FEATURES } from "../src/engine/switches.js";
import { NAMESPACE } from "../src/namespace.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const MIGRATION = readFileSync(join(fileURLToPath(new URL(".", import.meta.url)), "../migrations/034_seo.sql"), "utf8");

// The statements as plugin-seo 0.56.1 sent them (src/db.ts at 81683b9189), so the old code keeps working after rollback.
const SWITCH_LOG_0561 = `INSERT INTO ${NAMESPACE}.switch_log (id, company_id, sprint_id, feature, scope, enabled, changed_by, effect) VALUES ($1, $2, $3, $4, $5, $6::boolean, $7, $8::jsonb)`;
const UPSERT_FINDING_0561 = `INSERT INTO ${NAMESPACE}.audits (id, company_id, sprint_id, finding, severity, category, url, source, snapshot_id, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'open')
     ON CONFLICT (sprint_id, category, url, finding) WHERE status = 'open' AND source IS NOT NULL
     DO UPDATE SET severity = EXCLUDED.severity, updated_at = now()`;

describe("migration 034 text", () => {
  it("is additive: no table drop, truncate or delete", () => {
    const code = MIGRATION.replace(/--.*$/gm, "");
    expect(code).not.toMatch(/^\s*(DROP|TRUNCATE)\b/im);
    expect(code).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(code).not.toMatch(/\bDROP\s+(TABLE|COLUMN)\b/i);
  });

  it("allows every switch feature the code knows", () => {
    for (const feature of SWITCH_FEATURES) expect(MIGRATION).toContain(`'${feature}'`);
  });
});

const available = await embeddedAvailable();

describe.skipIf(!available)("migration 034 on Postgres", () => {
  let pg: PgHarness;
  const q = async <T>(sql: string, params: unknown[] = []) => (await pg.client.query(sql, params)).rows as T[];
  const sprint = (id: string, companyId: string) =>
    pg.client.query(`INSERT INTO ${NAMESPACE}.sprints (id, company_id, name, site_url, site_name, start_date) VALUES ($1, $2, 'Sprint', 'https://example.test', 'Sprint', '2026-11-01')`, [id, companyId]);

  beforeAll(async () => {
    pg = await startPg();
  }, 60_000);
  afterAll(async () => pg?.stop());
  beforeEach(async () => {
    await pg.client.query(`DELETE FROM ${NAMESPACE}.switch_log`);
    await pg.client.query(`DELETE FROM ${NAMESPACE}.audits`);
    await pg.client.query(`DELETE FROM ${NAMESPACE}.sprints`);
  });

  it("the 0.56.1 insertSwitchLog statement logs every feature, geoWeekly included", async () => {
    await sprint("sp-1", "co-1");
    for (const [i, feature] of SWITCH_FEATURES.entries()) {
      await pg.ctx.db.execute(SWITCH_LOG_0561, [`log-${i}`, "co-1", "sp-1", feature, "sprint", true, "user-peet", "{}"]);
    }
    const rows = await q<{ feature: string }>(`SELECT feature FROM ${NAMESPACE}.switch_log WHERE company_id = 'co-1' ORDER BY id`);
    expect(rows.map((r) => r.feature)).toEqual([...SWITCH_FEATURES]);
  });

  it("insertSwitchLog writes a geoWeekly company row, and an unknown feature is still refused", async () => {
    await db.insertSwitchLog(pg.ctx.db, { id: "log-gw", companyId: "co-1", sprintId: null, feature: "geoWeekly", scope: "company", enabled: true, changedBy: "user-peet", effect: {} });
    expect(await q(`SELECT feature, scope FROM ${NAMESPACE}.switch_log WHERE id = 'log-gw'`)).toEqual([{ feature: "geoWeekly", scope: "company" }]);
    await expect(
      pg.ctx.db.execute(SWITCH_LOG_0561, ["log-bad", "co-1", null, "nope", "company", true, "user-peet", "{}"]),
    ).rejects.toThrow(/switch_log_feature_check/);
  });

  it("the 0.56.1 upsertFinding statement inserts, then refreshes the open finding", async () => {
    await sprint("sp-1", "co-1");
    const args = (id: string, severity: string) => [id, "co-1", "sp-1", "Page has 1 inbound link", severity, "links-key", "https://example.test/a", "internal-link-audit-key", null];
    await pg.ctx.db.execute(UPSERT_FINDING_0561, args("f-1", "medium"));
    await pg.ctx.db.execute(UPSERT_FINDING_0561, args("f-2", "high"));
    expect(await q(`SELECT id, severity, status FROM ${NAMESPACE}.audits WHERE sprint_id = 'sp-1'`)).toEqual([{ id: "f-1", severity: "high", status: "open" }]);
  });

  it("deleting a sprint deletes its crawls, their edges and its GBP snapshots, and nothing of another sprint", async () => {
    await sprint("sp-1", "co-1");
    await sprint("sp-2", "co-2");
    for (const [sp, co] of [["sp-1", "co-1"], ["sp-2", "co-2"]] as const) {
      await db.insertLinkCrawl(pg.ctx.db, { id: `cr-${sp}`, companyId: co, sprintId: sp, crawlList: ["https://example.test/"], keyPages: ["https://example.test/a"] });
      await db.addLinkKeyEdges(pg.ctx.db, co, `cr-${sp}`, [{ targetUrl: "https://example.test/a", sourceUrl: "https://example.test/" }]);
      await db.upsertGbpSnapshot(pg.ctx.db, { id: `g-${sp}`, companyId: co, sprintId: sp, location: "Cape Town", recordedOn: "2026-12-01", primaryCategory: "Plumber", websiteUrl: null, rating: 4.6, reviewsTotal: 40, unrepliedOver48h: 0, source: "person", recordedBy: "user-peet" });
    }
    await pg.client.query(`DELETE FROM ${NAMESPACE}.sprints WHERE id = 'sp-1'`);
    const count = async (table: string) => (await q<{ company_id: string }>(`SELECT company_id FROM ${NAMESPACE}.${table}`)).map((r) => r.company_id);
    expect(await count("link_crawls")).toEqual(["co-2"]);
    expect(await count("link_key_edges")).toEqual(["co-2"]);
    expect(await count("gbp_snapshots")).toEqual(["co-2"]);
  });

  it("a replayed slice adds no edge twice, self-links are dropped, and another company cannot write to the crawl", async () => {
    await sprint("sp-1", "co-1");
    await db.insertLinkCrawl(pg.ctx.db, { id: "cr-1", companyId: "co-1", sprintId: "sp-1", crawlList: ["https://example.test/", "https://example.test/b"], keyPages: ["https://example.test/a"] });
    const slice = [
      { targetUrl: "https://example.test/a", sourceUrl: "https://example.test/" },
      { targetUrl: "https://example.test/a", sourceUrl: "https://example.test/a" },
      { targetUrl: "https://example.test/a", sourceUrl: "https://example.test/b" },
    ];
    expect(await db.addLinkKeyEdges(pg.ctx.db, "co-1", "cr-1", slice)).toBe(2);
    expect(await db.addLinkKeyEdges(pg.ctx.db, "co-1", "cr-1", slice)).toBe(0);
    expect(await db.addLinkKeyEdges(pg.ctx.db, "co-2", "cr-1", [{ targetUrl: "https://example.test/a", sourceUrl: "https://example.test/c" }])).toBe(0);
    expect(await q(`SELECT count(*)::int AS n FROM ${NAMESPACE}.link_key_edges`)).toEqual([{ n: 2 }]);
    expect(await db.getLinkCrawl(pg.ctx.db, "co-2", "cr-1")).toBeNull();
  });

  it("a crawl with a skipped slice finishes incomplete; a clean one finishes complete", async () => {
    await sprint("sp-1", "co-1");
    const pinned = { companyId: "co-1", sprintId: "sp-1", crawlList: ["https://example.test/"], keyPages: [] };
    await db.insertLinkCrawl(pg.ctx.db, { id: "cr-skip", ...pinned });
    await db.insertLinkCrawl(pg.ctx.db, { id: "cr-ok", ...pinned });
    expect(await db.getLinkCrawl(pg.ctx.db, "co-1", "cr-ok")).toMatchObject({ hadSkip: false, complete: null, completedAt: null, crawlList: ["https://example.test/"] });
    await db.markLinkCrawlSkipped(pg.ctx.db, "co-1", "cr-skip");
    expect(await db.finishLinkCrawl(pg.ctx.db, "co-1", "cr-skip")).toMatchObject({ hadSkip: true, complete: false });
    const ok = await db.finishLinkCrawl(pg.ctx.db, "co-1", "cr-ok");
    expect(ok).toMatchObject({ hadSkip: false, complete: true });
    expect(ok?.completedAt).not.toBeNull();
  });

  it("one GBP snapshot per sprint, location and day; it stores business facts only", async () => {
    await sprint("sp-1", "co-1");
    const base = { companyId: "co-1", sprintId: "sp-1", location: "Cape Town", recordedOn: "2026-12-01", primaryCategory: "Plumber", websiteUrl: "https://example.test/cape-town", rating: 4.5, reviewsTotal: 40, unrepliedOver48h: 2, source: "agent" as const, recordedBy: "agent-1" };
    expect(await db.upsertGbpSnapshot(pg.ctx.db, { id: "g-1", ...base })).toBe(1);
    expect(await db.upsertGbpSnapshot(pg.ctx.db, { id: "g-2", ...base, reviewsTotal: 42, source: "client" })).toBe(1);
    await db.upsertGbpSnapshot(pg.ctx.db, { id: "g-3", ...base, recordedOn: "2026-11-01", reviewsTotal: 30 });
    const list = await db.listGbpSnapshots(pg.ctx.db, "co-1", "sp-1");
    expect(list.map((r) => [r.id, r.recordedOn, r.reviewsTotal, r.source])).toEqual([["g-1", "2026-12-01", 42, "client"], ["g-3", "2026-11-01", 30, "agent"]]);
    expect(await db.listGbpSnapshots(pg.ctx.db, "co-2", "sp-1")).toEqual([]);

    await expect(pg.client.query(`INSERT INTO ${NAMESPACE}.gbp_snapshots (id, company_id, sprint_id, location, recorded_on, source) VALUES ('g-x', 'co-1', 'sp-1', 'x', '2026-12-02', 'scraper')`)).rejects.toThrow(/gbp_snapshots_source_check/);

    const columns = (await q<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'gbp_snapshots'`, [NAMESPACE])).map((c) => c.column_name);
    expect(columns.filter((c) => /review(er)?_(name|text)|author|comment|body/.test(c))).toEqual([]);
  });

  it("every new index leads with company_id", async () => {
    const rows = await q<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename IN ('link_crawls', 'link_key_edges', 'gbp_snapshots') AND indexname NOT LIKE '%_pkey' AND indexname <> 'gbp_snapshots_day'`,
      [NAMESPACE],
    );
    expect(rows.map((r) => r.indexname).sort()).toEqual(["gbp_snapshots_sprint", "link_crawls_sprint", "link_key_edges_company"]);
    for (const r of rows) expect(r.indexdef).toMatch(/\(company_id, /);
  });
});
