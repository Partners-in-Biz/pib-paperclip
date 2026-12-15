import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { agents, authUsers, companies, companyMemberships, costEvents, createDb, heartbeatRuns, projects } from "@paperclipai/db";
import { addCents, type CostByUserProjectRow } from "@paperclipai/shared";
import { costService } from "../services/costs.ts";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-20142 (plan PAR-20114 T1, Q12, Q15, Q16): `costs.byUserProject` on a real
 * database. Window 10 Nov - 20 Nov 2026, prior window 31 Oct - 10 Nov (exclusive end).
 *
 * Runs (person = the run's responsible user unless the event says otherwise):
 *   rSpan   alice  PX (foreign, 11 Nov, 30c)  P2 (12 Nov, flat)  P1 (14 Nov, 100c)  list price 200c
 *           -> home P2 (PX skipped); LLM 30 at No project, 0 at P2, 100 at P1; notional 200 at P2.
 *   rNotion bob    one decision event of alice at P3 (flat, 0c)   list price 300c
 *           -> alice: LLM + run at P3; bob: notional 300 at P3 with no LLM cell there.
 *   rTwo    alice  P1 10c (alice) + fast_response of bob at P1 5c -> one run for alice and one for bob at P1.
 *   rFrom   bob    P2 40c at exactly `from`; P2 7c on 9 Nov (prior only).
 *   rForgn  erin   PX only (flat, 9c), list price 100c -> home is No project.
 *   rBoard  local-board, no project, 25c -> Unattributed.
 *   no run  P1 15c -> Unattributed, no run.
 */

const support = await getEmbeddedPostgresTestSupport();

describe("costs.byUserProject database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("costs.byUserProject cells, homes, prior and snapshot", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let companyId = "";
  let agentId = "";
  let p1 = "", p2 = "", p3 = "", px = "";
  let rTwo = "";
  const range = { from: new Date("2026-11-10T00:00:00.000Z"), to: new Date("2026-11-20T00:00:00.000Z") };
  const day = (d: number, hour = 12) => new Date(Date.UTC(2026, 10, d, hour));
  const [alice, bob, carol, erin] = ["alice", "bob", "carol", "erin"].map(name => `${name}-${randomUUID()}`);

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-costs-by-user-project-");
    db = createDb(tempDb.connectionString);
    const suffix = randomUUID().slice(0, 5).toUpperCase();
    const [company, other] = await db.insert(companies).values([
      { name: "Projects", issuePrefix: `P${suffix}` },
      { name: "Foreign", issuePrefix: `F${suffix}` },
    ]).returning();
    companyId = company!.id;
    const [agent] = await db.insert(agents).values({ companyId, name: "Worker", adapterType: "process", adapterConfig: {} }).returning();
    agentId = agent!.id;
    const [a, b, c, x] = await db.insert(projects).values([
      { companyId, name: "Alpha" }, { companyId, name: "Beta" }, { companyId, name: "Gamma" },
      { companyId: other!.id, name: "Foreign project" },
    ]).returning();
    [p1, p2, p3, px] = [a!.id, b!.id, c!.id, x!.id];
    const now = new Date();
    await db.insert(authUsers).values([alice, bob, carol, erin].map(id => ({ id, name: id.split("-")[0]!, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([
      ...[alice, bob, carol, erin].map(principalId => ({ companyId, principalType: "user", principalId, status: "active", membershipRole: "member" })),
      { companyId, principalType: "user", principalId: "local-board", status: "active", membershipRole: "owner" },
    ]);

    const run = async (responsibleUserId: string, usageJson: Record<string, unknown> | null) => {
      const [row] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "succeeded", responsibleUserId, usageJson }).returning();
      return row!.id;
    };
    const rSpan = await run(alice, { costUsd: 2 });
    const rNotion = await run(bob, { costUsd: 3 });
    rTwo = await run(alice, null);
    const rFrom = await run(bob, null);
    const rForgn = await run(erin, { costUsd: 1 });
    const rBoard = await run("local-board", null);

    const cost = (heartbeatRunId: string | null, projectId: string | null, costCents: number, occurredAt: Date, extra: Partial<typeof costEvents.$inferInsert> = {}) => ({
      companyId, agentId, heartbeatRunId, projectId, provider: "anthropic", biller: "anthropic", billingType: "metered_api", model: "claude",
      costCents, inputTokens: 10, cachedInputTokens: 2, outputTokens: 3, occurredAt, ...extra,
    });
    const flat = { billingType: "subscription_included" };
    await db.insert(costEvents).values([
      cost(rSpan, px, 30, day(11)),
      cost(rSpan, p2, 0, day(12), flat),
      cost(rSpan, p1, 100, day(14)),
      cost(rNotion, p3, 0, day(13), { ...flat, usageKind: "decision", responsibleUserId: alice }),
      cost(rTwo, p1, 10, day(15)),
      cost(rTwo, p1, 5, day(15, 13), { usageKind: "fast_response", responsibleUserId: bob }),
      cost(rFrom, p2, 40, range.from),
      cost(rFrom, p2, 7, day(9)),
      cost(rForgn, px, 9, day(16), flat),
      cost(rBoard, null, 25, day(16)),
      cost(null, p1, 15, day(17)),
    ]);
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  const cell = (rows: CostByUserProjectRow[], userId: string | null, projectId: string | null) =>
    rows.find(row => row.userId === userId && row.projectId === projectId);

  it("(1) members deep-equals costs.byUser on the same fixtures", async () => {
    const report = await costService(db).byUserProject(companyId, range);
    expect(report.members).toEqual(await costService(db).byUser(companyId, range));
    // The default range (current UTC month) too.
    expect((await costService(db).byUserProject(companyId)).members).toEqual(await costService(db).byUser(companyId));
  });

  it("(2) per person, the project cells sum exactly to the members row", async () => {
    const { members, projects: cells } = await costService(db).byUserProject(companyId, range);
    for (const member of members.rows) {
      const mine = cells.filter(row => row.userId === member.userId);
      const sum = (pick: (row: CostByUserProjectRow) => number) => mine.reduce((total, row) => total + pick(row), 0);
      expect(addCents(...mine.map(row => row.costCentsExact))).toBe(member.costCentsExact);
      expect(addCents(...mine.map(row => row.notionalCentsExact))).toBe(member.notionalCentsExact);
      expect(sum(row => row.eventCount)).toBe(member.eventCount);
      expect(sum(row => row.inputTokens)).toBe(member.inputTokens);
      expect(sum(row => row.cachedInputTokens)).toBe(member.cachedInputTokens);
      expect(sum(row => row.outputTokens)).toBe(member.outputTokens);
      expect(sum(row => row.runCount)).toBe(member.runCount);
      expect(sum(row => row.notionalUnpricedRunCount)).toBe(member.notionalUnpricedRunCount);
    }
    // Every cell belongs to a members row (Unattributed included), and carol (idle) has none.
    const people = new Set(members.rows.map(row => row.userId));
    expect(cells.every(row => people.has(row.userId))).toBe(true);
    expect(cells.some(row => row.userId === carol)).toBe(false);
    expect(members.rows.find(row => row.userId === alice)?.runCount).toBe(3);
  });

  it("(3) a run spanning two projects counts once per person, under its home project", async () => {
    const { projects: cells } = await costService(db).byUserProject(companyId, range);
    // rSpan: events at P2 (earliest in-company) and P1; run and notional at P2 only.
    expect(cell(cells, alice, p2)).toMatchObject({ runCount: 1, notionalCentsExact: "200.0000000", costCents: 0, eventCount: 1 });
    // P1 holds rSpan's 100c but not the run; alice's run at P1 is rTwo.
    expect(cell(cells, alice, p1)).toMatchObject({ runCount: 1, costCents: 110, eventCount: 2, notionalCents: 0 });
  });

  it("(4) a foreign project id is never a home and counts as No project for tokens", async () => {
    const { projects: cells, projectPrior } = await costService(db).byUserProject(companyId, range);
    expect(cells.some(row => row.projectId === px)).toBe(false);
    expect(projectPrior!.some(row => row.projectId === px)).toBe(false);
    // rSpan's earliest event (PX, 30c) is under No project; its run went to P2.
    expect(cell(cells, alice, null)).toMatchObject({ costCents: 30, eventCount: 1, inputTokens: 10, runCount: 0, projectName: null });
    // rForgn has only a foreign project: its run and notional are under No project.
    expect(cell(cells, erin, null)).toMatchObject({ runCount: 1, notionalCentsExact: "100.0000000", costCents: 9 });
  });

  it("(5) notional at a project where the person has no LLM cell (full outer join)", async () => {
    const { projects: cells } = await costService(db).byUserProject(companyId, range);
    // rNotion's only event is alice's decision event; the run's person is bob.
    expect(cell(cells, bob, p3)).toEqual({
      userId: bob, projectId: p3, projectName: "Gamma",
      eventCount: 0, estimatedEventCount: 0, unpricedEventCount: 0, costCents: 0, costCentsExact: "0.0000000",
      inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, runCount: 0,
      notionalCents: 300, notionalCentsExact: "300.0000000", notionalUnpricedRunCount: 0,
    });
    expect(cell(cells, alice, p3)).toMatchObject({ runCount: 1, eventCount: 1, notionalCents: 0 });
  });

  it("(6) a run with two persons counts once for each; the project runCount is the per-person sum", async () => {
    const { projects: cells } = await costService(db).byUserProject(companyId, range);
    expect(cell(cells, alice, p1)?.runCount).toBe(1);
    expect(cell(cells, bob, p1)).toMatchObject({ runCount: 1, costCents: 5 });
    const p1Runs = cells.filter(row => row.projectId === p1).reduce((total, row) => total + row.runCount, 0);
    // Distinct runs homed at P1: rTwo only. Per-person sum: alice + bob.
    expect(p1Runs).toBe(2);
    // The event with no run is Unattributed at P1 and adds no run.
    expect(cell(cells, null, p1)).toMatchObject({ costCents: 15, runCount: 0 });
  });

  it("(7) prior: an event at exactly `from` counts in the current window only", async () => {
    const { members, projects: cells, projectPrior } = await costService(db).byUserProject(companyId, range);
    expect(cell(cells, bob, p2)?.costCents).toBe(40);
    expect(projectPrior).toEqual([{ projectId: p2, projectName: "Beta", costCents: 7, costCentsExact: "7.0000000" }]);
    expect(members.rows.find(row => row.userId === bob)?.prevPeriodBilledCents).toBe(7);
    // An unbounded range has no prior.
    expect((await costService(db).byUserProject(companyId, { allTime: true })).projectPrior).toBeNull();
  });

  // Last: it writes rows. A second connection locks company_memberships, so the call
  // opens its snapshot (the company check) and then waits on its first member read.
  // That connection then writes a membership and a cost event and commits.
  it("(8) a row written by a second connection after the snapshot opens is in no part of the answer", async () => {
    const before = await costService(db).byUserProject(companyId, range);
    const writer = createDb(tempDb!.connectionString);
    const zed = `zed-${randomUUID()}`;
    let call: Promise<Awaited<typeof before>> | undefined;
    try {
      await writer.transaction(async tx => {
        await tx.execute(sql`lock table ${companyMemberships} in access exclusive mode`);
        call = costService(db).byUserProject(companyId, range);
        call.catch(() => undefined);
        const deadline = Date.now() + 15_000;
        for (;;) {
          const waiting = await db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity
            where wait_event_type = 'Lock' and state = 'active' and query ilike '%company_memberships%' and pid <> pg_backend_pid()`);
          if (Number(Array.from(waiting)[0]?.n ?? 0) > 0) break;
          if (Date.now() > deadline) throw new Error("the call never waited on the lock");
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        await tx.insert(companyMemberships).values({ companyId, principalType: "user", principalId: zed, status: "active", membershipRole: "member" });
        await tx.insert(costEvents).values({
          companyId, agentId, heartbeatRunId: rTwo, projectId: p2, provider: "anthropic", biller: "anthropic", billingType: "subscription_included",
          model: "claude", costCents: 1234, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, occurredAt: day(18),
        });
      });
      const during = await call!;
      expect(during).toEqual(before);
      // The rows are real and in the window: a fresh call sees them.
      const after = await costService(db).byUserProject(companyId, range);
      expect(after.members.activeUserCount).toBe(before.members.activeUserCount + 1);
      expect(cell(after.projects, alice, p2)?.costCents).toBe(1234);
    } finally {
      await writer.$client.end({ timeout: 5 });
    }
  });
});
