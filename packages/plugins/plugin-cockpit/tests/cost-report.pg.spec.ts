/**
 * Monthly cost per project (PAR-21483 T2a) on a real Postgres with the host's SQL rules: the four month reads,
 * the tenant fence (two companies), the ledger rules (provider import out, refunded generation 0, non-USD apart,
 * Voice by issue) and the tool as an agent calls it. CI sets COCKPIT_REQUIRE_PG (pib-plugins-ci.yml), so this file
 * fails there instead of skipping without embedded Postgres.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rememberClientProjects } from "@partnersinbiz/pib-plugin-kit";
import { NAMESPACE } from "../src/namespace.js";
import { saveTeam } from "../src/roles.js";
import { projectCostReport } from "../src/cost-report.js";
import type { CostRow } from "../src/cost-report-model.js";
import { COMPANY, OTHER_COMPANY, embeddedAvailable } from "./helpers/pg.js";
import { startWorlds, type Hybrid } from "./helpers/hybrid.js";

const available = await embeddedAvailable();
const d = available ? describe : describe.skip;

describe("CI runs this file", () => {
  it.runIf(Boolean(process.env.COCKPIT_REQUIRE_PG))("has embedded Postgres when it is required", () => expect(available).toBe(true));
});

const A = COMPANY;
const B = OTHER_COMPANY;
const OP = "aaaaaaaa-0000-4000-8000-0000000000a1";
const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const P = { velox: u(11), seo: u(12), other: u(13) };
const I = { velox: u(21), seo: u(22), loose: u(23), other: u(24) };
const NOW = "2026-12-21T09:00:00.000Z";
const RUN = { agentId: OP, runId: "run-1", companyId: A, projectId: "" };
type Data = { month: string; partial: boolean; end: string; rows: CostRow[]; sharedPlugins: CostRow[]; sharedProjects: Array<{ projectId: string; label: string; clients: string[] }>; totals: Record<string, unknown>; markdown: string; csv: string; elapsedMs: number };
type Out = { error?: string; content?: string; data: Data };

d("project cost report (Postgres)", () => {
  let worlds: Awaited<ReturnType<typeof startWorlds>>;
  beforeAll(async () => {
    worlds = await startWorlds();
  }, 120_000);
  afterAll(async () => {
    await worlds?.stop();
  });

  async function make(): Promise<Hybrid> {
    const w = await worlds.make({ savedConfigs: { [A]: {} }, prefixes: { [A]: "PAR" }, agents: [{ id: OP, companyId: A, name: "Olive", status: "active", role: "general" }] }, NOW);
    await saveTeam(w.env, A, { operatorAgentId: OP }, "user-owner");
    const q = (sql: string, params: unknown[]) => w.client.query(sql, params);
    await q(`INSERT INTO public.projects (id, company_id, name) VALUES ($1, $2, 'Velox'), ($3, $2, 'SEO'), ($4, $5, 'Other co project')`, [P.velox, A, P.seo, P.other, B]);
    await q(
      `INSERT INTO public.issues (id, company_id, identifier, title, status, project_id) VALUES ($1, $2, 'PAR-1', 'v', 'todo', $3), ($4, $2, 'PAR-2', 's', 'todo', $5), ($6, $2, 'PAR-3', 'n', 'todo', NULL), ($7, $8, 'OTH-1', 'o', 'todo', $9)`,
      [I.velox, A, P.velox, I.seo, P.seo, I.loose, I.other, B, P.other],
    );
    return w;
  }

  const run = (w: Hybrid, company: string, issueId: string | null, startedAt: string, minutes: number, usd: number) =>
    w.client.query(
      `INSERT INTO public.heartbeat_runs (id, company_id, agent_id, status, started_at, finished_at, issue_id, usage_json) VALUES (gen_random_uuid(), $1, $2, 'succeeded', $3::timestamptz, $3::timestamptz + ($4 || ' minutes')::interval, $5, $6::jsonb)`,
      [company, OP, startedAt, String(minutes), issueId, JSON.stringify({ costUsd: usd })],
    );
  const fe = (
    w: Hybrid,
    o: { company?: string; project?: string | null; issue?: string | null; biller?: string; cents: number; direction?: "debit" | "credit"; currency?: string; at?: string; kind?: string; meta?: Record<string, unknown> },
  ) =>
    w.client.query(
      `INSERT INTO public.finance_events (company_id, project_id, issue_id, biller, amount_cents, direction, currency, occurred_at, event_kind, metadata_json, responsible_user_id, description, agent_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, 'user-secret-person', 'private words', $11)`,
      [o.company ?? A, o.project ?? null, o.issue ?? null, o.biller ?? "google", o.cents, o.direction ?? "debit", o.currency ?? "USD", o.at ?? "2026-12-05T10:00:00Z", o.kind ?? "inference_charge", JSON.stringify(o.meta ?? {}), OP],
    );
  const unknown = (w: Hybrid, company: string, project: string | null, issue: string | null, at = "2026-12-04T00:00:00Z", billingType = "unknown") =>
    w.client.query(`INSERT INTO public.cost_events (company_id, project_id, issue_id, billing_type, occurred_at) VALUES ($1, $2, $3, $4, $5)`, [company, project, issue, billingType, at]);
  const call = (w: Hybrid, params: Record<string, unknown>) => w.tools.get("project-cost-report")!(params, RUN) as Promise<Out>;
  const row = (data: Data, label: string) => data.rows.find((r) => r.label === label);

  async function seed(w: Hybrid) {
    // Runs: Velox 2 h + 1 h (notional 3 + 1.5), a run with no issue, an issue with no project, one in November, and the other company.
    await run(w, A, I.velox, "2026-12-02T08:00:00Z", 120, 3);
    await run(w, A, I.velox, "2026-12-10T08:00:00Z", 60, 1.5);
    await run(w, A, null, "2026-12-03T08:00:00Z", 30, 0.5);
    await run(w, A, I.loose, "2026-12-03T09:00:00Z", 30, 0.25);
    await run(w, A, I.velox, "2026-11-30T23:00:00Z", 600, 99);
    await run(w, B, I.other, "2026-12-02T08:00:00Z", 600, 777);
    // Cash on Velox: one Gemini call, a Studio generation with reserve only (counts 1), one with reserve and refund (counts 0).
    await fe(w, { project: P.velox, cents: 120, biller: "gemini" });
    await fe(w, { project: P.velox, cents: 900, biller: "higgsfield", meta: { category: "studio_media", generationId: "gen-kept", ledgerKind: "reserve" } });
    await fe(w, { project: P.velox, cents: 300, biller: "fal", meta: { category: "studio_media", generationId: "gen-refunded", ledgerKind: "reserve" } });
    await fe(w, { project: P.velox, cents: 300, biller: "fal", direction: "credit", meta: { category: "studio_media", generationId: "gen-refunded", ledgerKind: "refund" } });
    await fe(w, { project: P.velox, cents: 40, biller: "google", meta: { category: "studio_text", generationId: "gen-write", ledgerKind: "reserve" } });
    // Voice: only an issue id; lands on the issue's project (SEO). Telephony and Decisions: cash, not generations.
    await fe(w, { issue: I.seo, cents: 75, biller: "openai", meta: { category: "voice_live" } });
    await fe(w, { project: P.seo, cents: 20, biller: "deepgram", meta: { category: "tel_transcribe" } });
    // Non-USD on SEO: kept in its own currency.
    await fe(w, { project: P.seo, cents: 5000, biller: "openai", currency: "EUR" });
    // Plugin rollup with no project, and other spend with no project.
    await fe(w, { cents: 33, meta: { category: "decisions", plugin: "partnersinbiz.crm" } });
    await fe(w, { cents: 11, meta: { category: "decisions", plugin: "partnersinbiz.mailbox" } });
    await fe(w, { cents: 9, biller: "xai" });
    // Left out: the provider-wide import, a credit top-up, a row in November, and the other company's spend.
    await fe(w, { cents: 999_999, biller: "anthropic", meta: { source: "provider_cost_report" } });
    await fe(w, { cents: 50_000, biller: "openrouter", kind: "credit_purchase" });
    await fe(w, { project: P.velox, cents: 70_000, at: "2026-11-15T00:00:00Z" });
    await fe(w, { company: B, project: P.other, cents: 123_456, meta: { category: "studio_media", generationId: "gen-other" } });
    await fe(w, { company: B, issue: I.velox, cents: 654_321 }); // an issue of A under company B must not move A's figures
    // Unknown billing: two on Velox (one only by issue), one with no project, a priced one, and the other company's.
    await unknown(w, A, P.velox, null);
    await unknown(w, A, null, I.velox);
    await unknown(w, A, null, null);
    await unknown(w, A, P.velox, null, "2026-12-04T00:00:00Z", "subscription_included");
    await unknown(w, B, P.other, I.other);
  }

  it("a closed month: rows per project, No project, Shared plugin AI; ledger rules; nothing of the other company", async () => {
    const w = await make();
    await seed(w);
    (w.env as unknown as { now: () => Date }).now = () => new Date("2027-01-02T00:00:00.000Z");
    const out = await call(w, { month: "2026-12" });
    expect(out.error).toBeUndefined();
    const data = out.data;
    expect(data.partial).toBe(false);
    expect(data.end).toBe("2027-01-01T00:00:00.000Z");

    expect(row(data, "Velox")).toMatchObject({ runs: 2, agentHours: 3, notionalUsd: 4.5, cashUsd: 10.6, generations: 2, unknownBilling: 2, cashOther: {} });
    expect(row(data, "Velox")?.cashByBiller).toEqual({ "gemini|USD": 120, "google|USD": 40, "higgsfield|USD": 900 });
    // Voice by issue, telephony as cash; EUR apart and not in USD.
    expect(row(data, "SEO")).toMatchObject({ runs: 0, cashUsd: 0.95, cashOther: { EUR: 5000 }, generations: 0 });
    expect(row(data, "No project")).toMatchObject({ runs: 2, agentHours: 1, notionalUsd: 0.75, cashUsd: 0.09, unknownBilling: 1 });
    expect(row(data, "Shared plugin AI")).toMatchObject({ cashUsd: 0.44, generations: 0 });
    expect(data.sharedPlugins.map((r) => [r.key, r.cashUsd])).toEqual([
      ["plugin:partnersinbiz.crm", 0.33],
      ["plugin:partnersinbiz.mailbox", 0.11],
    ]);
    expect(data.totals).toMatchObject({ runs: 4, agentHours: 4, notionalUsd: 5.25, cashUsd: 12.08, cashOther: { EUR: 5000 }, generations: 2, unknownBilling: 3 });

    // Tenant fence: no figure or name of company B anywhere, and no per-person value.
    const text = JSON.stringify({ ...data, elapsedMs: null });
    for (const leak of ["Other co project", "777", "1234.56", "6543.21", "gen-other", "user-secret-person", "private words"]) expect(text).not.toContain(leak);
    expect(data.markdown).toContain("| notional, covered by subscription |");
    expect(data.csv.split("\r\n")[0]).toContain('"notional, covered by subscription"');
    expect(typeof data.elapsedMs).toBe("number");
  });

  it("the other company sees only its own figures", async () => {
    const w = await make();
    await seed(w);
    (w.env as unknown as { now: () => Date }).now = () => new Date("2027-01-02T00:00:00.000Z");
    const out = await projectCostReport(w.env, B, "2026-12");
    expect(out.report.rows.map((r) => r.label)).toEqual(["Other co project", "No project"]);
    expect(out.report.rows[0]).toMatchObject({ runs: 1, agentHours: 10, notionalUsd: 777, cashUsd: 1234.56, generations: 1, unknownBilling: 1 });
    // B's row on A's issue is B's own spend with no B project: never A's Velox project.
    expect(out.report.rows[1]).toMatchObject({ cashUsd: 6543.21, runs: 0 });
  });

  it("the current month is a partial report to now; a future month is refused; a bad month is refused", async () => {
    const w = await make();
    await seed(w);
    await run(w, A, I.velox, "2026-12-21T10:00:00Z", 60, 50); // after now: not in the partial report
    const out = await call(w, { month: "2026-12" });
    expect(out.error).toBeUndefined();
    expect(out.data.partial).toBe(true);
    expect(out.data.end).toBe(NOW);
    expect(out.content).toContain(`(partial, to ${NOW})`);
    expect(out.data.markdown).toContain(`Project cost report 2026-12 (partial, to ${NOW})`);
    expect(row(out.data, "Velox")).toMatchObject({ runs: 2, notionalUsd: 4.5 });

    const future = await call(w, { month: "2027-01" });
    expect(future.error).toMatch(/has not started yet/);
    expect((await call(w, { month: "Dec" })).error).toMatch(/Month must look like/);
  });

  it("client rows add up the linked projects; a project on two clients is footnoted", async () => {
    const w = await make();
    await seed(w);
    for (const [id, name] of [["c1", "Velox Ltd"], ["c2", "Agency"], ["c3", "Idle Co"]]) {
      await w.client.query(`INSERT INTO ${NAMESPACE}.crm_companies (id, company_id, name, lifecycle, updated_at) VALUES ($1, $2, $3, 'customer', now())`, [id, A, name]);
    }
    await rememberClientProjects(w.ctx, A, { clientKind: "company", clientRef: "c1", projectIds: [P.velox, P.seo], updatedAt: NOW });
    await rememberClientProjects(w.ctx, A, { clientKind: "company", clientRef: "c2", projectIds: [P.seo, P.other], updatedAt: NOW });
    const out = await call(w, { month: "2026-12" });
    const clients = out.data.rows.filter((r) => r.kind === "client");
    expect(clients.map((r) => [r.key, r.label])).toEqual([
      ["company:c1", "Velox Ltd"],
      ["company:c2", "Agency"],
    ]);
    expect(clients[0]).toMatchObject({ runs: 2, cashUsd: 11.55, cashOther: { EUR: 5000 }, generations: 2 });
    // c2 links B's project id too: it is not a project of A, so nothing of B is added.
    expect(clients[1]).toMatchObject({ runs: 0, cashUsd: 0.95 });
    expect(out.data.sharedProjects).toEqual([{ projectId: P.seo, label: "SEO", clients: ["Agency", "Velox Ltd"] }]);
    // The ad spend was read (none this month): no ad cell says "not yet attributed".
    expect(out.data.markdown).not.toContain("not yet attributed");
  });

  it("every statement the report ran passed the host's read rules and names no per-person column", async () => {
    const w = await make();
    await seed(w);
    const before = w.pg.statements.length;
    await projectCostReport(w.env, A, "2026-12");
    const ledgerReads = w.pg.statements.slice(before).filter((s) => /public\.(finance_events|cost_events|heartbeat_runs)/.test(s));
    expect(ledgerReads.length).toBe(4);
    for (const sql of ledgerReads) expect(sql).not.toMatch(/\b(responsible_user_id|description|agent_id)\b/);
  });
});
