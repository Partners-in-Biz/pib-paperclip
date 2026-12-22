import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginFinanceEventInput } from "@paperclipai/plugin-sdk";
import { financeEventOf, syncFinance, type LedgerFinanceRow } from "../src/finance-emit.js";
import { USD_PER_CREDIT } from "../src/seedance-price.js";
import manifest from "../src/manifest.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";

const CO = "11111111-1111-4111-8111-111111111111";
const OFF = "22222222-2222-4222-8222-222222222222";

const available = await embeddedAvailable();
let pg: Pg;

beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);

afterAll(async () => {
  if (available) await pg?.stop();
});

type Recorder = (input: PluginFinanceEventInput) => Promise<{ id: string; created: boolean }>;

function makeCtx(recordEvent: Recorder, config: Record<string, Record<string, unknown>> = {}): PluginContext {
  return {
    db: pg.db,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    config: { get: async (companyId?: string) => config[companyId ?? ""] ?? {} },
    finance: { recordEvent },
  } as unknown as PluginContext;
}

const ns = () => pg.db.namespace;

async function generation(id: string, fields: { company?: string; provider?: string; user?: string | null; acting?: string | null; agent?: string | null; run?: string | null; project?: string | null; issue?: string | null; params?: object } = {}) {
  await pg.db.execute(
    `INSERT INTO ${ns()}.generations (id, group_id, company_id, provider, model, prompt, period, estimated_credits, user_id, acting_user_id, agent_id, run_id, project_id, issue_id, params)
     VALUES ($1, $1, $2, $3, 'm', 'p', '2026-12', 1, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
    [id, fields.company ?? CO, fields.provider ?? "higgsfield", fields.user ?? null, fields.acting ?? null, fields.agent ?? null, fields.run ?? null, fields.project ?? null, fields.issue ?? null, JSON.stringify(fields.params ?? {})],
  );
}

async function ledger(generationId: string, kind: string, credits: number, at: string, company = CO) {
  await pg.db.execute(
    `INSERT INTO ${ns()}.credit_ledger (generation_id, kind, company_id, period, credits, created_at) VALUES ($1, $2, $3, '2026-12', $4, $5)`,
    [generationId, kind, company, credits, at],
  );
}

const row = (over: Partial<LedgerFinanceRow> = {}): LedgerFinanceRow => ({
  generation_id: "g1",
  kind: "reserve",
  company_id: CO,
  credits: "8",
  created_at: "2026-12-02T10:00:00.000Z",
  provider: "higgsfield",
  model: "m",
  params: {},
  user_id: null,
  acting_user_id: null,
  agent_id: null,
  run_id: null,
  project_id: null,
  issue_id: null,
  ...over,
});

describe("financeEventOf (mapping)", () => {
  it("maps reserve to a debit, refund to a credit, and adjust by its sign", () => {
    expect(financeEventOf(row({ kind: "reserve", credits: "8" })).direction).toBe("debit");
    expect(financeEventOf(row({ kind: "refund", credits: "-8" })).direction).toBe("credit");
    expect(financeEventOf(row({ kind: "adjust", credits: "2" })).direction).toBe("debit");
    expect(financeEventOf(row({ kind: "adjust", credits: "-2" })).direction).toBe("credit");
  });

  it("prices |credits| x USD_PER_CREDIT x 100 cents, estimated, never negative", () => {
    const refund = financeEventOf(row({ kind: "refund", credits: "-8" }));
    expect(refund.amountCents).toBeCloseTo(8 * USD_PER_CREDIT * 100, 6);
    expect(refund.amountCents).toBe(50);
    expect(refund.estimated).toBe(true);
    expect(refund.currency).toBe("USD");
  });

  it("uses the key, kind, biller, category and stored timestamp", () => {
    const media = financeEventOf(row({ generation_id: "abc", kind: "adjust", provider: "gemini", created_at: new Date("2026-12-02T10:00:00Z") }));
    expect(media).toMatchObject({ idempotencyKey: "studio:abc:adjust", eventKind: "inference_charge", biller: "gemini", occurredAt: "2026-12-02T10:00:00.000Z", metadataJson: { category: "studio_media" } });
    expect(financeEventOf(row({ params: { kind: "write" } })).metadataJson).toMatchObject({ category: "studio_text" });
    expect(financeEventOf(row({ params: JSON.stringify({ kind: "write" }) })).metadataJson).toMatchObject({ category: "studio_text" });
  });

  it("attributes to user_id, else acting_user_id, else the run with no user", () => {
    expect(financeEventOf(row({ user_id: "u1", acting_user_id: "u2", run_id: "r1" }))).toMatchObject({ responsibleUserId: "u1" });
    expect(financeEventOf(row({ user_id: "u1", run_id: "r1" })).heartbeatRunId).toBeUndefined();
    expect(financeEventOf(row({ acting_user_id: "u2", run_id: "r1" }))).toMatchObject({ responsibleUserId: "u2" });
    const none = financeEventOf(row({ run_id: "r1" }));
    expect(none.responsibleUserId).toBeNull();
    expect(none.heartbeatRunId).toBe("r1");
  });

  it("carries agent, project and issue when present, null otherwise", () => {
    expect(financeEventOf(row({ agent_id: "a", project_id: "p", issue_id: "i" }))).toMatchObject({ agentId: "a", projectId: "p", issueId: "i" });
    expect(financeEventOf(row())).toMatchObject({ agentId: null, projectId: null, issueId: null });
  });

  it("is deterministic: the same row gives the same event", () => {
    expect(financeEventOf(row())).toEqual(financeEventOf(row()));
  });
});

describe("manifest", () => {
  it("asks for finance.events.create and declares the sync job", () => {
    expect(manifest.capabilities).toContain("finance.events.create");
    expect(manifest.jobs?.map((j) => j.jobKey)).toContain("sync-finance");
  });
});

describe.skipIf(!available)("syncFinance (real Postgres)", () => {
  it("has a cutover row from the migration and a partial index on unsynced rows", async () => {
    const state = await pg.db.query(`SELECT cutover FROM ${ns()}.finance_emit_state WHERE id = 1`);
    expect(state).toHaveLength(1);
    const idx = await pg.db.query(`SELECT indexdef FROM pg_indexes WHERE schemaname = '${ns()}' AND indexname = 'credit_ledger_finance_unsynced'`);
    expect(idx[0]?.indexdef).toContain("finance_synced_at IS NULL");
  });

  it("sends new rows once, skips pre-cutover rows, and attributes by order", async () => {
    await pg.db.execute(`UPDATE ${ns()}.finance_emit_state SET cutover = '2026-12-01T00:00:00Z' WHERE id = 1`, []);
    await generation("old", { user: "u0" });
    await ledger("old", "reserve", 4, "2026-11-30T23:00:00Z");
    await generation("g-user", { user: "u1", acting: "u9", agent: "ag", project: "pr", issue: "is", provider: "higgsfield" });
    await ledger("g-user", "reserve", 8, "2026-12-02T10:00:00Z");
    await ledger("g-user", "refund", -8, "2026-12-02T10:05:00Z");
    await generation("g-acting", { acting: "u2" });
    await ledger("g-acting", "reserve", 2, "2026-12-02T11:00:00Z");
    await ledger("g-acting", "adjust", -0.5, "2026-12-02T11:05:00Z");
    await generation("g-run", { run: "run-1", agent: "ag", provider: "gemini", params: { kind: "write" } });
    await ledger("g-run", "reserve", 1, "2026-12-02T12:00:00Z");
    await ledger("g-run", "adjust", 0, "2026-12-02T12:05:00Z");

    const sent: PluginFinanceEventInput[] = [];
    const ctx = makeCtx(async (e) => (sent.push(e), { id: "x", created: true }));
    expect((await syncFinance(ctx)).sent).toBe(5);
    expect(sent.map((e) => e.idempotencyKey)).toEqual(["studio:g-user:reserve", "studio:g-user:refund", "studio:g-acting:reserve", "studio:g-acting:adjust", "studio:g-run:reserve"]);
    expect(sent[0]).toMatchObject({ direction: "debit", responsibleUserId: "u1", agentId: "ag", projectId: "pr", issueId: "is", biller: "higgsfield", amountCents: 50, occurredAt: "2026-12-02T10:00:00.000Z" });
    expect(sent[1]).toMatchObject({ direction: "credit", amountCents: 50 });
    expect(sent[2]).toMatchObject({ responsibleUserId: "u2" });
    expect(sent[3]).toMatchObject({ direction: "credit", responsibleUserId: "u2", amountCents: 3.125 });
    expect(sent[4]).toMatchObject({ responsibleUserId: null, heartbeatRunId: "run-1", biller: "gemini", metadataJson: { category: "studio_text" } });

    // Nothing left to send, the old row and the zero row never go.
    expect((await syncFinance(ctx)).sent).toBe(0);
    expect(sent).toHaveLength(5);
    const left = await pg.db.query(`SELECT generation_id FROM ${ns()}.credit_ledger WHERE finance_synced_at IS NULL ORDER BY generation_id`);
    expect(left.map((r) => r.generation_id)).toEqual(["g-run", "old"]);
  });

  it("a failing host call never throws, leaves the row unsynced, and the next tick sends it", async () => {
    await generation("g-fail", { user: "u3" });
    await ledger("g-fail", "reserve", 3, "2026-12-03T09:00:00Z");
    let fail = true;
    const recordEvent = vi.fn(async () => {
      if (fail) throw new Error("host down");
      return { id: "x", created: true };
    });
    const ctx = makeCtx(recordEvent);
    await expect(syncFinance(ctx)).resolves.toEqual({ sent: 0 });
    const pending = () => pg.db.query(`SELECT count(*)::text AS n FROM ${ns()}.credit_ledger WHERE generation_id = 'g-fail' AND finance_synced_at IS NULL`);
    expect((await pending())[0]!.n).toBe("1");
    fail = false;
    expect((await syncFinance(ctx)).sent).toBe(1);
    expect((await pending())[0]!.n).toBe("0");
  });

  it("a host with no finance client never throws either", async () => {
    await generation("g-nofin", { user: "u3" });
    await ledger("g-nofin", "reserve", 3, "2026-12-03T10:00:00Z");
    const ctx = makeCtx(async () => ({ id: "x", created: true }));
    (ctx as unknown as { finance: unknown }).finance = undefined;
    await expect(syncFinance(ctx)).resolves.toEqual({ sent: 0 });
  });

  it("a settings flag financeEmit=false sends nothing for that company", async () => {
    await generation("g-off", { company: OFF, user: "u4" });
    await ledger("g-off", "reserve", 3, "2026-12-03T11:00:00Z", OFF);
    const sent: PluginFinanceEventInput[] = [];
    const ctx = makeCtx(async (e) => (sent.push(e), { id: "x", created: true }), { [OFF]: { financeEmit: false } });
    await syncFinance(ctx);
    expect(sent.map((e) => e.companyId)).not.toContain(OFF);
    const off = await pg.db.query(`SELECT count(*)::text AS n FROM ${ns()}.credit_ledger WHERE generation_id = 'g-off' AND finance_synced_at IS NULL`);
    expect(off[0]!.n).toBe("1");
  });

  it("applies the cutover per generation: a refund of a reserve from before the cutover is never sent alone", async () => {
    await pg.db.execute(`UPDATE ${ns()}.finance_emit_state SET cutover = '2026-12-04T00:00:00Z' WHERE id = 1`, []);
    await generation("g-straddle", { user: "u5" });
    await ledger("g-straddle", "reserve", 6, "2026-12-03T23:59:00Z");
    await ledger("g-straddle", "refund", -6, "2026-12-04T00:01:00Z");
    await ledger("g-straddle", "adjust", 1, "2026-12-04T00:02:00Z");
    await generation("g-after", { user: "u5" });
    await ledger("g-after", "reserve", 6, "2026-12-04T00:00:00Z");
    await ledger("g-after", "refund", -6, "2026-12-04T00:03:00Z");
    const sent: PluginFinanceEventInput[] = [];
    await syncFinance(makeCtx(async (e) => (sent.push(e), { id: "x", created: true })));
    const keys = sent.map((e) => e.idempotencyKey);
    expect(keys.filter((k) => k.includes("g-straddle"))).toEqual([]);
    expect(keys.filter((k) => k.includes("g-after"))).toEqual(["studio:g-after:reserve", "studio:g-after:refund"]);
  });

  it("parks a row the host keeps rejecting after 5 attempts, keeps its error, and still sends newer rows", async () => {
    await generation("g-poison", { agent: "gone" });
    await ledger("g-poison", "reserve", 2, "2026-12-05T09:00:00Z");
    await generation("g-fine", { user: "u6" });
    await ledger("g-fine", "reserve", 2, "2026-12-05T09:01:00Z");
    const sent: string[] = [];
    const recordEvent = vi.fn(async (e: PluginFinanceEventInput) => {
      if (e.idempotencyKey === "studio:g-poison:reserve") throw Object.assign(new Error("agent not found"), { data: { httpStatus: 422 } });
      sent.push(e.idempotencyKey);
      return { id: "x", created: true };
    });
    const ctx = makeCtx(recordEvent);
    for (let i = 0; i < 6; i += 1) await syncFinance(ctx);
    expect(sent).toContain("studio:g-fine:reserve");
    const poison = await pg.db.query(
      `SELECT finance_attempts, finance_error, finance_synced_at FROM ${ns()}.credit_ledger WHERE generation_id = 'g-poison'`,
    );
    expect(poison[0]).toMatchObject({ finance_attempts: 5, finance_error: "422: agent not found", finance_synced_at: null });
    expect(recordEvent.mock.calls.filter(([e]) => e.idempotencyKey === "studio:g-poison:reserve")).toHaveLength(5);
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining("parked"), expect.objectContaining({ outbox: `studio:${CO}`, parked: 1 }));
  });

  it("visits every company when more than 100 have rows to send", async () => {
    const companies = Array.from({ length: 105 }, (_, i) => `c${String(i).padStart(3, "0")}0000-0000-4000-8000-000000000000`);
    for (const [i, company] of companies.entries()) {
      await generation(`g-many-${i}`, { company, user: "u7" });
      await ledger(`g-many-${i}`, "reserve", 1, "2026-12-05T10:00:00Z", company);
    }
    const sent: PluginFinanceEventInput[] = [];
    await syncFinance(makeCtx(async (e) => (sent.push(e), { id: "x", created: true })));
    expect(new Set(sent.filter((e) => e.idempotencyKey.startsWith("studio:g-many-")).map((e) => e.companyId))).toEqual(new Set(companies));
  });
});
