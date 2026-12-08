/**
 * PAR-16197 T5b: the daily run calls the monthly Google Business lines and the citation check. The other T5b tests call
 * `runMonthlyGbp` and `runCitationsCheck` directly; this one drives `runDailyForSprint`, so a lost call in `service/jobs.ts`
 * fails here. Each "gets it" case has its control (a v4 sprint, a sprint before week 9, a plan without a profile).
 */
import { describe, expect, it } from "vitest";
import * as db from "../src/db.js";
import { companyInfo } from "../src/service/common.js";
import { runDailyForSprint } from "../src/service/jobs.js";
import { sprintFor, world } from "./helpers/rehearsal-world.js";
import type { Route, Row } from "./helpers/seo-host.js";

const AGENT = { id: "agent-1", status: "idle" };

/** `now` of the host is 2026-10-03: start 2026-09-01 is day 32 (week 5); start 2026-08-07 is day 57 (week 9). */
const WEEK_9 = "2026-08-07";

function dailyWorld(extra: Row, live = 3) {
  const routes: Route[] = [[/count\(\*\)::int AS n FROM plugin_seo_8099f8879a\.backlinks WHERE company_id = \$1 AND sprint_id = \$2 AND type IN/, () => [{ n: live }]]];
  const w = world({ sprints: [sprintFor("real", { root_issue_id: "root-1", ...extra })], routes });
  const daily = async () => runDailyForSprint(w.env, await companyInfo(w.env, "co-1"), (await db.getSprint(w.env.ctx.db, "co-1", "sp-real"))!, { agent: AGENT, projectId: "proj-seo" });
  const lineKeys = () => w.needsYou.flatMap((d) => (d.items as Array<{ key: string }>).map((i) => i.key)).filter((k) => k.startsWith("gbp-"));
  const citationFindings = () => w.executes.filter((e) => /^INSERT INTO plugin_seo_8099f8879a\.audits /.test(e.sql) && e.params[5] === "citations");
  return { w, daily, lineKeys, citationFindings };
}

describe("the daily run: monthly Google Business lines (T5b)", () => {
  it("a seeded v5 professional sprint gets the record line once, and a second daily run adds nothing", async () => {
    const d = dailyWorld({});
    const result = await d.daily();
    expect(result.warnings.filter((x) => /Google Business|Citations/.test(x))).toEqual([]);
    expect(d.lineKeys()).toEqual(["gbp-record:2026-10"]);
    await d.daily();
    expect(d.lineKeys()).toEqual(["gbp-record:2026-10"]);
  });

  it("controls: a v4 sprint and a plan without a Google Business Profile get no line", async () => {
    expect((await (async () => { const d = dailyWorld({ template_version: 4 }); await d.daily(); return d.lineKeys(); })())).toEqual([]);
    expect((await (async () => { const d = dailyWorld({ template_id: "outrank-90-ecommerce" }); await d.daily(); return d.lineKeys(); })())).toEqual([]);
    expect((await (async () => { const d = dailyWorld({ template_id: "outrank-90" }); await d.daily(); return d.lineKeys(); })())).toEqual([]);
  });
});

describe("the daily run: the citation check (T5b)", () => {
  it("a v5 sprint at week 9 with fewer than 80 live directory backlinks gets the citations finding", async () => {
    const d = dailyWorld({ start_date: WEEK_9 });
    await d.daily();
    expect(d.citationFindings()).toHaveLength(1);
    expect(String(d.citationFindings()[0]!.params[3])).toMatch(/^3 of 80 citation and directory listings are live/);
  });

  it("controls: a v4 sprint, a sprint before week 9, and a sprint at the target get no finding", async () => {
    const v4 = dailyWorld({ start_date: WEEK_9, template_version: 4 });
    await v4.daily();
    expect(v4.citationFindings()).toEqual([]);
    const early = dailyWorld({});
    await early.daily();
    expect(early.citationFindings()).toEqual([]);
    const done = dailyWorld({ start_date: WEEK_9 }, 80);
    await done.daily();
    expect(done.citationFindings()).toEqual([]);
  });
});
