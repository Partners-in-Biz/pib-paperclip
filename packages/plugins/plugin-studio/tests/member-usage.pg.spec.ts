/**
 * Spend by member against a real Postgres (PAR-16280). `public.heartbeat_runs` is a real table here (tests/helpers/pg.ts), so the
 * run -> person query runs for real: the `uuid[]` cast, the company filter, the batches and the non-uuid filter. In CI a missing
 * embedded Postgres fails this file instead of skipping it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { usage, usageByMember } from "../src/ledger.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";

const CO = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const AGENT = "33333333-3333-4333-8333-333333333333";
const PERIOD = "2026-11";
const BEFORE = "2026-10";

const available = await embeddedAvailable();
let pg: Pg;
let ctx: PluginContext;

beforeAll(async () => {
  if (available) {
    pg = await startPg();
    ctx = { db: pg.db } as unknown as PluginContext;
  }
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
});
beforeEach(async () => {
  if (!available) return;
  await pg.reset();
  await pg.client.query("TRUNCATE public.heartbeat_runs");
});

const T = (name: string) => `${pg.db.namespace}.${name}`;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function gen(id: string, o: { company?: string; provider?: string; user?: string | null; acting?: string | null; run?: string | null }) {
  await pg.db.execute(
    `INSERT INTO ${T("generations")} (id, group_id, company_id, provider, model, prompt, period, estimated_credits, user_id, acting_user_id, run_id) VALUES ($1, $1, $2, $3, 'm', 'p', $4, 1, $5, $6, $7)`,
    [id, o.company ?? CO, o.provider ?? "higgsfield", PERIOD, o.user ?? null, o.acting ?? null, o.run ?? null],
  );
}
async function ledger(id: string, kind: string, credits: number | string, o: { company?: string; period?: string } = {}) {
  await pg.db.execute(`INSERT INTO ${T("credit_ledger")} (generation_id, kind, company_id, period, credits) VALUES ($1, $2, $3, $4, $5)`, [id, kind, o.company ?? CO, o.period ?? PERIOD, credits]);
}
async function run(id: string, company: string, responsible: string | null) {
  await pg.client.query("INSERT INTO public.heartbeat_runs (id, company_id, agent_id, responsible_user_id) VALUES ($1, $2, $3, $4)", [id, company, AGENT, responsible]);
}
const byUser = <T extends { userId: string | null }>(rows: T[], id: string | null): T | undefined => rows.find((r) => r.userId === id);

// Hard-fail only on GitHub Actions (where embedded Postgres is guaranteed); the self-hosted deploy runner sets CI without it.
describe.skipIf(!available && !process.env.GITHUB_ACTIONS)("usageByMember on real SQL", () => {
  it("embedded Postgres ran (fails in GitHub Actions when it is missing, so these cases cannot skip silently)", () => {
    expect(available).toBe(true);
  });

  it("attributes by user_id, then acting_user_id, then the run's responsible person; the rest is Unattributed", async () => {
    await run(uuid(1), CO, "u-run");
    await run(uuid(2), CO, null);
    await run(uuid(3), OTHER, "u-foreign");
    await gen("g1", { user: "u-direct", acting: "u-ignored", run: uuid(1) });
    await gen("g2", { acting: "u-acting", run: uuid(1) });
    await gen("g3", { run: uuid(1) });
    await gen("g4", { run: uuid(2) });
    await gen("g5", { run: uuid(3) }); // another company's run: nobody
    await gen("g6", { run: "not-a-uuid" });
    await gen("g7", { user: "local-board" });
    await gen("g8", {});
    for (const id of ["g1", "g2", "g3", "g4", "g5", "g6", "g7", "g8"]) await ledger(id, "reserve", 1);
    const out = await usageByMember(ctx, CO, PERIOD);
    expect(byUser(out.members, "u-direct")?.credits).toBe(1);
    expect(byUser(out.members, "u-acting")?.credits).toBe(1);
    expect(byUser(out.members, "u-run")?.credits).toBe(1);
    expect(byUser(out.members, "u-foreign")).toBeUndefined();
    expect(byUser(out.members, null)?.credits).toBe(5);
  });

  it("nets refunds and adjustments per member and provider, and the rows add up to usage()", async () => {
    await gen("a", { user: "u1", provider: "higgsfield" });
    await gen("b", { user: "u1", provider: "gemini" });
    await gen("c", { user: "u2", provider: "gemini" });
    await gen("d", { provider: "elevenlabs" });
    await ledger("a", "reserve", 4.5);
    await ledger("a", "refund", -1.5);
    await ledger("a", "adjust", 0.12345);
    await ledger("b", "reserve", 0.33333);
    await ledger("b", "adjust", 0.00004);
    await ledger("c", "reserve", 0.33333);
    await ledger("d", "reserve", 0.00007);
    const total = await usage(ctx, CO, PERIOD);
    const out = await usageByMember(ctx, CO, PERIOD);
    expect(out.totalCredits).toBe(total);
    const sum = out.members.reduce((a, m) => a + m.credits, 0);
    expect(Math.round(sum * 1e4)).toBe(Math.round(total * 1e4));
    expect(Math.round(out.members.flatMap((m) => m.providers).reduce((a, p) => a + p.credits, 0) * 1e4)).toBe(Math.round(total * 1e4));
    expect(byUser(out.members, "u1")?.providers.map((p) => p.provider)).toEqual(["higgsfield", "gemini"]);
  });

  it("only this company and this period count; the previous period is returned beside it", async () => {
    await gen("a", { user: "u1" });
    await gen("x", { user: "u1", company: OTHER });
    await ledger("a", "reserve", 2);
    await ledger("a", "refund", -0.5, { period: BEFORE });
    await ledger("x", "reserve", 7, { company: OTHER });
    const out = await usageByMember(ctx, CO, PERIOD);
    expect(out.members).toHaveLength(1);
    expect(out.members[0]).toMatchObject({ userId: "u1", credits: 2, previousCredits: -0.5 });
    expect(out.previousPeriod).toBe(BEFORE);
    expect(out.periods).toEqual(expect.arrayContaining([PERIOD, BEFORE]));
  });

  it("looks up more than 500 runs in batches and one query result per run", async () => {
    const n = 1203;
    await pg.client.query(
      `INSERT INTO public.heartbeat_runs (id, company_id, agent_id, responsible_user_id)
       SELECT ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid, $1::uuid, $2::uuid, CASE WHEN i % 2 = 0 THEN 'u-even' ELSE 'u-odd' END FROM generate_series(1, ${n}) AS i`,
      [CO, AGENT],
    );
    await pg.client.query(
      `INSERT INTO ${T("generations")} (id, group_id, company_id, provider, model, prompt, period, estimated_credits, run_id)
       SELECT 'g' || i, 'g' || i, $1, 'higgsfield', 'm', 'p', $2, 1, '00000000-0000-4000-8000-' || lpad(i::text, 12, '0') FROM generate_series(1, ${n}) AS i`,
      [CO, PERIOD],
    );
    await pg.client.query(`INSERT INTO ${T("credit_ledger")} (generation_id, kind, company_id, period, credits) SELECT id, 'reserve', company_id, period, 1 FROM ${T("generations")}`);
    const out = await usageByMember(ctx, CO, PERIOD);
    expect(byUser(out.members, "u-even")?.credits).toBe(601);
    expect(byUser(out.members, "u-odd")?.credits).toBe(602);
    expect(byUser(out.members, null)).toBeUndefined();
    expect(pg.statements.filter((s) => /public\.heartbeat_runs/.test(s)).length).toBeGreaterThanOrEqual(3);
  });
});
