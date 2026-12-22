import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { latestSettledRunsByAgentIssue } from "../services/execution-projection.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("latestSettledRunsByAgentIssue", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const [agentA, agentB, foreignAgent] = [randomUUID(), randomUUID(), randomUUID()];
  const [taskOne, taskTwo] = [randomUUID(), randomUUID()];

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-latest-settled-runs-");
    db = createDb(database.connectionString);
    await db.insert(companies).values([
      { id: companyId, name: "One", issuePrefix: "ONE" },
      { id: otherCompanyId, name: "Two", issuePrefix: "TWO" },
    ]);
    await db.insert(agents).values([
      { id: agentA, companyId, name: "A" }, { id: agentB, companyId, name: "B" },
      { id: foreignAgent, companyId: otherCompanyId, name: "C" },
    ]);
    await db.insert(issues).values([
      { id: taskOne, companyId, title: "One", status: "todo" }, { id: taskTwo, companyId, title: "Two", status: "todo" },
    ]);
  }, 60_000);
  afterAll(async () => { await database?.cleanup(); });

  it("returns each agent's newest settled run per task, by native column first, then by context", async () => {
    let minute = 0;
    const run = async (values: Partial<typeof heartbeatRuns.$inferInsert>) => {
      minute += 1;
      const [row] = await db.insert(heartbeatRuns).values({ companyId, agentId: agentA, status: "succeeded", invocationSource: "manual",
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)), ...values }).returning();
      return row!.id;
    };
    await run({ contextSnapshot: { issueId: taskOne } });
    const newestOne = await run({ nativeIssueId: taskOne, contextSnapshot: {}, status: "failed" });
    // The native column decides: this run belongs to task two, whatever its context says.
    const newestTwo = await run({ nativeIssueId: taskTwo, contextSnapshot: { issueId: taskOne }, status: "cancelled" });
    const otherAgent = await run({ agentId: agentB, contextSnapshot: { issueId: taskOne }, status: "timed_out" });
    const plainKey = await run({ contextSnapshot: { issueId: "not-a-uuid" } });
    await run({ contextSnapshot: { issueId: taskOne }, status: "running" });
    await run({ companyId: otherCompanyId, agentId: foreignAgent, contextSnapshot: { issueId: taskOne } });
    const rows = await latestSettledRunsByAgentIssue(db, companyId, [agentA, agentB, foreignAgent], [taskOne, taskTwo, "not-a-uuid"]);
    expect(new Map(rows.map(row => [`${row.agentId}:${row.issueId}`, row.id]))).toEqual(new Map([
      [`${agentA}:${taskOne}`, newestOne], [`${agentA}:${taskTwo}`, newestTwo],
      [`${agentB}:${taskOne}`, otherAgent], [`${agentA}:not-a-uuid`, plainKey],
    ]));
    // Only keys that are not UUIDs: the native column must not be asked for them.
    expect((await latestSettledRunsByAgentIssue(db, companyId, [agentA], ["not-a-uuid"])).map(row => row.id)).toEqual([plainKey]);
  });
});
