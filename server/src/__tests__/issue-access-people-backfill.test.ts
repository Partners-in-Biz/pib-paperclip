import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issueAccessPeople,
  issueComments,
  issues,
  principalPermissionGrants,
  projects,
} from "@paperclipai/db";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { issueRoutes } from "../routes/issues.js";
import { addTaskPeople, listTaskPeople } from "../services/issue-access-people.js";
import { backfillIssueAccessPeople } from "../services/issue-access-people-backfill.js";
import type { StorageService } from "../storage/types.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-17370 (plan PAR-16697 rev 4, "Stages" 1 and "Verification" stage 1,
 * Backfill): one command fills `issue_access_people` for every task of every
 * status from the creator, the task's person, comment authors, assigning
 * users, the creating run's person and the old 12-level creator search, then
 * copies each list down its tree. Source `backfill`. Insert-only and rerunnable;
 * a person an owner removed is never put back; dry run writes nothing.
 */

const support = await getEmbeddedPostgresTestSupport();

describe("issue access people backfill database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("issue_access_people backfill (PAR-16697 stage 1)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  const OWNER = `owner-${randomUUID()}`;
  const MEMBER = `member-${randomUUID()}`;
  const COMMENTER = `commenter-${randomUUID()}`;
  const ASSIGNER = `assigner-${randomUUID()}`;
  const RUN_PERSON = `run-person-${randomUUID()}`;
  const GONE = `gone-${randomUUID()}`;
  let companyId = "";
  let otherCompanyId = "";
  let projectId = "";
  let otherProjectId = "";
  let agentId = "";

  const storage = {} as StorageService;

  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "issue-access-people-backfill");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const t: Record<string, string> = {};

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-access-people-backfill-");
    db = createDb(tempDb.connectionString);
    app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, {
      deploymentMode: "authenticated",
      resolveSession: async (req) => {
        const userId = req.header("x-test-session");
        return userId ? ({ session: { id: `s-${userId}`, userId }, user: { id: userId, name: userId, email: null } } as never) : null;
      },
    }));
    app.use("/api", issueRoutes(db, storage));
    app.use(errorHandler);

    companyId = randomUUID();
    otherCompanyId = randomUUID();
    await db.insert(companies).values([companyId, otherCompanyId].map((id) => ({
      id, name: `Backfill ${id}`, issuePrefix: `B${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`, defaultResponsibleUserId: OWNER,
    })));
    const now = new Date();
    const users = [OWNER, MEMBER, COMMENTER, ASSIGNER, RUN_PERSON, GONE];
    await db.insert(authUsers).values(users.map((id) => ({
      id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([OWNER, MEMBER, COMMENTER, ASSIGNER, RUN_PERSON].map((principalId) => ({
      companyId, principalType: "user" as const, principalId, status: "active",
      membershipRole: principalId === OWNER ? "owner" : "operator" })));
    const [project] = await db.insert(projects).values({ companyId, name: "Main" }).returning();
    projectId = project!.id;
    const [otherProject] = await db.insert(projects).values({ companyId: otherCompanyId, name: "Other" }).returning();
    otherProjectId = otherProject!.id;
    const [agent] = await db.insert(agents).values({
      companyId, name: "Worker", role: "engineer", status: "active", adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: false } }, permissions: {},
    }).returning();
    agentId = agent!.id;
    await db.insert(principalPermissionGrants).values({ companyId, principalType: "agent" as const, principalId: agentId,
      permissionKey: "tasks:assign" });

    // Old tasks written straight to the table, as before stage 1a: nobody on any of them.
    const task = async (values: Partial<typeof issues.$inferInsert> = {}) => {
      const [row] = await db.insert(issues).values({ companyId, projectId, title: "Old task", status: "todo", ...values })
        .returning();
      return row!.id;
    };
    // A member's closed task with a 14-level tree under it: the copy goes past the old 12-level limit.
    t.closed = await task({ status: "done", completedAt: now, createdByUserId: MEMBER, assigneeAgentId: agentId });
    let parentId = t.closed;
    for (let depth = 2; depth <= 14; depth += 1) parentId = await task({ parentId, status: "cancelled", cancelledAt: now });
    t.deep = parentId;
    t.level13 = (await db.select({ parentId: issues.parentId }).from(issues).where(eq(issues.id, t.deep)))[0]!.parentId!;
    // The task's person (core's old person source).
    t.responsible = await task({ status: "backlog", responsibleUserId: OWNER });
    // A comment author, and an agent's comment that adds nobody.
    t.commented = await task({ status: "in_review" });
    await db.insert(issueComments).values([
      { companyId, issueId: t.commented, authorUserId: COMMENTER, body: "Please do this" },
      { companyId, issueId: t.commented, authorAgentId: agentId, body: "On it" },
    ]);
    // A user who assigned it, and one who only unassigned another (D3: unassign adds nobody).
    t.assigned = await task({ status: "blocked" });
    await db.insert(activityLog).values([
      { companyId, actorType: "user", actorId: ASSIGNER, action: "issue.updated", entityType: "issue", entityId: t.assigned,
        details: { assigneeAgentId: agentId } },
      { companyId, actorType: "user", actorId: GONE, action: "issue.updated", entityType: "issue", entityId: t.assigned,
        details: { assigneeAgentId: null } },
      { companyId, actorType: "user", actorId: GONE, action: "issue.updated", entityType: "issue", entityId: t.assigned,
        details: { priority: "high" } },
    ]);
    // The creating run's person.
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "assignment",
      status: "succeeded", responsibleUserId: RUN_PERSON }).returning();
    t.byRun = await task({ status: "done", completedAt: now, createdByAgentId: agentId, originRunId: run!.id });
    // A task with a person already on it (stage 1a), and one an owner took a person off.
    t.existing = await task({ createdByUserId: MEMBER });
    await addTaskPeople(db, { companyId, issueId: t.existing, source: "user_action", userIds: [OWNER] });
    t.takenOver = await task({ createdByUserId: MEMBER });
    await db.insert(issueAccessPeople).values({ companyId, issueId: t.takenOver, userId: MEMBER, kind: "person",
      source: "user_action", removedAt: now, removedByUserId: OWNER });
    // A task with nobody behind it stays empty.
    t.nobody = await task({ createdByAgentId: agentId });
    // Another company's task: untouched by a run limited to this company.
    const [other] = await db.insert(issues).values({ companyId: otherCompanyId, projectId: otherProjectId, title: "Theirs",
      status: "todo", createdByUserId: MEMBER }).returning();
    t.otherCompany = other!.id;
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  }, 60_000);

  async function people(issueId: string, company = companyId) {
    return (await listTaskPeople(db, { companyId: company, issueId })).map((row) => row.userId ?? `<${row.kind}>`).sort();
  }

  async function snapshot() {
    return db.select().from(issueAccessPeople).orderBy(asc(issueAccessPeople.id));
  }

  const quiet = { log: () => {} };

  it("dry run writes nothing and prints the counts per source it would add", async () => {
    const before = await snapshot();
    const lines: string[] = [];
    const report = await backfillIssueAccessPeople(db, { companyId, dryRun: true, log: (line) => lines.push(line) });
    expect(await snapshot()).toEqual(before);
    expect(report.dryRun).toBe(true);
    expect(report.inserted).toBe(0);
    expect(report.planned).toBeGreaterThan(0);
    expect(report.found.creator).toBe(2); // closed, existing (takenOver is blocked by its removed row)
    expect(report.found.responsible_user).toBe(1);
    expect(report.found.comment_author).toBe(1);
    expect(report.found.assigning_user).toBe(1);
    expect(report.found.creating_run).toBe(1);
    expect(report.found.copied_down).toBeGreaterThanOrEqual(13);
    expect(lines.join("\n")).toMatch(/dry run/i);
    expect(lines.join("\n")).toMatch(/comment_author/);
  });

  it("fills every task of every status, copied down each tree, with counts per source before and after", async () => {
    // Failing first: before the backfill the old tasks carry nobody.
    expect(await people(t.closed)).toEqual([]);
    expect(await people(t.deep)).toEqual([]);

    const report = await backfillIssueAccessPeople(db, { companyId, batchSize: 3, ...quiet });
    expect(report.before).toEqual({ user_action: 1 });
    expect(report.inserted).toBe(report.planned);
    expect(report.after).toEqual({ user_action: 1, backfill: report.inserted });

    expect(await people(t.closed)).toEqual([MEMBER]);
    expect(await people(t.level13)).toEqual([MEMBER]);
    expect(await people(t.deep)).toEqual([MEMBER]);
    expect(await people(t.responsible)).toEqual([OWNER]);
    expect(await people(t.commented)).toEqual([COMMENTER]);
    expect(await people(t.assigned)).toEqual([ASSIGNER]);
    expect(await people(t.byRun)).toEqual([RUN_PERSON]);
    expect(await people(t.existing)).toEqual([MEMBER, OWNER].sort());
    expect(await people(t.takenOver)).toEqual([]);
    expect(await people(t.nobody)).toEqual([]);
    expect(await people(t.otherCompany, otherCompanyId)).toEqual([]);

    const rows = await db.select().from(issueAccessPeople)
      .where(and(eq(issueAccessPeople.companyId, companyId), eq(issueAccessPeople.source, "backfill")));
    expect(rows.every((row) => row.kind === "person" && row.removedAt === null)).toBe(true);
  });

  it("a second run changes nothing", async () => {
    const before = await snapshot();
    const report = await backfillIssueAccessPeople(db, { companyId, ...quiet });
    expect(report.planned).toBe(0);
    expect(report.inserted).toBe(0);
    expect(report.before).toEqual(report.after);
    expect(await snapshot()).toEqual(before);
  });

  it("a reopened old task has its people (reopened by an agent run, which adds nobody itself)", async () => {
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "assignment",
      status: "running", contextSnapshot: { issueId: t.closed } }).returning();
    const reopened = await request(app).patch(`/api/issues/${t.closed}`)
      .set({ authorization: `Bearer ${createLocalAgentJwt(agentId, companyId, "codex_local", run!.id)}` })
      .send({ status: "todo" });
    expect(reopened.status, JSON.stringify(reopened.body)).toBe(200);
    expect(reopened.body.status).toBe("todo");
    expect(await people(t.closed)).toEqual([MEMBER]);
  });

  it("without a company it covers every company", async () => {
    const report = await backfillIssueAccessPeople(db, { ...quiet });
    expect(report.inserted).toBe(1);
    // MEMBER is no member of the other company: counted, so the operator sees who would refuse work there.
    expect(report.notActiveMember).toEqual({ people: 1, rows: 1 });
    expect(await people(t.otherCompany, otherCompanyId)).toEqual([MEMBER]);
  });
});
