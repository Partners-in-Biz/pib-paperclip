import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import {
  activityLog,
  agentApiKeys,
  agents,
  boardApiKeys,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issueAccessPeople,
  issues,
  principalPermissionGrants,
  projects,
  runIdentityContexts,
} from "@paperclipai/db";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { issueAccessTakeOverRoutes } from "../routes/issue-access-take-over.js";
import { issueRoutes } from "../routes/issues.js";
import { addTaskPeople, listTaskPeople } from "../services/issue-access-people.js";
import type { StorageService } from "../storage/types.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-17373 (plan PAR-16697 rev 4, "Target design" 5, "Verification" stage 2):
 * the owner take-over route, on the real path (auth middleware and route), in
 * a company under `enforce` with a restricted member. The owner removes the
 * member rows and the unproven write rows of a task and its open subtasks, with
 * one activity entry per task. An admin, the member, an agent key and a run
 * token are refused. The member's later comment puts him back.
 */

const support = await getEmbeddedPostgresTestSupport();

describe("issue access take-over database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("owner take-over on the real path (PAR-16697 stage 2)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  const OWNER = `owner-${randomUUID()}`;
  const ADMIN = `admin-${randomUUID()}`;
  const MEMBER = `member-${randomUUID()}`;
  let companyId = "";
  let otherCompanyId = "";
  let projectId = "";
  let agentId = "";
  let agentKey = "";
  let ownerBoardKey = "";

  const storage = {
    provider: "local_disk",
    putFile: async () => { throw new Error("not used"); },
    getObject: async () => { throw new Error("not used"); },
    headObject: async () => { throw new Error("not used"); },
    deleteObject: async () => undefined,
  } as unknown as StorageService;

  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "issue-access-take-over-routes");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-access-take-over-");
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
    app.use("/api", issueAccessTakeOverRoutes(db));
    app.use("/api", issueRoutes(db, storage));
    app.use(errorHandler);

    companyId = randomUUID();
    otherCompanyId = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "Take-over", issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        defaultResponsibleUserId: OWNER, memberRestrictionMode: "enforce" },
      { id: otherCompanyId, name: "Other", issuePrefix: `O${otherCompanyId.replace(/-/g, "").slice(0, 6).toUpperCase()}` },
    ]);
    const now = new Date();
    await db.insert(authUsers).values([OWNER, ADMIN, MEMBER].map((id) => ({
      id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user" as const, principalId: OWNER, status: "active", membershipRole: "owner" },
      { companyId, principalType: "user" as const, principalId: ADMIN, status: "active", membershipRole: "admin" },
      { companyId, principalType: "user" as const, principalId: MEMBER, status: "active", membershipRole: "operator",
        restricted: true },
    ]);
    await db.insert(principalPermissionGrants).values({
      companyId, principalType: "user" as const, principalId: MEMBER, permissionKey: "tasks:assign" });
    const [project] = await db.insert(projects).values({ companyId, name: "Main" }).returning();
    projectId = project!.id;
    const [agent] = await db.insert(agents).values({
      companyId, name: "Worker", role: "engineer", status: "active", adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: false } }, permissions: {},
    }).returning();
    agentId = agent!.id;
    const token = `pcp_${randomUUID()}`;
    // The key works for the owner: even an owner's key is a key, never a signed-in person.
    await db.insert(agentApiKeys).values({ companyId, agentId, responsibleUserId: OWNER, name: "key",
      keyHash: createHash("sha256").update(token).digest("hex") });
    agentKey = `Bearer ${token}`;
    // The owner's own board key: a key, not a signed-in person.
    const boardToken = `pcb_${randomUUID()}`;
    await db.insert(boardApiKeys).values({ userId: OWNER, name: "owner", keyHash: createHash("sha256").update(boardToken).digest("hex") });
    ownerBoardKey = `Bearer ${boardToken}`;
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  }, 60_000);

  const asUser = (userId: string) => ({ "x-test-session": userId });
  const asRun = (runId: string) => ({ authorization: `Bearer ${createLocalAgentJwt(agentId, companyId, "codex_local", runId)}` });
  const asKey = () => ({ authorization: agentKey });
  const takeOver = (issueId: string) => request(app).post(`/api/issues/${issueId}/access-people/take-over`);

  async function task(values: Partial<typeof issues.$inferInsert> = {}) {
    const [row] = await db.insert(issues).values({
      companyId, projectId, title: "Task", status: "todo", createdByUserId: OWNER, ...values,
    }).returning();
    return row!;
  }

  async function people(issueId: string) {
    return (await listTaskPeople(db, { companyId, issueId })).map((row) => row.userId ?? `<${row.kind}>`).sort();
  }

  async function unproven(issueId: string) {
    await db.insert(issueAccessPeople).values({ companyId, issueId, kind: "unproven_write", source: "from_run" });
  }

  async function takeOverEntries(issueId: string) {
    return db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId), eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.access_taken_over")));
  }

  /** A tree: root, an open child, a done child with an open grandchild, a cancelled child; plus a task outside. */
  async function tree() {
    const root = await task({ title: "Root" });
    const open = await task({ title: "Open child", parentId: root.id });
    const done = await task({ title: "Done child", parentId: root.id, status: "done", completedAt: new Date() });
    const grandchild = await task({ title: "Open grandchild", parentId: done.id, status: "in_progress", assigneeAgentId: agentId });
    const cancelled = await task({ title: "Cancelled child", parentId: root.id, status: "cancelled", cancelledAt: new Date() });
    const outside = await task({ title: "Outside" });
    for (const row of [root, open, done, grandchild, cancelled, outside]) {
      await addTaskPeople(db, { companyId, issueId: row.id, source: "user_action", userIds: [MEMBER] });
    }
    await addTaskPeople(db, { companyId, issueId: root.id, source: "user_action", userIds: [OWNER, ADMIN] });
    await unproven(root.id);
    await unproven(grandchild.id);
    return { root, open, done, grandchild, cancelled, outside };
  }

  it("owner takes over: member, admin and unproven rows removed on the task and its open subtasks, one activity entry per task", async () => {
    const t = await tree();
    const res = await takeOver(t.root.id).set(asUser(OWNER)).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(await people(t.root.id)).toEqual([OWNER]);
    expect(await people(t.open.id)).toEqual([]);
    expect(await people(t.grandchild.id)).toEqual([]);
    // Closed subtasks and tasks outside the tree keep their people.
    expect(await people(t.done.id)).toEqual([MEMBER]);
    expect(await people(t.cancelled.id)).toEqual([MEMBER]);
    expect(await people(t.outside.id)).toEqual([MEMBER]);

    // Rows are stamped, not deleted.
    const stamped = await db.select().from(issueAccessPeople).where(and(
      eq(issueAccessPeople.companyId, companyId), isNotNull(issueAccessPeople.removedAt)));
    const rootStamped = stamped.filter((row) => row.issueId === t.root.id);
    expect(rootStamped.map((row) => row.userId ?? "<unproven_write>").sort()).toEqual([ADMIN, MEMBER, "<unproven_write>"].sort());
    expect(new Set(stamped.filter((row) => [t.root.id, t.open.id, t.grandchild.id].includes(row.issueId))
      .map((row) => row.removedByUserId))).toEqual(new Set([OWNER]));

    expect(res.body.tasks).toEqual([
      { issueId: t.root.id, removedUserIds: [ADMIN, MEMBER].sort(), removedUnprovenWrites: 1, clearedIdentityContexts: { continuation: null, origin: null } },
      ...[
        { issueId: t.open.id, removedUserIds: [MEMBER], removedUnprovenWrites: 0, clearedIdentityContexts: { continuation: null, origin: null } },
        { issueId: t.grandchild.id, removedUserIds: [MEMBER], removedUnprovenWrites: 1, clearedIdentityContexts: { continuation: null, origin: null } },
      ].sort((a, b) => a.issueId.localeCompare(b.issueId)),
    ]);

    for (const row of [t.root, t.open, t.grandchild]) {
      const entries = await takeOverEntries(row.id);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ actorType: "user", actorId: OWNER, entityType: "issue" });
      expect(entries[0]!.details).toMatchObject({ rootIssueId: t.root.id });
    }
    expect(await takeOverEntries(t.root.id).then((rows) => rows[0]!.details)).toMatchObject({
      removedUserIds: [ADMIN, MEMBER].sort(), removedUnprovenWrites: 1 });
    for (const row of [t.done, t.cancelled, t.outside]) expect(await takeOverEntries(row.id)).toEqual([]);
  });

  it("admin, restricted member, agent key and run token are refused, and nothing changes", async () => {
    const t = await tree();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId, invocationSource: "assignment", status: "running", contextSnapshot: { issueId: t.root.id },
    }).returning();
    const refused = [
      ["admin", await takeOver(t.root.id).set(asUser(ADMIN)).send({})],
      ["member", await takeOver(t.root.id).set(asUser(MEMBER)).send({})],
      ["agent key", await takeOver(t.root.id).set(asKey()).send({})],
      ["agent key naming a run", await takeOver(t.root.id).set({ ...asKey(), "x-paperclip-run-id": run!.id }).send({})],
      ["run token", await takeOver(t.root.id).set(asRun(run!.id)).send({})],
      ["owner's board key", await takeOver(t.root.id).set({ authorization: ownerBoardKey }).send({})],
      ["no actor", await takeOver(t.root.id).send({})],
    ] as const;
    for (const [who, res] of refused) {
      expect(res.status, `${who}: ${JSON.stringify(res.body)}`).toBe(who === "no actor" ? 401 : 403);
    }
    expect(await people(t.root.id)).toEqual([ADMIN, MEMBER, OWNER, "<unproven_write>"].sort());
    expect(await people(t.grandchild.id)).toEqual([MEMBER, "<unproven_write>"].sort());
    expect(await db.select().from(issueAccessPeople).where(and(
      eq(issueAccessPeople.issueId, t.root.id), isNotNull(issueAccessPeople.removedAt)))).toEqual([]);
    expect(await takeOverEntries(t.root.id)).toEqual([]);
  });

  it("a member's later comment puts him back on the list", async () => {
    const created = await request(app).post(`/api/companies/${companyId}/issues`).set(asUser(MEMBER))
      .send({ title: `Member's task ${randomUUID()}`, status: "todo" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const issueId = created.body.id as string;
    expect(await people(issueId)).toEqual([MEMBER]);

    expect((await takeOver(issueId).set(asUser(OWNER)).send({})).status).toBe(200);
    expect(await people(issueId)).toEqual([]);

    const comment = await request(app).post(`/api/issues/${issueId}/comments`).set(asUser(MEMBER)).send({ body: "Still mine" });
    expect(comment.status, JSON.stringify(comment.body)).toBe(201);
    expect(await people(issueId)).toEqual([MEMBER]);
    // The removed row stays as history next to the new live one.
    const rows = await db.select().from(issueAccessPeople).where(eq(issueAccessPeople.issueId, issueId));
    expect(rows.filter((row) => row.userId === MEMBER)).toHaveLength(2);
  });

  it("clears a non-owner's inherited identity context on the task and its open subtasks, keeps an owner's (PAR-18224)", async () => {
    const t = await tree();
    async function context(responsibleUserId: string | null, pluginCallerUserId: string | null = responsibleUserId) {
      const [row] = await db.insert(runIdentityContexts).values({
        companyId, runId: randomUUID(), revision: 1, responsibleUserId, cause: "dispatch", correlationId: "dispatch",
        pluginCallerKind: pluginCallerUserId ? "person" : "agent_service", pluginCallerUserId,
      }).returning();
      return row!.id;
    }
    const member = await context(MEMBER);
    const owner = await context(OWNER);
    // An owner run classed as the member (creator rule) still names the member.
    const classedMember = await context(OWNER, MEMBER);
    const system = await context(null);
    const set = (id: string, values: Partial<typeof issues.$inferInsert>) => db.update(issues).set(values).where(eq(issues.id, id));
    await set(t.root.id, { continuationIdentityContextId: member, originIdentityContextId: owner });
    await set(t.open.id, { continuationIdentityContextId: classedMember, originIdentityContextId: member });
    await set(t.grandchild.id, { continuationIdentityContextId: system });
    await set(t.done.id, { continuationIdentityContextId: member });
    await set(t.outside.id, { continuationIdentityContextId: member });

    const res = await takeOver(t.root.id).set(asUser(OWNER)).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const identity = async (id: string) => (await db.select({
      continuation: issues.continuationIdentityContextId, origin: issues.originIdentityContextId,
    }).from(issues).where(eq(issues.id, id)))[0];
    expect(await identity(t.root.id)).toEqual({ continuation: null, origin: owner });
    expect(await identity(t.open.id)).toEqual({ continuation: null, origin: null });
    expect(await identity(t.grandchild.id)).toEqual({ continuation: system, origin: null });
    expect(await identity(t.done.id)).toEqual({ continuation: member, origin: null });
    expect(await identity(t.outside.id)).toEqual({ continuation: member, origin: null });

    const cleared = Object.fromEntries((res.body.tasks as Array<{ issueId: string; clearedIdentityContexts: unknown }>)
      .map((row) => [row.issueId, row.clearedIdentityContexts]));
    expect(cleared).toEqual({
      [t.root.id]: { continuation: member, origin: null },
      [t.open.id]: { continuation: classedMember, origin: member },
      [t.grandchild.id]: { continuation: null, origin: null },
    });
    expect((await takeOverEntries(t.open.id))[0]!.details).toMatchObject({
      clearedIdentityContexts: { continuation: classedMember, origin: member } });
  });

  it("rollback: clearing removed_at on the stamped rows restores the list", async () => {
    const t = await tree();
    const before = await people(t.root.id);
    expect((await takeOver(t.root.id).set(asUser(OWNER)).send({})).status).toBe(200);
    expect(await people(t.root.id)).toEqual([OWNER]);
    await db.update(issueAccessPeople).set({ removedAt: null, removedByUserId: null }).where(and(
      eq(issueAccessPeople.companyId, companyId), eq(issueAccessPeople.issueId, t.root.id),
      eq(issueAccessPeople.removedByUserId, OWNER)));
    expect(await people(t.root.id)).toEqual(before);
  });

  it("a task of another company or an unknown task is not found", async () => {
    const [foreign] = await db.insert(issues).values({ companyId: otherCompanyId, title: "Foreign", status: "todo" }).returning();
    await addTaskPeople(db, { companyId: otherCompanyId, issueId: foreign!.id, source: "user_action", userIds: [MEMBER] });
    expect((await takeOver(foreign!.id).set(asUser(OWNER)).send({})).status).toBe(404);
    expect((await takeOver(randomUUID()).set(asUser(OWNER)).send({})).status).toBe(404);
    expect((await listTaskPeople(db, { companyId: otherCompanyId, issueId: foreign!.id })).map((row) => row.userId)).toEqual([MEMBER]);
    expect(await db.select({ count: sql<number>`count(*)::int` }).from(activityLog)
      .where(eq(activityLog.entityId, foreign!.id))).toEqual([{ count: 0 }]);
  });
});
