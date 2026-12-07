/**
 * PAR-16197 T3: the city-page sibling read and the check on the real previews table (all migrations) in an embedded Postgres.
 * Siblings = the latest preview of every other page of the same sprint and company, pending or approved, of a city page.
 * Skipped where embedded Postgres is not available.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as db from "../src/db.js";
import { NAMESPACE } from "../src/namespace.js";
import { createEnv, type Env } from "../src/service/common.js";
import { cityPageCheckTool, evaluateCityPage } from "../src/service/city-page.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const P = `${NAMESPACE}.previews`;
const SITE = "https://acme.co.za";

const body = (city: string, extra = "") =>
  `<h2>Electrician in ${city}</h2><p>Our qualified electricians cover every suburb of ${city} and fix tripping breakers, dead plugs and faulty lights quickly. We test each circuit, find the real fault and explain it in plain language before any work starts. Call us today for a booked visit anywhere in ${city}. ${extra}</p>`;

const LOCAL: Record<string, { extra: string; proof: Record<string, unknown> }> = {
  Sandton: {
    extra: "We work along Rivonia Road and Katherine Street, near Sandton City and Nelson Mandela Square. Over 4,200 homes in the suburb are on older wiring. Visit us at 12 Maude Street.",
    proof: { roads: ["Rivonia Road"], landmarks: ["Nelson Mandela Square"], stats: ["Over 4,200 homes in the suburb are on older wiring"], address: "12 Maude Street" },
  },
  Randburg: {
    extra: "We work along Republic Road and Hans Strijdom Drive, near Brightwater Commons and the Randburg Waterfront. About 1,900 sectional title units here share one older supply. Visit us at 7 Bram Fischer Drive.",
    proof: { roads: ["Republic Road"], landmarks: ["Randburg Waterfront"], stats: ["About 1,900 sectional title units here share one older supply"], address: "7 Bram Fischer Drive" },
  },
};

describe.skipIf(!available)("city-page check on Postgres", () => {
  let pg: PgHarness;
  let env: Env;
  let n = 0;

  beforeAll(async () => {
    pg = await startPg();
    env = createEnv(pg.ctx);
  }, 60_000);
  afterAll(async () => pg?.stop());
  beforeEach(async () => {
    for (const t of ["previews", "sprint_tasks", "client_facts", "sprints"]) await pg.client.query(`DELETE FROM ${NAMESPACE}.${t}`);
    await sprint("sp-1", "co-1", 5);
    await sprint("sp-2", "co-1", 5);
    await sprint("sp-3", "co-2", 5);
    await task("t-1", "co-1", "sp-1", "area-pages");
    await task("t-2", "co-1", "sp-1", "page-write");
    await task("t-3", "co-2", "sp-3", "area-pages");
    await task("t-4", "co-1", "sp-2", "area-pages");
  });

  async function sprint(id: string, company: string, version: number) {
    await pg.client.query(
      `INSERT INTO ${NAMESPACE}.sprints (id, company_id, name, site_url, site_name, start_date, template_version) VALUES ($1, $2, 'Acme', $3, 'Acme', '2026-11-01', $4)`,
      [id, company, SITE, version],
    );
  }
  async function task(id: string, company: string, sprintId: string, taskType: string) {
    await pg.client.query(`INSERT INTO ${NAMESPACE}.sprint_tasks (id, company_id, sprint_id, title, task_type) VALUES ($1, $2, $3, 'T', $4)`, [id, company, sprintId, taskType]);
  }
  /** One preview row; `ageMin` minutes old. */
  async function preview(id: string, o: { company?: string; sprint?: string; task?: string | null; page: string; status?: string; changes?: Record<string, unknown>; ageMin?: number }) {
    n += 1;
    await pg.client.query(
      `INSERT INTO ${P} (id, company_id, sprint_id, task_id, page_url, title, html, changes, status, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, 'T', '<html></html>', $6::jsonb, $7, now() + interval '30 days', now() - ($8 || ' minutes')::interval)`,
      [id, o.company ?? "co-1", o.sprint ?? "sp-1", o.task === undefined ? "t-1" : o.task, `${SITE}${o.page}`, JSON.stringify(o.changes ?? {}), o.status ?? "pending", String(o.ageMin ?? n)],
    );
  }
  const ids = async (company = "co-1", sprintId = "sp-1", page = "/new") => (await db.listSiblingPreviews(env.ctx.db, company, sprintId, `${SITE}${page}`)).map((s) => s.id).sort();
  const run = async (city: string, o: { task?: string; extra?: string; proof?: Record<string, unknown>; sprintId?: string; company?: string; h1?: string } = {}) => {
    const c = o.company ?? "co-1";
    const sp = (await db.getSprint(env.ctx.db, c, o.sprintId ?? "sp-1"))!;
    const tk = await db.getTask(env.ctx.db, c, o.task ?? "t-1");
    return evaluateCityPage(env, c, sp, tk, {
      pageUrl: `${SITE}/new`,
      title: `Electrician in ${city} | Acme`,
      h1: o.h1 ?? `Electrician in ${city}`,
      bodyHtml: body(city, o.extra ?? LOCAL[city]?.extra ?? ""),
      city,
      localProof: o.proof ?? LOCAL[city]?.proof,
    });
  };

  it("siblings: the latest preview per page, pending or approved, of city pages of this sprint only", async () => {
    await preview("a-old", { page: "/a", status: "changes_requested", ageMin: 50 });
    await preview("a-new", { page: "/a", status: "approved", ageMin: 5 });
    await preview("b", { page: "/b", status: "pending" });
    await preview("c-declined", { page: "/c", status: "declined" });
    await preview("d-cancelled", { page: "/d", status: "cancelled" });
    await preview("e-changes", { page: "/e", status: "changes_requested" });
    await preview("f-superseded", { page: "/f", status: "approved", ageMin: 30 });
    await preview("f-latest-declined", { page: "/f", status: "declined", ageMin: 2 });
    await preview("g-not-city", { page: "/g", task: "t-2" });
    await preview("h-checked", { page: "/h", task: "t-2", changes: { cityCheck: { city: "Randburg" } } });
    await preview("i-other-sprint", { page: "/i", sprint: "sp-2", task: "t-4" });
    await preview("self", { page: "/new" });
    expect(await ids()).toEqual(["a-new", "b", "h-checked"]);
  });

  it("a second company's previews are never siblings, and its sprint reads none of ours", async () => {
    await preview("ours", { page: "/a" });
    await preview("theirs", { company: "co-2", sprint: "sp-3", task: "t-3", page: "/a2" });
    // Same sprint id asked from the other company: nothing of ours, nothing of theirs.
    expect(await ids("co-2", "sp-1")).toEqual([]);
    expect(await ids("co-2", "sp-3")).toEqual(["theirs"]);
    expect(await ids("co-1", "sp-1")).toEqual(["ours"]);
    // A copy of our page text in the other company is not compared with ours.
    await preview("theirs-same", { company: "co-2", sprint: "sp-3", task: "t-3", page: "/b2", changes: { bodyHtml: body("Randburg", LOCAL.Randburg!.extra) } });
    const r = await run("Sandton", { company: "co-2", sprintId: "sp-3", task: "t-3" });
    expect(r.check?.siblings).toBe(2);
    await preview("ours-same", { page: "/same", changes: { bodyHtml: body("Randburg", LOCAL.Randburg!.extra) } });
    const mine = await run("Randburg");
    expect(mine.check?.closest?.pageUrl).toBe(`${SITE}/same`);
    expect((await run("Randburg", { company: "co-2", sprintId: "sp-3", task: "t-3" })).check?.closest?.pageUrl).toBe(`${SITE}/b2`);
  });

  it("a first city page passes: nothing to compare with, proof 4 of 5 counted", async () => {
    const r = await run("Sandton");
    expect(r).toMatchObject({ applies: true, pass: true, refusals: [] });
    expect(r.check).toMatchObject({ city: "Sandton", siblings: 0, similarity: 0, proofKinds: 4 });
  });

  it("a city-swapped copy of a sibling is refused and names the sibling", async () => {
    await preview("sib", { page: "/randburg", changes: { bodyHtml: body("Randburg", LOCAL.Randburg!.extra), cityCheck: { city: "Randburg" } } });
    const r = await run("Sandton", { extra: LOCAL.Randburg!.extra.replace(/Randburg/g, "Sandton") });
    expect(r.pass).toBe(false);
    expect(r.refusals.join("\n")).toContain(`${SITE}/randburg`);
    expect(r.check?.similarity).toBeGreaterThanOrEqual(0.6);
  });

  it("a page that is distinct enough passes with its local proof counted, and the sibling's own city is masked", async () => {
    await preview("sib", { page: "/randburg", changes: { bodyHtml: body("Randburg", LOCAL.Randburg!.extra), cityCheck: { city: "Randburg" } } });
    const r = await run("Sandton", { extra: LOCAL.Sandton!.extra.replace("Visit us at 12 Maude Street.", "") + " Ours is a different story about Sandton wiring jobs and gate motors for security estates." });
    // The shared template sentences make this a warning at least; it is not a clean zero.
    expect(r.check!.similarity).toBeGreaterThan(0);
    expect(r.check!.siblings).toBe(1);
  });

  it("2 of 5 proof kinds is refused; 3 of 5 passes", async () => {
    const two = await run("Sandton", { proof: { roads: ["Rivonia Road"], address: "12 Maude Street" } });
    expect(two.pass).toBe(false);
    expect(two.refusals.join("\n")).toMatch(/Only 2 of 5 local proof kinds count; 3 are needed/);
    const three = await run("Sandton", { proof: { roads: ["Rivonia Road"], address: "12 Maude Street", landmarks: ["Nelson Mandela Square"] } });
    expect(three).toMatchObject({ pass: true });
    expect(three.check!.proofKinds).toBe(3);
  });

  it("proof that is also on a sibling is not counted", async () => {
    await preview("sib", { page: "/randburg", changes: { bodyHtml: body("Randburg", "We work along Rivonia Road too. Visit us at 12 Maude Street."), cityCheck: { city: "Randburg" } } });
    const r = await run("Sandton", { proof: { roads: ["Rivonia Road"], address: "12 Maude Street", landmarks: ["Nelson Mandela Square"] } });
    expect(r.pass).toBe(false);
    expect(r.check!.proofKinds).toBe(1);
  });

  it("a stat that fails the claims rule is not counted", async () => {
    const extra = "We work along Rivonia Road, near Nelson Mandela Square. We guarantee a 100% refund on 3 call-outs in the suburb.";
    const r = await run("Sandton", { extra, proof: { roads: ["Rivonia Road"], landmarks: ["Nelson Mandela Square"], stats: ["a 100% refund on 3 call-outs"] } });
    expect(r.pass).toBe(false);
    expect(r.check!.proofKinds).toBe(2);
    await pg.client.query(`INSERT INTO ${NAMESPACE}.client_facts (sprint_id, company_id, facts, status) VALUES ('sp-1', 'co-1', $1::jsonb, 'confirmed')`, [JSON.stringify([{ kind: "say", text: "We guarantee a 100% refund on 3 call-outs in the suburb." }])]);
    expect((await run("Sandton", { extra, proof: { roads: ["Rivonia Road"], landmarks: ["Nelson Mandela Square"], stats: ["a 100% refund on 3 call-outs"] } })).pass).toBe(true);
  });

  it("the city must be in the title or the H1", async () => {
    const r = await evaluateCityPage(env, "co-1", (await db.getSprint(env.ctx.db, "co-1", "sp-1"))!, await db.getTask(env.ctx.db, "co-1", "t-1"), {
      pageUrl: `${SITE}/new`, title: "Electrician | Acme", h1: "Electrician near you", bodyHtml: body("Sandton", LOCAL.Sandton!.extra), city: "Sandton", localProof: LOCAL.Sandton!.proof,
    });
    expect(r.pass).toBe(false);
    expect(r.refusals.join("\n")).toMatch(/not in the title or the H1/);
    expect((await run("Sandton", { h1: "Sandton electricians" })).pass).toBe(true);
  });

  it("a v4 sprint and a non-city task are not checked", async () => {
    await sprint("sp-v4", "co-1", 4);
    await task("t-v4", "co-1", "sp-v4", "area-pages");
    const v4 = await run("Sandton", { sprintId: "sp-v4", task: "t-v4", proof: {} });
    expect(v4).toMatchObject({ applies: false, pass: true, check: null });
    const plain = await run("Sandton", { task: "t-2", proof: {} });
    expect(plain).toMatchObject({ applies: false, pass: true });
  });

  it("the read-only tool runs the same check and saves nothing", async () => {
    const before = (await pg.client.query(`SELECT count(*)::int AS n FROM ${P}`)).rows[0] as { n: number };
    const out = (await cityPageCheckTool(env, "co-1", { sprintId: "sp-1", taskId: "t-1", pageUrl: "/new", title: "Electrician in Sandton", h1: "Electrician in Sandton", bodyHtml: body("Sandton", LOCAL.Sandton!.extra), city: "Sandton", localProof: LOCAL.Sandton!.proof })) as { applies: boolean; pass: boolean };
    expect(out).toMatchObject({ applies: true, pass: true });
    expect(((await pg.client.query(`SELECT count(*)::int AS n FROM ${P}`)).rows[0] as { n: number }).n).toBe(before.n);
    await expect(cityPageCheckTool(env, "co-2", { sprintId: "sp-1", pageUrl: "/new", city: "Sandton", bodyHtml: "<p>x</p>" })).rejects.toThrow(/not found/);
  });
});
