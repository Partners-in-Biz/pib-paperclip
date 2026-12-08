import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, authUsers, companies, companyMemberships, costEvents, createDb, financeEvents, heartbeatRuns } from "@paperclipai/db";
import { addCents } from "@paperclipai/shared";
import { costService } from "../services/costs.ts";
import { financeService } from "../services/finance.ts";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-16289 (PAR-16278 Stage 3, server): `costs.byUser` buckets against fixed
 * numbers. Window 10 Nov - 20 Nov 2026 (10 days), prior window 31 Oct - 10 Nov.
 *
 * Current window, billed (LLM + external net), cents:
 *   alice  0 + (400 - 100) = 300   notional 150, 1 unpriced run (malformed)
 *   bob  300 + 200 (run fallback) = 500   1 unpriced run (session_cumulative)
 *   erin  40 + 0 = 40
 *   dave (suspended) 100
 *   Unattributed: 50 (local-board run) + 25 (non-member run) + 70 (no person) + 30 (local-board event) = 175
 *   carol: active, no spend.
 * LLM 515 = costs.summary; external 600 = finance.summary USD net; billed 1115.
 */

const support = await getEmbeddedPostgresTestSupport();

describe("costs by-user buckets database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("costs.byUser buckets, team summary and prior period", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let companyId = "";
  const range = { from: new Date("2026-11-10T00:00:00.000Z"), to: new Date("2026-11-20T00:00:00.000Z") };
  const inWindow = new Date("2026-11-15T12:00:00.000Z");
  const priorDay = new Date("2026-11-05T12:00:00.000Z");
  const [alice, bob, carol, dave, erin] = ["alice", "bob", "carol", "dave", "erin"].map(name => `${name}-${randomUUID()}`);

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-costs-by-user-buckets-");
    db = createDb(tempDb.connectionString);
    const [company] = await db.insert(companies).values({ name: "Buckets", issuePrefix: `B${randomUUID().slice(0, 6).toUpperCase()}` }).returning();
    companyId = company!.id;
    const [agent] = await db.insert(agents).values({ companyId, name: "Worker", adapterType: "process", adapterConfig: {} }).returning();
    const agentId = agent!.id;
    const now = new Date();
    await db.insert(authUsers).values([alice, bob, carol, dave, erin].map(id => ({ id, name: id.split("-")[0]!, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([
      ...[alice, bob, carol, erin].map(principalId => ({ companyId, principalType: "user", principalId, status: "active", membershipRole: "member" })),
      { companyId, principalType: "user", principalId: dave, status: "suspended", membershipRole: "member" },
      { companyId, principalType: "user", principalId: "local-board", status: "active", membershipRole: "owner" },
    ]);

    const run = async (responsibleUserId: string | null, usageJson: Record<string, unknown> | null) => {
      const [row] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "succeeded", responsibleUserId, usageJson }).returning();
      return row!.id;
    };
    const r1 = await run(alice, { cacheAdjustedCostUsd: 1.5, costUsd: 2 });
    const r2 = await run(alice, { costUsd: "1.2.3" });
    const r3 = await run(bob, { costUsd: 9, usageSource: "session_cumulative" });
    const r4 = await run(bob, { costUsd: 3 });
    const r5 = await run("local-board", null);
    const r6 = await run(`stranger-${randomUUID()}`, null);
    const r7 = await run(dave, null);
    const r8 = await run(erin, null);
    const r9 = await run(alice, null);

    const cost = (heartbeatRunId: string | null, costCents: number, occurredAt: Date, extra: Partial<typeof costEvents.$inferInsert> = {}) => ({
      companyId, agentId, heartbeatRunId, provider: "anthropic", biller: "anthropic", billingType: "metered_api", model: "claude",
      costCents, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, occurredAt, ...extra,
    });
    const flat = { billingType: "subscription_included" };
    await db.insert(costEvents).values([
      // Two flat events on one run: its list price counts once.
      cost(r1, 0, inWindow, { ...flat, inputTokens: 60, cachedInputTokens: 50, outputTokens: 10 }),
      cost(r1, 0, inWindow, { ...flat, inputTokens: 40 }),
      cost(r2, 0, inWindow, flat),
      cost(r3, 0, inWindow, flat),
      // At `from` exactly: current window, never the prior one.
      cost(r4, 300, range.from, { inputTokens: 200, outputTokens: 40 }),
      cost(r5, 50, inWindow),
      cost(r6, 25, inWindow),
      cost(r7, 100, inWindow),
      cost(r8, 40, inWindow),
      cost(r9, 120, priorDay),
      cost(r9, 999, new Date("2026-11-25T00:00:00.000Z")),
    ]);

    const fe = (amountCents: number, extra: Partial<typeof financeEvents.$inferInsert>) => ({
      companyId, biller: "higgsfield", eventKind: "inference_charge", direction: "debit", amountCents, currency: "USD", estimated: false, occurredAt: inWindow, ...extra,
    });
    await db.insert(financeEvents).values([
      fe(400, { responsibleUserId: alice, estimated: true }),
      fe(100, { responsibleUserId: alice, direction: "credit", estimated: true }),
      fe(200, { heartbeatRunId: r4, biller: "gemini" }),
      fe(10_000, { responsibleUserId: alice, currency: "ZAR" }),
      fe(5_000, { responsibleUserId: alice, metadataJson: { source: "provider_cost_report" } }),
      fe(70, {}),
      fe(30, { responsibleUserId: "local-board" }),
      fe(80, { responsibleUserId: alice, occurredAt: new Date("2026-11-01T00:00:00.000Z") }),
      fe(7_777, { responsibleUserId: bob, occurredAt: new Date("2026-10-30T00:00:00.000Z") }),
    ]);
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  const byId = (report: Awaited<ReturnType<ReturnType<typeof costService>["byUser"]>>) =>
    new Map(report.rows.map(row => [row.userId, row]));

  it("reconciles LLM rows with costs.summary and external rows with finance.summary (USD net)", async () => {
    const report = await costService(db).byUser(companyId, range);
    const llm = report.rows.reduce((sum, row) => sum + row.costCents, 0);
    const external = report.rows.reduce((sum, row) => sum + row.externalCostCents, 0);
    expect(llm).toBe((await costService(db).summary(companyId, range)).spendCents);
    expect(llm).toBe(515);
    // The ZAR and provider_cost_report events change neither total.
    expect(external).toBe((await financeService(db).summary(companyId, range)).netCents);
    expect(external).toBe(600);
    expect(report.team.companyTotalBilledCents).toBe(1115);
    expect(report.rows.reduce((sum, row) => sum + row.totalBilledCents, 0)).toBe(1115);
  });

  // PAR-16728: the same reconciliation on exact strings, so a rounding drift
  // in numeric(24,7) amounts (Studio 6.25 c per credit, Voice micro-USD) shows.
  it("reconciles exact strings: rows + Unattributed against costs.summary and finance.summary netCentsExact", async () => {
    const report = await costService(db).byUser(companyId, range);
    const costSummary = await costService(db).summary(companyId, range);
    const financeSummary = await financeService(db).summary(companyId, range);
    expect(report.rows.every(row => row.notionalCentsExact !== undefined && row.externalCostCentsExact !== undefined && row.totalBilledCentsExact !== undefined)).toBe(true);
    expect(addCents(...report.rows.map(row => row.costCentsExact))).toBe(costSummary.spendCentsExact);
    expect(addCents(...report.rows.map(row => row.externalCostCentsExact!))).toBe(financeSummary.netCentsExact);
    const billed = addCents(costSummary.spendCentsExact!, financeSummary.netCentsExact);
    expect(addCents(...report.rows.map(row => row.totalBilledCentsExact!))).toBe(billed);
    expect(report.team.companyTotalBilledCentsExact).toBe(billed);
    expect(report.team.companyTotalNotionalCentsExact).toBe(addCents(...report.rows.map(row => row.notionalCentsExact!)));
    for (const row of report.rows) {
      expect(row.totalBilledCentsExact).toBe(addCents(row.costCentsExact, row.externalCostCentsExact!));
      expect(addCents(...row.externalByBiller.map(biller => biller.netCentsExact!))).toBe(row.externalCostCentsExact);
    }
  });

  it("keeps sub-cent amounts exact (6.25 c per credit, micro-USD)", async () => {
    const [company] = await db.insert(companies).values({ name: "Fractions", issuePrefix: `F${randomUUID().slice(0, 6).toUpperCase()}` }).returning();
    const fractionCompanyId = company!.id;
    const person = `frank-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({ id: person, name: "frank", email: `${person}@example.test`, emailVerified: true, createdAt: now, updatedAt: now });
    await db.insert(companyMemberships).values({ companyId: fractionCompanyId, principalType: "user", principalId: person, status: "active", membershipRole: "member" });
    const fe = (amountCents: string, biller: string) => ({
      companyId: fractionCompanyId, biller, eventKind: "inference_charge", direction: "debit", amountCents, currency: "USD", estimated: false, occurredAt: inWindow, responsibleUserId: person,
    });
    // Three Studio credits at 6.25 c, plus 1 micro-USD (0.0001 c) and 0.1 + 0.2 c from Voice.
    await db.insert(financeEvents).values([fe("6.25", "higgsfield"), fe("6.25", "higgsfield"), fe("6.25", "higgsfield"), fe("0.0001", "gemini"), fe("0.1", "gemini"), fe("0.2", "gemini")] as never);
    const report = await costService(db).byUser(fractionCompanyId, range);
    const row = byId(report).get(person)!;
    expect(row.externalCostCentsExact).toBe("19.0501000");
    expect(row.totalBilledCentsExact).toBe("19.0501000");
    expect(row.externalByBiller.map(biller => [biller.biller, biller.netCentsExact])).toEqual([["higgsfield", "18.7500000"], ["gemini", "0.3001000"]]);
    expect(report.team.companyTotalBilledCentsExact).toBe((await financeService(db).summary(fractionCompanyId, range)).netCentsExact);
  });

  it("splits each person's buckets and folds local-board, non-members and missing people into Unattributed", async () => {
    const rows = byId(await costService(db).byUser(companyId, range));
    expect(rows.get(alice)).toMatchObject({
      costCents: 0, notionalCents: 150, notionalUnpricedRunCount: 1, externalCostCents: 300, externalEstimatedCents: 300,
      externalByBiller: [{ biller: "higgsfield", netCents: 300, estimated: true }],
      // Notional never enters the billed total.
      totalBilledCents: 300, runCount: 2, inputTokens: 100, cachedInputTokens: 50, outputTokens: 10,
    });
    // Event with no person but a run falls to the run's person; session_cumulative is not summed.
    expect(rows.get(bob)).toMatchObject({
      costCents: 300, notionalCents: 0, notionalUnpricedRunCount: 1, externalCostCents: 200, externalEstimatedCents: 0,
      externalByBiller: [{ biller: "gemini", netCents: 200, estimated: false }], totalBilledCents: 500,
    });
    expect(rows.get(dave)).toMatchObject({ userName: "dave", totalBilledCents: 100 });
    expect(rows.get(null)).toMatchObject({ costCents: 75, externalCostCents: 100, totalBilledCents: 175 });
    expect(rows.get(carol)).toMatchObject({ totalBilledCents: 0, notionalCents: 0, externalByBiller: [], shareOfBilledPct: 0 });
    expect(rows.has("local-board")).toBe(false);
  });

  it("computes team figures, exact shares and the prior window from fixed numbers", async () => {
    const report = await costService(db).byUser(companyId, range);
    const rows = byId(report);
    // Active members with billed > 0: erin 40, alice 300, bob 500 (dave is suspended).
    expect(report.team).toEqual({
      avgBilledCents: 280, medianBilledCents: 300, avgNotionalCents: 150,
      companyTotalBilledCents: 1115, companyTotalNotionalCents: 150, notionalUnpricedRunCount: 2,
      companyTotalBilledCentsExact: "1115.0000000", companyTotalNotionalCentsExact: "150.0000000",
    });
    expect(rows.get(alice)!.shareOfBilledPct).toBe((300 * 100) / 1115);
    expect(rows.get(null)!.shareOfBilledPct).toBe((175 * 100) / 1115);
    expect(report.rows.reduce((sum, row) => sum + row.shareOfBilledPct, 0)).toBeCloseTo(100, 10);
    expect(rows.get(alice)!.shareOfTokensPct).toBe(40);
    expect(rows.get(bob)!.shareOfTokensPct).toBe(60);
    // Prior window 31 Oct - 10 Nov (exclusive): alice 120 LLM + 80 external.
    expect(rows.get(alice)!.prevPeriodBilledCents).toBe(200);
    expect(rows.get(bob)!.prevPeriodBilledCents).toBe(0);
    expect(rows.get(null)!.prevPeriodBilledCents).toBe(0);
    expect(report.rows.map(row => row.userId)).toEqual([bob, alice, null, dave, erin, carol]);
  });

  it("prevPeriodBilledCents equals costs.summary + finance.summary of the prior window", async () => {
    const report = await costService(db).byUser(companyId, range);
    // Prior window: same length, ends just before `from` (the summaries' `to` is inclusive).
    const prior = { from: new Date(2 * range.from.getTime() - range.to.getTime()), to: new Date(range.from.getTime() - 1) };
    const priorBilled = addCents(
      (await costService(db).summary(companyId, prior)).spendCentsExact!,
      (await financeService(db).summary(companyId, prior)).netCentsExact,
    );
    expect(priorBilled).toBe("200.0000000");
    expect(addCents(...report.rows.map(row => row.prevPeriodBilledCentsExact!))).toBe(priorBilled);
    expect(report.rows.reduce((sum, row) => sum + row.prevPeriodBilledCents!, 0)).toBe(Number(priorBilled));
  });

  it("gives no prior period for an unbounded range", async () => {
    for (const unbounded of [{ allTime: true }, { from: range.from }]) {
      const report = await costService(db).byUser(companyId, unbounded);
      expect(report.rows.length).toBeGreaterThan(0);
      expect(report.rows.every(row => row.prevPeriodBilledCents === null && row.prevPeriodBilledCentsExact === null)).toBe(true);
    }
  });
});
