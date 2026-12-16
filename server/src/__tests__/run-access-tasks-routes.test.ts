import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agentApiKeys,
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issueAccessPeople,
  issueComments,
  issueThreadInteractions,
  issues,
  principalPermissionGrants,
  projects,
  routines,
  runAccessTasks,
} from "@paperclipai/db";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { issueRoutes } from "../routes/issues.js";
import { routineRoutes } from "../routes/routines.js";
import { addTaskPersonForAction, linkRunToTask, listTaskPeople, runPeople, runPeopleAtCall, runWorksFor } from "../services/issue-access-people.js";
import { initializeRunIdentity } from "../services/run-identity.js";
import type { StorageService } from "../storage/types.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-17367 (plan PAR-16697 rev 4, "Target design" 2, "Verification" stage 1;
 * census PAR-17364 section 3): runs are linked to the tasks they touch. A run
 * a member's click started is the "limited run". On the real path (auth
 * middleware and route) every agent write of the census, by that run's own
 * token, links the run and puts the member on the touched task. A write by a
 * long-lived key, with or without a run header, proves no run: it leaves an
 * unproven write row instead. Nothing crosses companies.
 */

const support = await getEmbeddedPostgresTestSupport();
const UNPROVEN = "<unproven_write>";

describe("run access tasks database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("linkRunToTask on the real path (PAR-16697 stage 1b)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  const OWNER = `owner-${randomUUID()}`;
  const MEMBER = `member-${randomUUID()}`;
  let companyId = "";
  let projectId = "";
  let otherProjectId = "";
  let agentId = "";
  let agentKey = "";

  const storage: StorageService = {
    provider: "local_disk",
    putFile: async (input) => ({
      provider: "local_disk", objectKey: `${input.namespace}/${randomUUID()}`, contentType: input.contentType,
      byteSize: (input.body as Buffer).length, sha256: createHash("sha256").update(input.body as Buffer).digest("hex"),
      originalFilename: input.originalFilename ?? null,
    }),
    getObject: async () => { throw new Error("not used"); },
    headObject: async () => { throw new Error("not used"); },
    deleteObject: async () => {},
  };

  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "run-access-tasks-routes");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-run-access-tasks-");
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
    app.use("/api", routineRoutes(db));
    app.use(errorHandler);

    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Run links",
      issuePrefix: `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, defaultResponsibleUserId: OWNER });
    const now = new Date();
    await db.insert(authUsers).values([OWNER, MEMBER].map((id) => ({
      id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([OWNER, MEMBER].map((principalId) => ({
      companyId, principalType: "user" as const, principalId, status: "active",
      membershipRole: principalId === OWNER ? "owner" : "operator" })));
    await db.insert(principalPermissionGrants).values({
      companyId, principalType: "user" as const, principalId: MEMBER, permissionKey: "tasks:assign" });
    const [project, otherProject] = await db.insert(projects).values([
      { companyId, name: "Main" }, { companyId, name: "Other" },
    ]).returning();
    projectId = project!.id;
    otherProjectId = otherProject!.id;
    const [agent] = await db.insert(agents).values({
      companyId, name: "Worker", role: "engineer", status: "active", adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: false } }, permissions: {},
    }).returning();
    agentId = agent!.id;
    await db.insert(principalPermissionGrants).values({
      companyId, principalType: "agent" as const, principalId: agentId, permissionKey: "tasks:assign" });
    const token = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({ companyId, agentId, responsibleUserId: OWNER, name: "key",
      keyHash: createHash("sha256").update(token).digest("hex") });
    agentKey = `Bearer ${token}`;
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  }, 60_000);

  const asRun = (runId: string) => ({ authorization: `Bearer ${createLocalAgentJwt(agentId, companyId, "codex_local", runId)}` });
  const asKey = (runId?: string) => ({ authorization: agentKey, ...(runId ? { "x-paperclip-run-id": runId } : {}) });

  /** A task outside the member's tree, written straight to the table: nobody on it. */
  async function task(values: Partial<typeof issues.$inferInsert> = {}) {
    const [row] = await db.insert(issues).values({
      companyId, projectId, title: "Owner's task", status: "todo", createdByUserId: OWNER, ...values,
    }).returning();
    return row!;
  }

  async function people(issueId: string) {
    return (await listTaskPeople(db, { companyId, issueId })).map((row) => row.userId ?? `<${row.kind}>`).sort();
  }

  async function linked(runId: string) {
    return (await db.select({ issueId: runAccessTasks.issueId }).from(runAccessTasks)
      .where(eq(runAccessTasks.runId, runId))).map((row) => row.issueId).sort();
  }

  /**
   * The limited run: the member's click woke the agent on `wakeTaskId`, and the
   * run was classed as the heartbeat classes it (F21).
   */
  async function limitedRun(wakeTaskId?: string, context: Record<string, unknown> = {}) {
    const wakeTask = wakeTaskId ?? (await task()).id;
    const [wake] = await db.insert(agentWakeupRequests).values({
      companyId, agentId, source: "on_demand", reason: "The member asked", status: "claimed",
      requestedByActorType: "user", requestedByActorId: MEMBER, payload: { issueId: wakeTask },
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId, invocationSource: "on_demand", status: "running", wakeupRequestId: wake!.id,
      startedAt: new Date(), contextSnapshot: { issueId: wakeTask, ...context },
    }).returning();
    await initializeRunIdentity(db, { companyId, runId: run!.id, responsibleUserId: OWNER, cause: "company_default" });
    return { runId: run!.id, wakeTask };
  }

  it("F21 classing: the run is linked to its wake's task and puts its member on it", async () => {
    const { runId, wakeTask } = await limitedRun();
    expect(await linked(runId)).toEqual([wakeTask]);
    expect(await people(wakeTask)).toEqual([MEMBER]);
    expect((await runPeople(db, { companyId, runId })).userIds).toEqual([MEMBER]);
  });

  it("a helper run inherits the links of the run that started it", async () => {
    const { runId: parentRunId, wakeTask } = await limitedRun();
    const [helper] = await db.insert(heartbeatRuns).values({
      companyId, agentId, invocationSource: "on_demand", status: "running", startedAt: new Date(),
      contextSnapshot: { parentRunId },
    }).returning();
    await initializeRunIdentity(db, { companyId, runId: helper!.id, responsibleUserId: OWNER, cause: "company_default",
      parentRunId });
    expect(await linked(helper!.id)).toEqual([wakeTask]);
    const target = await task();
    const res = await request(app).post(`/api/issues/${target.id}/comments`).set(asRun(helper!.id)).send({ body: "From the helper" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await people(target.id)).toEqual([MEMBER]);
  });

  it("a helper of a run the member woke with no task counts the member at call time (PAR-20421)", async () => {
    const [wake] = await db.insert(agentWakeupRequests).values({
      companyId, agentId, source: "on_demand", reason: "The member asked", status: "claimed",
      requestedByActorType: "user", requestedByActorId: MEMBER, payload: {},
    }).returning();
    const [parent] = await db.insert(heartbeatRuns).values({
      companyId, agentId, invocationSource: "on_demand", status: "running", wakeupRequestId: wake!.id,
      startedAt: new Date(), contextSnapshot: {},
    }).returning();
    // The context names the owner, so the parent is classed as the owner; the member only woke it.
    await initializeRunIdentity(db, { companyId, runId: parent!.id, responsibleUserId: OWNER, cause: "instruction" });
    const [helper] = await db.insert(heartbeatRuns).values({
      companyId, agentId, invocationSource: "on_demand", status: "running", startedAt: new Date(),
      contextSnapshot: { parentRunId: parent!.id },
    }).returning();
    await initializeRunIdentity(db, { companyId, runId: helper!.id, responsibleUserId: OWNER, cause: "company_default",
      parentRunId: parent!.id });
    const atCall = await runPeopleAtCall(db, { companyId, runId: helper!.id });
    const worksFor = await runWorksFor(db, { companyId, runId: helper!.id });
    expect(atCall?.userIds).toContain(MEMBER);
    expect(worksFor.userIds).toContain(MEMBER);
    for (const userId of worksFor.userIds) expect(atCall?.userIds).toContain(userId);
  });

  describe("moving runs (F1, write side): a limited run touches a task outside its tree", () => {
    it("comment, edit and document write each put the member on that task and link the run", async () => {
      const { runId } = await limitedRun();
      const commented = await task();
      const comment = await request(app).post(`/api/issues/${commented.id}/comments`).set(asRun(runId)).send({ body: "Note" });
      expect(comment.status, JSON.stringify(comment.body)).toBe(201);
      const edited = await task();
      const edit = await request(app).patch(`/api/issues/${edited.id}`).set(asRun(runId)).send({ description: "Rewritten" });
      expect(edit.status, JSON.stringify(edit.body)).toBe(200);
      const documented = await task();
      const doc = await request(app).put(`/api/issues/${documented.id}/documents/plan`).set(asRun(runId))
        .send({ title: "Plan", format: "markdown", body: "Steps" });
      expect(doc.status, JSON.stringify(doc.body)).toBe(201);
      for (const row of [commented, edited, documented]) {
        expect(await people(row.id)).toEqual([MEMBER]);
        expect(await linked(runId)).toContain(row.id);
      }
    });

    it("re-create: a task with no parent and one in another project both carry the member", async () => {
      const { runId } = await limitedRun();
      const noParent = await request(app).post(`/api/companies/${companyId}/issues`).set(asRun(runId))
        .send({ title: "Re-created", projectId, parentId: null, status: "backlog" });
      expect(noParent.status, JSON.stringify(noParent.body)).toBe(201);
      const elsewhere = await request(app).post(`/api/companies/${companyId}/issues`).set(asRun(runId))
        .send({ title: "Re-created elsewhere", projectId: otherProjectId, parentId: null, status: "backlog" });
      expect(elsewhere.status, JSON.stringify(elsewhere.body)).toBe(201);
      for (const created of [noParent.body, elsewhere.body]) {
        expect(await people(created.id)).toEqual([MEMBER]);
        expect(await linked(runId)).toContain(created.id);
      }
    });
  });

  describe("unproven writes: a long-lived key proves no run", () => {
    it("a task created by key, with no run header and with one, carries an unproven row and not the member", async () => {
      const { runId } = await limitedRun();
      const bare = await request(app).post(`/api/companies/${companyId}/issues`).set(asKey())
        .send({ title: "By key", projectId, status: "backlog" });
      expect(bare.status, JSON.stringify(bare.body)).toBe(201);
      const header = await request(app).post(`/api/companies/${companyId}/issues`).set(asKey(runId))
        .send({ title: "By key naming a run", projectId, status: "backlog", originRunId: runId });
      expect(header.status, JSON.stringify(header.body)).toBe(201);
      expect(await people(bare.body.id)).toEqual([UNPROVEN]);
      // A run header places the task under the run's task (its list comes from that parent), but proves no run.
      expect(await people(header.body.id)).toContain(UNPROVEN);
      expect(await linked(runId)).not.toContain(header.body.id);
    });

    it("a comment and an edit by key naming a run mark the task unproven, and never put the run's member on it", async () => {
      const { runId } = await limitedRun();
      const commented = await task();
      const comment = await request(app).post(`/api/issues/${commented.id}/comments`).set(asKey(runId)).send({ body: "Key" });
      expect(comment.status, JSON.stringify(comment.body)).toBe(201);
      const edited = await task();
      const edit = await request(app).patch(`/api/issues/${edited.id}`).set(asKey(runId)).send({ title: "Key edit" });
      expect(edit.status, JSON.stringify(edit.body)).toBe(200);
      for (const row of [commented, edited]) expect(await people(row.id)).toEqual([UNPROVEN]);
      expect(await linked(runId)).not.toContain(commented.id);
    });
  });

  describe("one test per agent-write function of the census: the run's people reach the touched task", () => {
    it("F1 issueService.create (also a child)", async () => {
      const { runId } = await limitedRun();
      const parent = await task();
      const child = await request(app).post(`/api/issues/${parent.id}/children`).set(asRun(runId))
        .send({ title: "Child", status: "backlog" });
      expect(child.status, JSON.stringify(child.body)).toBe(201);
      expect(await people((child.body.issue ?? child.body).id)).toEqual([MEMBER]);
    });

    it("F2 issueService.update (title, description, blockers)", async () => {
      const { runId } = await limitedRun();
      const titled = await task();
      expect((await request(app).patch(`/api/issues/${titled.id}`).set(asRun(runId)).send({ title: "New" })).status).toBe(200);
      const blocked = await task();
      const blocker = await task();
      const res = await request(app).patch(`/api/issues/${blocked.id}`).set(asRun(runId)).send({ blockedByIssueIds: [blocker.id] });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      for (const row of [titled, blocked]) expect(await people(row.id)).toEqual([MEMBER]);
    });

    it("F3 issueService.checkout and F4 issueService.release", async () => {
      const target = await task({ assigneeAgentId: agentId });
      const { runId } = await limitedRun();
      const checkout = await request(app).post(`/api/issues/${target.id}/checkout`).set(asRun(runId))
        .send({ agentId, expectedStatuses: ["todo"] });
      expect(checkout.status, JSON.stringify(checkout.body)).toBe(200);
      expect(await people(target.id)).toEqual([MEMBER]);
      expect(await linked(runId)).toContain(target.id);

      const released = await task({ assigneeAgentId: agentId });
      const { runId: other } = await limitedRun(released.id);
      await db.delete(issueAccessPeople).where(eq(issueAccessPeople.issueId, released.id));
      await db.delete(runAccessTasks).where(eq(runAccessTasks.issueId, released.id));
      await request(app).post(`/api/issues/${released.id}/checkout`).set(asRun(other)).send({ agentId, expectedStatuses: ["todo"] });
      await db.delete(issueAccessPeople).where(eq(issueAccessPeople.issueId, released.id));
      const release = await request(app).post(`/api/issues/${released.id}/release`).set(asRun(other)).send({});
      expect(release.status, JSON.stringify(release.body)).toBe(200);
      expect(await people(released.id)).toEqual([MEMBER]);
    });

    it("F5 addComment and F7 tombstoneComment", async () => {
      const { runId } = await limitedRun();
      const target = await task();
      const comment = await request(app).post(`/api/issues/${target.id}/comments`).set(asRun(runId)).send({ body: "Mine" });
      expect(comment.status, JSON.stringify(comment.body)).toBe(201);
      expect(await people(target.id)).toEqual([MEMBER]);
      await db.delete(issueAccessPeople).where(eq(issueAccessPeople.issueId, target.id));
      const removed = await request(app).delete(`/api/issues/${target.id}/comments/${comment.body.id}`).set(asRun(runId));
      expect(removed.status, JSON.stringify(removed.body)).toBe(200);
      expect(await people(target.id)).toEqual([MEMBER]);
    });

    it("F8 upsertIssueDocument, F9 restoreIssueDocumentRevision (F10 delete is board-only on the route)", async () => {
      const { runId } = await limitedRun();
      const target = await task();
      const first = await request(app).put(`/api/issues/${target.id}/documents/plan`).set(asRun(runId))
        .send({ title: "Plan", format: "markdown", body: "One" });
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      const second = await request(app).put(`/api/issues/${target.id}/documents/plan`).set(asRun(runId))
        .send({ title: "Plan", format: "markdown", body: "Two", baseRevisionId: first.body.latestRevisionId });
      expect(second.status, JSON.stringify(second.body)).toBe(200);
      expect(await people(target.id)).toEqual([MEMBER]);
      await db.delete(issueAccessPeople).where(eq(issueAccessPeople.issueId, target.id));
      const restored = await request(app)
        .post(`/api/issues/${target.id}/documents/plan/revisions/${first.body.latestRevisionId}/restore`).set(asRun(runId)).send({});
      expect(restored.status, JSON.stringify(restored.body)).toBe(200);
      expect(await people(target.id)).toEqual([MEMBER]);
      // F10: the delete route is board-only; an agent deletes through the plugin host (run-access-tasks-plugin.test.ts).
      const deleted = await request(app).delete(`/api/issues/${target.id}/documents/plan`).set(asRun(runId));
      expect(deleted.status).toBe(403);
    });

    it("F11 createAttachment", async () => {
      const { runId } = await limitedRun();
      const target = await task();
      const upload = await request(app).post(`/api/companies/${companyId}/issues/${target.id}/attachments`).set(asRun(runId))
        .attach("file", Buffer.from("hello"), { filename: "note.txt", contentType: "text/plain" });
      expect(upload.status, JSON.stringify(upload.body)).toBe(201);
      expect(await people(target.id)).toEqual([MEMBER]);
    });

    it("F12 interaction create and F14 withdrawInteraction", async () => {
      const { runId } = await limitedRun();
      const target = await task({ assigneeAgentId: agentId });
      const created = await request(app).post(`/api/issues/${target.id}/interactions`).set(asRun(runId)).send({
        kind: "request_confirmation", idempotencyKey: `confirm-${randomUUID()}`, continuationPolicy: "none",
        payload: { version: 1, prompt: "Proceed?" },
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      expect(await people(target.id)).toEqual([MEMBER]);
      await db.delete(issueAccessPeople).where(eq(issueAccessPeople.issueId, target.id));
      const withdrawn = await request(app).post(`/api/issues/${target.id}/interactions/${created.body.id}/withdraw`)
        .set(asRun(runId)).send({ reason: "Not needed" });
      expect(withdrawn.status, JSON.stringify(withdrawn.body)).toBe(200);
      expect(await people(target.id)).toEqual([MEMBER]);
    });

    it("F13 an agent's interaction answer", async () => {
      const { runId } = await limitedRun();
      const target = await task({ assigneeAgentId: agentId });
      const [interaction] = await db.insert(issueThreadInteractions).values({
        companyId, issueId: target.id, kind: "request_confirmation", status: "pending", continuationPolicy: "none",
        requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone", payload: { version: 1, prompt: "Ok?" } as never,
      }).returning();
      const res = await request(app).post(`/api/issues/${target.id}/interactions/${interaction!.id}/accept`).set(asRun(runId)).send({});
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await people(target.id)).toEqual([MEMBER]);
    });

    it("F15 work product", async () => {
      const { runId } = await limitedRun();
      const target = await task();
      const res = await request(app).post(`/api/issues/${target.id}/work-products`).set(asRun(runId)).send({
        type: "pull_request", provider: "github", title: "PR", url: "https://example.test/pr/1", status: "active",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(await people(target.id)).toEqual([MEMBER]);
    });

    it("F16 setIssueTitle (the assigned agent's active run)", async () => {
      const target = await task({ assigneeAgentId: agentId, status: "in_progress" });
      const { runId } = await limitedRun(target.id);
      await db.update(issues).set({ executionRunId: runId, checkoutRunId: runId }).where(eq(issues.id, target.id));
      await db.delete(issueAccessPeople).where(eq(issueAccessPeople.issueId, target.id));
      const res = await request(app).put(`/api/issues/${target.id}/title`).set(asRun(runId)).send({ title: "Named by the run" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await people(target.id)).toEqual([MEMBER]);
    });
  });

  describe("accepted-plan decomposition (F1 through createChild, review of PR #1645)", () => {
    /** A source task the run executes, with an accepted plan revision. */
    async function plannedSource() {
      const source = await task({ assigneeAgentId: agentId, status: "in_progress" });
      const { runId } = await limitedRun(source.id);
      await db.update(issues).set({ executionRunId: runId, checkoutRunId: runId }).where(eq(issues.id, source.id));
      const plan = await request(app).put(`/api/issues/${source.id}/documents/plan`).set("x-test-session", OWNER)
        .send({ title: "Plan", format: "markdown", body: "1. One\n2. Two" });
      expect(plan.status, JSON.stringify(plan.body)).toBe(201);
      const revisionId = plan.body.latestRevisionId as string;
      await db.insert(issueThreadInteractions).values({
        companyId, issueId: source.id, kind: "request_confirmation", status: "accepted", continuationPolicy: "none",
        payload: { version: 1, prompt: "Accept the plan?", target: { type: "issue_document", key: "plan", revisionId } } as never,
        result: { version: 1, outcome: "accepted" } as never, resolvedAt: new Date(),
      });
      return { source, runId, revisionId };
    }

    it("a limited run's children are linked to the run", async () => {
      const { source, runId, revisionId } = await plannedSource();
      const res = await request(app).post(`/api/issues/${source.id}/accepted-plan-decompositions`).set(asRun(runId))
        .send({ acceptedPlanRevisionId: revisionId, children: [{ title: "Step one" }, { title: "Step two" }] });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const children = await db.select({ id: issues.id }).from(issues).where(eq(issues.parentId, source.id));
      expect(children).toHaveLength(2);
      for (const child of children) {
        expect(await linked(runId)).toContain(child.id);
        // The owner wrote the plan on the source, so the child inherits him too.
        expect(await people(child.id)).toEqual([MEMBER, OWNER].sort());
        expect(await people(child.id)).not.toContain(UNPROVEN);
      }
    });

    it("children made by key naming the run carry an unproven row and are not linked", async () => {
      const { source, runId, revisionId } = await plannedSource();
      const res = await request(app).post(`/api/issues/${source.id}/accepted-plan-decompositions`).set(asKey(runId))
        .send({ acceptedPlanRevisionId: revisionId, children: [{ title: "Key step" }] });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const [child] = await db.select({ id: issues.id }).from(issues).where(eq(issues.parentId, source.id));
      expect(await people(child!.id)).toContain(UNPROVEN);
      expect(await linked(runId)).not.toContain(child!.id);
    });
  });

  describe("suggested tasks an agent accepts (PAR-17491, a caller outside the census)", () => {
    async function acceptSuggestion(headers: Record<string, string>) {
      const target = await task({ assigneeAgentId: agentId });
      // The child goes under a clean parent: the answer marks the target itself, and a child would inherit that.
      const parent = await task();
      const [interaction] = await db.insert(issueThreadInteractions).values({
        companyId, issueId: target.id, kind: "suggest_tasks", status: "pending", continuationPolicy: "none",
        requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone",
        payload: { version: 1, defaultParentId: parent.id, tasks: [{ clientKey: "t1", title: "Follow-up" }] } as never,
      }).returning();
      const res = await request(app).post(`/api/issues/${target.id}/interactions/${interaction!.id}/accept`).set(headers)
        .send({ selectedClientKeys: ["t1"] });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const [child] = await db.select({ id: issues.id, createdByAgentId: issues.createdByAgentId }).from(issues)
        .where(eq(issues.parentId, parent.id));
      expect(child?.createdByAgentId).toBe(agentId);
      return child!;
    }

    it("a run token links the run to each created child", async () => {
      const { runId } = await limitedRun();
      const child = await acceptSuggestion(asRun(runId));
      expect(await linked(runId)).toContain(child.id);
      expect(await people(child.id)).not.toContain(UNPROVEN);
    });

    it("a key naming the run leaves an unproven row on each child and no link", async () => {
      const { runId } = await limitedRun();
      const child = await acceptSuggestion(asKey(runId));
      expect(await people(child.id)).toContain(UNPROVEN);
      expect(await linked(runId)).not.toContain(child.id);
    });
  });

  describe("a routine an agent runs by hand (PAR-17491, a caller outside the census)", () => {
    async function runRoutine(headers: Record<string, string>) {
      const [routine] = await db.insert(routines).values({ companyId, projectId, assigneeAgentId: agentId, title: `Routine ${randomUUID()}` })
        .returning();
      const res = await request(app).post(`/api/routines/${routine!.id}/run`).set(headers).send({});
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const [created] = await db.select({ id: issues.id, createdByAgentId: issues.createdByAgentId }).from(issues)
        .where(eq(issues.id, res.body.linkedIssueId as string));
      expect(created?.createdByAgentId).toBe(agentId);
      return created!;
    }

    it("a run token links the run to the routine's task", async () => {
      const { runId } = await limitedRun();
      const created = await runRoutine(asRun(runId));
      expect(await linked(runId)).toContain(created.id);
      expect(await people(created.id)).not.toContain(UNPROVEN);
    });

    it("a key naming the run leaves an unproven row and no link", async () => {
      const { runId } = await limitedRun();
      const created = await runRoutine(asKey(runId));
      expect(await people(created.id)).toContain(UNPROVEN);
      expect(await linked(runId)).not.toContain(created.id);
    });
  });

  /**
   * PAR-20405: a restricted member sits on one task (he acted there). A run
   * that works for the owner touches that task and then writes to other tasks.
   * The run works for the owner only, so only the owner may reach the other
   * tasks. Before the fix every write of the run copied the people of every
   * task the run was linked to, so the member spread over unrelated trees
   * (16 Dec: PAR-16532 -> PAR-20399 -> Rhea's run -> PAR-20378/20401/20402;
   * 9 Dec: PAR-16731 -> Sofia's run -> PAR-14609).
   */
  describe("a run attaches only the person it works for (PAR-20405)", () => {
    async function ownerRun() {
      const wakeTask = (await task()).id;
      const [wake] = await db.insert(agentWakeupRequests).values({
        companyId, agentId, source: "on_demand", reason: "The owner asked", status: "claimed",
        requestedByActorType: "user", requestedByActorId: OWNER, payload: { issueId: wakeTask },
      }).returning();
      const [run] = await db.insert(heartbeatRuns).values({
        companyId, agentId, invocationSource: "on_demand", status: "running", wakeupRequestId: wake!.id,
        startedAt: new Date(), contextSnapshot: { issueId: wakeTask },
      }).returning();
      await initializeRunIdentity(db, { companyId, runId: run!.id, responsibleUserId: OWNER, cause: "company_default" });
      return run!.id;
    }

    /** The member's client task: he acted on it, so he is on it. */
    async function memberTask() {
      const row = await task({ title: "Client SEO parent" });
      await addTaskPersonForAction(db, { companyId, issueId: row.id, userId: MEMBER });
      return row;
    }

    it("creating a child under the member's task does not carry him to the run's later writes", async () => {
      const runId = await ownerRun();
      const clientTask = await memberTask();
      const child = await request(app).post(`/api/issues/${clientTask.id}/children`).set(asRun(runId))
        .send({ title: "SEO opt for the client", status: "backlog" });
      expect(child.status, JSON.stringify(child.body)).toBe(201);
      const childId = (child.body.issue ?? child.body).id as string;
      // The child is in the member's tree: it keeps him (from_parent), and the run is linked to it.
      expect(await people(childId)).toEqual([MEMBER, OWNER].sort());
      expect(await linked(runId)).toContain(childId);

      const unrelated = await task({ title: "Unblock: SEO week" });
      const comment = await request(app).post(`/api/issues/${unrelated.id}/comments`).set(asRun(runId)).send({ body: "Applied" });
      expect(comment.status, JSON.stringify(comment.body)).toBe(201);
      const followUp = await request(app).post(`/api/companies/${companyId}/issues`).set(asRun(runId))
        .send({ title: "Restore access", projectId, parentId: null, status: "todo" });
      expect(followUp.status, JSON.stringify(followUp.body)).toBe(201);
      expect(await people(unrelated.id)).toEqual([OWNER]);
      expect(await people(followUp.body.id)).toEqual([OWNER]);
    });

    it("a comment on the member's task does not carry him to the run's later writes", async () => {
      const runId = await ownerRun();
      const clientTask = await memberTask();
      const onClient = await request(app).post(`/api/issues/${clientTask.id}/comments`).set(asRun(runId)).send({ body: "Seen" });
      expect(onClient.status, JSON.stringify(onClient.body)).toBe(201);
      expect(await people(clientTask.id)).toEqual([MEMBER, OWNER].sort());

      const sprint = await task({ title: "SEO sprint" });
      const edit = await request(app).patch(`/api/issues/${sprint.id}`).set(asRun(runId)).send({ description: "Week plan" });
      expect(edit.status, JSON.stringify(edit.body)).toBe(200);
      expect(await people(sprint.id)).toEqual([OWNER]);
    });

    it("a helper of the owner's run attaches the owner, not the member it saw", async () => {
      const parentRunId = await ownerRun();
      const clientTask = await memberTask();
      const onClient = await request(app).post(`/api/issues/${clientTask.id}/comments`).set(asRun(parentRunId)).send({ body: "Seen" });
      expect(onClient.status, JSON.stringify(onClient.body)).toBe(201);
      const [helper] = await db.insert(heartbeatRuns).values({
        companyId, agentId, invocationSource: "on_demand", status: "running", startedAt: new Date(),
        contextSnapshot: { parentRunId },
      }).returning();
      await initializeRunIdentity(db, { companyId, runId: helper!.id, responsibleUserId: OWNER, cause: "company_default",
        parentRunId });
      const target = await task();
      const res = await request(app).post(`/api/issues/${target.id}/comments`).set(asRun(helper!.id)).send({ body: "Helper" });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(await people(target.id)).toEqual([OWNER]);
    });
  });

  describe("tenant", () => {
    it("no link or people row crosses companies", async () => {
      const { runId } = await limitedRun();
      const otherCompany = randomUUID();
      await db.insert(companies).values({ id: otherCompany, name: "Other", issuePrefix: `O${otherCompany.slice(0, 6).toUpperCase()}` });
      const [foreign] = await db.insert(issues).values({ companyId: otherCompany, title: "Foreign", status: "todo" }).returning();
      // A run of company A named with company B's id: no link, nobody; B's task is only marked unproven.
      await linkRunToTask(db, { companyId: otherCompany, runId, issueId: foreign!.id });
      expect(await db.select().from(runAccessTasks).where(eq(runAccessTasks.issueId, foreign!.id))).toEqual([]);
      expect((await listTaskPeople(db, { companyId: otherCompany, issueId: foreign!.id })).map((row) => row.userId)).toEqual([null]);
      expect(await runPeople(db, { companyId: otherCompany, runId })).toEqual({ userIds: [], taskIds: [] });
      // The run's token cannot write to the other company's task at all.
      const res = await request(app).post(`/api/issues/${foreign!.id}/comments`).set(asRun(runId)).send({ body: "Cross" });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId, foreign!.id))).toEqual([]);
      expect(await db.select().from(issueAccessPeople).where(and(
        eq(issueAccessPeople.issueId, foreign!.id), eq(issueAccessPeople.companyId, companyId)))).toEqual([]);
    });
  });
});
