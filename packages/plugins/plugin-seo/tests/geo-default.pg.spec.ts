/**
 * PAR-16197 T6: the GEO default for new sprints, on embedded Postgres with all migrations. It is the company's latest
 * `switch_log` row (company scope, no sprint, feature geo); with no row GEO is on. A failed read is off plus a warning, and a
 * company-scope switch writes the log row before the column.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as db from "../src/db.js";
import { NAMESPACE } from "../src/namespace.js";
import { setSwitchTool } from "../src/service/switches.js";
import { seoHost } from "./helpers/seo-host.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const envWith = (database: unknown) => {
  const h = seoHost();
  return { ...h.env, ctx: { ...h.env.ctx, db: database } } as never;
};
const user = { kind: "user", userId: "user-peet" } as never;

describe.skipIf(!available)("GEO default on Postgres", () => {
  let pg: PgHarness;
  let n = 0;
  const log = (companyId: string, enabled: boolean, opts: { sprintId?: string | null; scope?: string; at: string }) =>
    pg.client.query(
      `INSERT INTO ${NAMESPACE}.switch_log (id, company_id, sprint_id, feature, scope, enabled, changed_by, effect, created_at) VALUES ($1, $2, $3, 'geo', $4, $5, 'user-peet', '{}'::jsonb, $6)`,
      [`log-${(n += 1)}`, companyId, opts.sprintId ?? null, opts.scope ?? "company", enabled, opts.at],
    );
  const logRows = async (companyId: string) => (await pg.client.query(`SELECT enabled FROM ${NAMESPACE}.switch_log WHERE company_id = $1 AND feature = 'geo' AND scope = 'company'`, [companyId])).rows as Array<{ enabled: boolean }>;
  const column = async (companyId: string) => (await pg.client.query(`SELECT geo_default FROM ${NAMESPACE}.company_switches WHERE company_id = $1`, [companyId])).rows[0] as { geo_default: boolean } | undefined;

  beforeAll(async () => {
    pg = await startPg();
  }, 60_000);
  afterAll(async () => pg?.stop());
  beforeEach(async () => {
    await pg.client.query(`DELETE FROM ${NAMESPACE}.switch_log`);
    await pg.client.query(`DELETE FROM ${NAMESPACE}.company_switches`);
  });

  it("no row: GEO is on, with no warning", async () => {
    expect(await db.getCompanySwitches(pg.ctx.db, "co-1")).toMatchObject({ geo: true, geoChoiceRecorded: false, warning: null, ga4: false });
  });

  it("on then off: off; then off then on: on (the latest row wins)", async () => {
    await log("co-1", true, { at: "2026-12-01T08:00:00Z" });
    await log("co-1", false, { at: "2026-12-02T08:00:00Z" });
    expect(await db.getCompanySwitches(pg.ctx.db, "co-1")).toMatchObject({ geo: false, geoChoiceRecorded: true });
    await log("co-1", true, { at: "2026-12-03T08:00:00Z" });
    expect(await db.getCompanySwitches(pg.ctx.db, "co-1")).toMatchObject({ geo: true, geoChoiceRecorded: true });
  });

  it("a sprint-scope geo row does not count, and neither does another company's", async () => {
    await log("co-1", false, { at: "2026-12-02T08:00:00Z", scope: "sprint", sprintId: "sp-1" });
    await log("co-2", false, { at: "2026-12-02T09:00:00Z" });
    expect(await db.getCompanySwitches(pg.ctx.db, "co-1")).toMatchObject({ geo: true, geoChoiceRecorded: false });
    expect(await db.getCompanySwitches(pg.ctx.db, "co-2")).toMatchObject({ geo: false });
  });

  it("the read throws: GEO is off for the sprint and the warning says why (no silent empty list)", async () => {
    const failing = { ...pg.ctx.db, query: async (sql: string, params?: unknown[]) => {
      if (/FROM \S*switch_log/.test(sql)) throw new Error("switch_log unavailable");
      return pg.ctx.db.query(sql, params);
    } } as typeof pg.ctx.db;
    const result = await db.getCompanySwitches(failing, "co-1");
    expect(result.geo).toBe(false);
    expect(result.warning).toBe(db.GEO_DEFAULT_UNREADABLE);
  });

  it("an explicit 'on' with no earlier row is still logged, log first, then the column", async () => {
    const env = envWith(pg.ctx.db);
    await setSwitchTool(env, "co-1", user, { scope: "company", feature: "geo", enabled: true });
    expect((await logRows("co-1")).map((r) => r.enabled)).toEqual([true]);
    expect((await column("co-1"))?.geo_default).toBe(true);
  });

  it("the log insert fails: the column is unchanged", async () => {
    await pg.client.query(`INSERT INTO ${NAMESPACE}.company_switches (company_id, geo_default, updated_by) VALUES ('co-1', true, 'seed')`);
    const failing = { ...pg.ctx.db, execute: async (sql: string, params?: unknown[]) => {
      if (/INSERT INTO \S*switch_log/.test(sql)) throw new Error("log insert failed");
      return pg.ctx.db.execute(sql, params);
    } } as typeof pg.ctx.db;
    const env = envWith(failing);
    await expect(setSwitchTool(env, "co-1", user, { scope: "company", feature: "geo", enabled: false })).rejects.toThrow(/log insert failed/);
    expect((await column("co-1"))?.geo_default).toBe(true);
    expect(await logRows("co-1")).toEqual([]);
  });
});
