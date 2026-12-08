/**
 * PAR-16197 T2a: the crawl gate on the real `audits` table (all migrations) in an embedded Postgres. The daily probe's
 * write and resolve, the open-gate read with its 48 h age limit, isolation from another sprint and another company, and
 * resolve-finding refusing the gate's own source. Skipped where embedded Postgres is not available.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SafeFetchResult } from "@partnersinbiz/pib-plugin-kit";
import * as db from "../src/db.js";
import { NAMESPACE } from "../src/namespace.js";
import { runCrawlGateProbe } from "../src/service/checks.js";
import { createEnv, type Env } from "../src/service/common.js";
import { crawlHoldReason } from "../src/service/crawl-hold.js";
import { resolveFindingTool } from "../src/service/data.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const A = `${NAMESPACE}.audits`;
const SITE = "https://acme.co.za";
const BLOCKED = "robots.txt blocks Googlebot from the whole site (Disallow: /)";

const reply = (status: number, text = "", url = ""): SafeFetchResult => ({ status, url, redirects: [], headers: {}, text, ms: 1 });

describe.skipIf(!available)("crawl gate on Postgres", () => {
  let pg: PgHarness;
  let env: Env;
  /** What the site answers: robots.txt text, or an Error for our own fetch failing. */
  let robots: string | Error;

  beforeAll(async () => {
    pg = await startPg();
    env = createEnv(pg.ctx, {
      site: (async (url: string) => {
        if (url.endsWith("/robots.txt")) {
          if (robots instanceof Error) throw robots;
          return reply(200, robots, url);
        }
        return reply(200, "<html><head><title>Acme</title></head><body><h1>Acme</h1></body></html>", `${SITE}/`);
      }) as never,
    });
  }, 60_000);
  afterAll(async () => pg?.stop());
  beforeEach(async () => {
    robots = "User-agent: *\nAllow: /\n";
    for (const t of ["audits", "sprints"]) await pg.client.query(`DELETE FROM ${NAMESPACE}.${t}`);
    await sprint("sp-1", "co-1", 5);
    await sprint("sp-2", "co-1", 5);
    await sprint("sp-3", "co-2", 5);
    await sprint("sp-4", "co-1", 4);
  });

  async function sprint(id: string, company: string, version: number) {
    await pg.client.query(
      `INSERT INTO ${NAMESPACE}.sprints (id, company_id, name, site_url, site_name, start_date, template_version, status) VALUES ($1, $2, 'Acme', $3, 'Acme', '2026-11-01', $4, 'active')`,
      [id, company, SITE, version],
    );
  }
  /** One gate finding written as the probe writes it, `ageHours` since its last refresh. */
  async function gate(id: string, o: { company?: string; sprint?: string; ageHours?: number; source?: string; status?: string; finding?: string } = {}) {
    await pg.client.query(
      `INSERT INTO ${A} (id, company_id, sprint_id, finding, severity, category, url, source, status, updated_at) VALUES ($1, $2, $3, $4, 'critical', 'crawl-gate', $5, $6, $7, now() - ($8 || ' hours')::interval)`,
      [id, o.company ?? "co-1", o.sprint ?? "sp-1", o.finding ?? BLOCKED, `${SITE}/`, o.source ?? "crawl-gate", o.status ?? "open", String(o.ageHours ?? 1)],
    );
  }
  const sp = async (id: string, company = "co-1") => (await db.getSprint(env.ctx.db, company, id))!;
  const rows = async () => (await pg.client.query(`SELECT id, sprint_id, finding, source, status FROM ${A} ORDER BY created_at, id`)).rows as Array<Record<string, string>>;

  it("reads an open gate finding refreshed within 48 h, and not one 72 h old", async () => {
    await gate("f-1", { ageHours: 47 });
    expect(await crawlHoldReason(env, await sp("sp-1"))).toBe(BLOCKED);
    await pg.client.query(`UPDATE ${A} SET updated_at = now() - interval '72 hours' WHERE id = 'f-1'`);
    expect(await crawlHoldReason(env, await sp("sp-1"))).toBeNull();
  });

  it("only the gate's own open finding counts: a resolved one, or one from another source, does not", async () => {
    await gate("f-1", { status: "resolved" });
    await gate("f-2", { source: "agent" });
    expect(await crawlHoldReason(env, await sp("sp-1"))).toBeNull();
  });

  it("another sprint's or another company's gate finding does not hold; a v4 sprint is never held", async () => {
    await gate("f-1", { sprint: "sp-2" });
    await gate("f-2", { company: "co-2", sprint: "sp-3" });
    await gate("f-3", { sprint: "sp-4" });
    expect(await crawlHoldReason(env, await sp("sp-1"))).toBeNull();
    expect(await crawlHoldReason(env, await sp("sp-2"))).toBe(BLOCKED);
    expect(await crawlHoldReason(env, await sp("sp-3", "co-2"))).toBe(BLOCKED);
    expect(await crawlHoldReason(env, await sp("sp-4"))).toBeNull();
    // The company-wide read (sprint overview) is scoped to the company too.
    const company = await db.openCrawlGateFindings(env.ctx.db, "co-1", { source: "crawl-gate", category: "crawl-gate", maxAgeHours: 48 });
    expect(company.map((r) => r.sprintId).sort()).toEqual(["sp-2", "sp-4"]);
  });

  it("the live probe writes the finding, keeps it on our fetch error, and resolves it when the site passes", async () => {
    robots = "User-agent: Googlebot\nDisallow: /\n";
    expect(await runCrawlGateProbe(env, await sp("sp-1"))).toMatchObject({ failing: true, reasons: [BLOCKED] });
    expect(await rows()).toMatchObject([{ sprint_id: "sp-1", finding: BLOCKED, source: "crawl-gate", status: "open" }]);
    expect(await crawlHoldReason(env, await sp("sp-1"))).toBe(BLOCKED);
    // A second failing run refreshes the same row (no duplicate).
    await runCrawlGateProbe(env, await sp("sp-1"));
    expect(await rows()).toHaveLength(1);

    robots = new Error("ETIMEDOUT");
    await runCrawlGateProbe(env, await sp("sp-1"));
    expect(await rows()).toMatchObject([{ status: "open" }]);

    robots = "User-agent: *\nAllow: /\n";
    expect(await runCrawlGateProbe(env, await sp("sp-1"))).toMatchObject({ failing: false });
    expect(await rows()).toMatchObject([{ status: "resolved" }]);
    expect(await crawlHoldReason(env, await sp("sp-1"))).toBeNull();
  });

  it("the probe writes nothing for a v4 sprint", async () => {
    robots = "User-agent: Googlebot\nDisallow: /\n";
    expect(await runCrawlGateProbe(env, await sp("sp-4"))).toMatchObject({ probed: false });
    expect(await rows()).toEqual([]);
  });

  it("resolve-finding refuses the gate's finding and still resolves another source's", async () => {
    await gate("f-1");
    await gate("f-2", { source: "check-robots", finding: "robots.txt blocks all crawlers" });
    await expect(resolveFindingTool(env, "co-1", { findingId: "f-1" })).rejects.toThrow(/clears itself when the daily live check passes/);
    await expect(resolveFindingTool(env, "co-1", { findingId: "f-2" })).resolves.toMatchObject({ status: "resolved" });
    expect((await rows()).map((r) => [r.id, r.status])).toEqual([["f-1", "open"], ["f-2", "resolved"]]);
  });
});
