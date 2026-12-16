import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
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
  issueLabels,
  issueThreadInteractions,
  issues,
  labels,
  principalPermissionGrants,
  projects,
  runAccessTasks,
} from "@paperclipai/db";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { issueRoutes } from "../routes/issues.js";
import { accessService } from "../services/access.js";
import { addTaskPeople, listTaskPeople, resolveTaskInteraction } from "../services/issue-access-people.js";
import { issueService } from "../services/issues.js";
import { issueTreeControlService } from "../services/issue-tree-control.js";
import type { StorageService } from "../storage/types.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-17366 (plan PAR-16697 rev 4, "Verification" stage 1; census PAR-17364
 * section 3): the people of a task. Every D3 person action, as the limited
 * member, on the real path (auth middleware and route), puts the member on the
 * task; a status, label or priority change does not. A task inherits its
 * parent's list and the list of the caller's proven run, never of a run named
 * in a body. Nothing an agent key, a run token or a body sends removes anyone.
 * A failed people write fails the action.
 */

const support = await getEmbeddedPostgresTestSupport();

describe("issue access people database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("issue_access_people on the real path (PAR-16697 stage 1a)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  const OWNER = `owner-${randomUUID()}`;
  const MEMBER = `member-${randomUUID()}`;
  const FAILING = `failing-${randomUUID()}`;
  let companyId = "";
  let projectId = "";
  let otherProjectId = "";
  let agentId = "";
  let otherAgentId = "";
  let agentKey = "";

  const stored = new Map<string, Buffer>();
  const storage: StorageService = {
    provider: "local_disk",
    putFile: async (input) => {
      const objectKey = `${input.namespace}/${randomUUID()}`;
      stored.set(objectKey, input.body);
      return {
        provider: "local_disk", objectKey, contentType: input.contentType, byteSize: input.body.length,
        sha256: createHash("sha256").update(input.body).digest("hex"), originalFilename: input.originalFilename ?? null,
      };
    },
    getObject: async () => { throw new Error("not used"); },
    headObject: async () => { throw new Error("not used"); },
    deleteObject: async (_companyId, objectKey) => { stored.delete(objectKey); },
  };

  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "issue-access-people-routes");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-access-people-");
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
    await db.insert(companies).values({ id: companyId, name: "Task people",
      issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, defaultResponsibleUserId: OWNER });
    const now = new Date();
    await db.insert(authUsers).values([OWNER, MEMBER, FAILING].map((id) => ({
      id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([OWNER, MEMBER, FAILING].map((principalId) => ({
      companyId, principalType: "user" as const, principalId, status: "active",
      membershipRole: principalId === OWNER ? "owner" : "operator" })));
    await db.insert(principalPermissionGrants).values([MEMBER, FAILING].map((principalId) => ({
      companyId, principalType: "user" as const, principalId, permissionKey: "tasks:assign" })));
    const [project, otherProject] = await db.insert(projects).values([
      { companyId, name: "Main" }, { companyId, name: "Other" },
    ]).returning();
    projectId = project!.id;
    otherProjectId = otherProject!.id;
    const [agent, other] = await db.insert(agents).values(["Worker", "Helper"].map((name) => ({
      companyId, name, role: "engineer", status: "active", adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: false } }, permissions: {},
    }))).returning();
    agentId = agent!.id;
    otherAgentId = other!.id;
    await db.insert(principalPermissionGrants).values([agentId, otherAgentId].map((principalId) => ({
      companyId, principalType: "agent" as const, principalId, permissionKey: "tasks:assign" })));
    const token = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({ companyId, agentId, responsibleUserId: OWNER, name: "key",
      keyHash: createHash("sha256").update(token).digest("hex") });
    agentKey = `Bearer ${token}`;
    // Fail closed fixture: the people write for this one user raises, as a broken write would.
    await db.execute(sql.raw(`
      create function test_fail_people_write() returns trigger language plpgsql as $$
      begin
        if new.user_id = '${FAILING}' then raise exception 'fixture: people write failed'; end if;
        return new;
      end $$;
      create trigger test_fail_people_write before insert on issue_access_people
        for each row execute function test_fail_people_write();
    `));
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  }, 60_000);

  const asUser = (userId: string) => ({ "x-test-session": userId });
  const asRun = (runId: string, agent = agentId) => ({ authorization: `Bearer ${createLocalAgentJwt(agent, companyId, "codex_local", runId)}` });
  const asKey = (runId?: string) => ({ authorization: agentKey, ...(runId ? { "x-paperclip-run-id": runId } : {}) });

  /** A task written straight to the table, as code from before this change would: nobody on it. */
  async function task(values: Partial<typeof issues.$inferInsert> = {}) {
    const [row] = await db.insert(issues).values({
      companyId, projectId, title: "Task", status: "todo", createdByUserId: OWNER, ...values,
    }).returning();
    return row!;
  }

  async function people(issueId: string) {
    return (await listTaskPeople(db, { companyId, issueId })).map((row) => row.userId ?? `<${row.kind}>`).sort();
  }

  async function runOn(issueId: string | null, agent = agentId) {
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent, invocationSource: "assignment", status: "running",
      contextSnapshot: issueId ? { issueId } : {},
    }).returning();
    return run!.id;
  }

  async function memberTask() {
    const created = await request(app).post(`/api/companies/${companyId}/issues`).set(asUser(MEMBER))
      .send({ title: `Member's task ${randomUUID()}`, projectId, status: "todo" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body as { id: string };
  }

  describe("D3: each person action puts the member on the task (census F1 to F18)", () => {
    it("F1 create", async () => {
      const created = await memberTask();
      expect(await people(created.id)).toEqual([MEMBER]);
    });

    it("F2 assign, title, description, reopen, re-parent; F3 a person's checkout", async () => {
      const assign = await task();
      expect((await request(app).patch(`/api/issues/${assign.id}`).set(asUser(MEMBER)).send({ assigneeAgentId: agentId })).status).toBe(200);
      const title = await task();
      expect((await request(app).patch(`/api/issues/${title.id}`).set(asUser(MEMBER)).send({ title: "New title" })).status).toBe(200);
      const description = await task();
      expect((await request(app).patch(`/api/issues/${description.id}`).set(asUser(MEMBER)).send({ description: "Do it" })).status).toBe(200);
      const reopen = await task({ status: "done", completedAt: new Date() });
      expect((await request(app).patch(`/api/issues/${reopen.id}`).set(asUser(MEMBER)).send({ status: "todo" })).status).toBe(200);
      const checkout = await task();
      const checkedOut = await request(app).post(`/api/issues/${checkout.id}/checkout`).set(asUser(MEMBER))
        .send({ agentId, expectedStatuses: ["todo"] });
      expect(checkedOut.status, JSON.stringify(checkedOut.body)).toBe(200);
      for (const row of [assign, title, description, reopen, checkout]) expect(await people(row.id)).toEqual([MEMBER]);

      // Re-parent: the mover and the new parent's list.
      const parent = await task();
      await addTaskPeople(db, { companyId, issueId: parent.id, source: "user_action", userIds: [OWNER] });
      const moved = await task();
      expect((await request(app).patch(`/api/issues/${moved.id}`).set(asUser(MEMBER)).send({ parentId: parent.id })).status).toBe(200);
      expect(await people(moved.id)).toEqual([MEMBER, OWNER].sort());
    });

    it("F16 title route, F5 comment, F7 comment removal", async () => {
      const title = await task();
      expect((await request(app).put(`/api/issues/${title.id}/title`).set(asUser(MEMBER)).send({ title: "Named" })).status).toBe(200);
      const comment = await task();
      expect((await request(app).post(`/api/issues/${comment.id}/comments`).set(asUser(MEMBER)).send({ body: "Please" })).status).toBe(201);
      const removal = await task();
      const [own] = await db.insert(issueComments).values({ companyId, issueId: removal.id, authorUserId: MEMBER, body: "Old" }).returning();
      const removed = await request(app).delete(`/api/issues/${removal.id}/comments/${own!.id}`).set(asUser(MEMBER));
      expect(removed.status, JSON.stringify(removed.body)).toBe(200);
      for (const row of [title, comment, removal]) expect(await people(row.id)).toEqual([MEMBER]);
    });

    it("F6 queued comment edit", async () => {
      const runId = randomUUID();
      const row = await task({ status: "in_progress", assigneeAgentId: agentId });
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "assignment", status: "running",
        runtimeMode: "native", startedAt: new Date(), contextSnapshot: { issueId: row.id } });
      await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, row.id));
      const [queued] = await db.insert(issueComments).values({
        companyId, issueId: row.id, authorType: "user", authorUserId: MEMBER, body: "Queued message",
      }).returning();
      await db.insert(agentWakeupRequests).values({
        companyId, agentId, source: "issue_comment", reason: "Follow-up comments arrived during the active run",
        status: "deferred_issue_execution", requestedByActorType: "user", requestedByActorId: MEMBER,
        payload: { issueId: row.id, commentId: queued!.id,
          _paperclipWakeContext: { commentId: queued!.id, wakeCommentId: queued!.id, wakeCommentIds: [queued!.id] } },
      });
      const queue = await request(app).get(`/api/issues/${row.id}/queued-comments`).set(asUser(MEMBER));
      expect(queue.status, JSON.stringify(queue.body)).toBe(200);
      const edited = await request(app).patch(`/api/issues/${row.id}/queued-comments/${queued!.id}`).set(asUser(MEMBER))
        .send({ queueId: queue.body.queueId, revision: queue.body.revision, body: "Edited message" });
      expect(edited.status, JSON.stringify(edited.body)).toBe(200);
      expect(await people(row.id)).toEqual([MEMBER]);
    });

    it("F8 document write, F9 restore, F10 delete", async () => {
      const write = await task();
      const put = await request(app).put(`/api/issues/${write.id}/documents/plan`).set(asUser(OWNER))
        .send({ title: "Plan", format: "markdown", body: "One" });
      expect(put.status, JSON.stringify(put.body)).toBe(201);
      const second = await request(app).put(`/api/issues/${write.id}/documents/plan`).set(asUser(MEMBER))
        .send({ title: "Plan", format: "markdown", body: "Two", baseRevisionId: put.body.latestRevisionId });
      expect(second.status, JSON.stringify(second.body)).toBe(200);
      expect(await people(write.id)).toEqual([MEMBER, OWNER].sort());

      const restore = await task();
      const first = await request(app).put(`/api/issues/${restore.id}/documents/plan`).set(asUser(OWNER))
        .send({ title: "Plan", format: "markdown", body: "One" });
      await request(app).put(`/api/issues/${restore.id}/documents/plan`).set(asUser(OWNER))
        .send({ title: "Plan", format: "markdown", body: "Two", baseRevisionId: first.body.latestRevisionId });
      await db.delete(issueAccessPeople).where(eq(issueAccessPeople.issueId, restore.id));
      const restored = await request(app)
        .post(`/api/issues/${restore.id}/documents/plan/revisions/${first.body.latestRevisionId}/restore`).set(asUser(MEMBER)).send({});
      expect(restored.status, JSON.stringify(restored.body)).toBe(200);
      expect(await people(restore.id)).toEqual([MEMBER]);

      const remove = await task();
      await request(app).put(`/api/issues/${remove.id}/documents/notes`).set(asUser(OWNER))
        .send({ title: "Notes", format: "markdown", body: "Gone soon" });
      await db.delete(issueAccessPeople).where(eq(issueAccessPeople.issueId, remove.id));
      const deleted = await request(app).delete(`/api/issues/${remove.id}/documents/notes`).set(asUser(MEMBER));
      expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
      expect(await people(remove.id)).toEqual([MEMBER]);
    });

    it("F11 attachment added and removed", async () => {
      const added = await task();
      const upload = await request(app).post(`/api/companies/${companyId}/issues/${added.id}/attachments`).set(asUser(MEMBER))
        .attach("file", Buffer.from("hello"), { filename: "note.txt", contentType: "text/plain" });
      expect(upload.status, JSON.stringify(upload.body)).toBe(201);
      expect(await people(added.id)).toEqual([MEMBER]);

      const removedFrom = await task();
      const owners = await request(app).post(`/api/companies/${companyId}/issues/${removedFrom.id}/attachments`).set(asUser(OWNER))
        .attach("file", Buffer.from("bye"), { filename: "old.txt", contentType: "text/plain" });
      expect(owners.status, JSON.stringify(owners.body)).toBe(201);
      await db.delete(issueAccessPeople).where(eq(issueAccessPeople.issueId, removedFrom.id));
      const removal = await request(app).delete(`/api/attachments/${owners.body.id}`).set(asUser(MEMBER));
      expect(removal.status, JSON.stringify(removal.body)).toBe(200);
      expect(await people(removedFrom.id)).toEqual([MEMBER]);
    });

    it.each([
      ["answerQuestions", "respond", "ask_user_questions", {
        version: 1, questions: [{ id: "q", prompt: "Which?", selectionMode: "single", options: [{ id: "a", label: "A" }] }],
      }, { answers: [{ questionId: "q", optionIds: ["a"] }] }],
      ["acceptRequestConfirmation", "accept", "request_confirmation", { version: 1, prompt: "Proceed?" }, {}],
      ["rejectRequestConfirmation", "reject", "request_confirmation", { version: 1, prompt: "Proceed?" }, { reason: "No" }],
      ["acceptSuggestedTasks", "accept", "suggest_tasks", { version: 1, tasks: [{ clientKey: "k", title: "Spawned" }] }, { selectedClientKeys: ["k"] }],
      ["rejectSuggestedTasks", "reject", "suggest_tasks", { version: 1, tasks: [{ clientKey: "k", title: "Spawned" }] }, { reason: "No" }],
      ["submitItemVerdicts", "verdicts", "request_item_verdicts", {
        version: 1, prompt: "Review", items: [{ id: "i", label: "Item" }], verdicts: ["approve", "reject"],
      }, { verdicts: [{ id: "i", verdict: "approve" }] }],
      ["skipInteraction", "skip", "ask_user_questions", {
        version: 1, questions: [{ id: "q", prompt: "Which?", selectionMode: "single", options: [{ id: "a", label: "A" }] }],
      }, {}],
    ] as const)("F13 interaction answer: %s", async (_name, action, kind, payload, body) => {
      const row = await task({ assigneeAgentId: agentId });
      const [interaction] = await db.insert(issueThreadInteractions).values({
        companyId, issueId: row.id, kind, status: "pending", continuationPolicy: "wake_assignee",
        requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone", payload: payload as never,
      }).returning();
      const res = await request(app).post(`/api/issues/${row.id}/interactions/${interaction!.id}/${action}`).set(asUser(MEMBER)).send(body);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await people(row.id)).toEqual([MEMBER]);
    });

    it("F17 a person's tree restore reopens and adds; F18 a member archive's reassignment adds the archiving person", async () => {
      // The owner cancels the tree (the hold keeps each task's status), the member restores it.
      const cancelled = await task({ status: "todo" });
      const tree = issueTreeControlService(db);
      const cancelHold = await tree.createHold(companyId, cancelled.id, {
        mode: "cancel", actor: { actorType: "user", actorId: OWNER, userId: OWNER },
      });
      await db.update(issues).set({ status: "cancelled", cancelledAt: new Date() }).where(eq(issues.id, cancelled.id));
      const restoreHold = await tree.createHold(companyId, cancelled.id, {
        mode: "restore", actor: { actorType: "user", actorId: MEMBER, userId: MEMBER },
      });
      expect(cancelHold.hold.id).toBeTruthy();
      await tree.restoreIssueStatusesForHold(companyId, cancelled.id, restoreHold.hold.id, {
        actor: { actorType: "user", actorId: MEMBER, userId: MEMBER },
      });
      expect(await people(cancelled.id)).toEqual([MEMBER]);

      const departing = `departing-${randomUUID()}`;
      const now = new Date();
      await db.insert(authUsers).values({ id: departing, name: departing, email: `${departing}@example.test`, createdAt: now, updatedAt: now });
      const [membership] = await db.insert(companyMemberships).values({
        companyId, principalType: "user", principalId: departing, status: "active", membershipRole: "operator",
      }).returning();
      const theirs = await task({ assigneeUserId: departing });
      await accessService(db).archiveMember(companyId, membership!.id, { reassignment: { assigneeAgentId: agentId }, actorUserId: OWNER });
      expect(await people(theirs.id)).toEqual([OWNER]);
    });
  });

  it("D3: a status, label or priority change puts nobody on the task", async () => {
    const row = await task({ status: "backlog" });
    const [label] = await db.insert(labels).values({ companyId, name: `l-${randomUUID().slice(0, 8)}`, color: "#000000" }).returning();
    for (const body of [{ status: "todo" }, { priority: "high" }, { labelIds: [label!.id] }, { status: "backlog" }]) {
      const res = await request(app).patch(`/api/issues/${row.id}`).set(asUser(MEMBER)).send(body);
      expect(res.status, `${JSON.stringify(body)} ${JSON.stringify(res.body)}`).toBe(200);
    }
    expect(await db.select().from(issueLabels).where(eq(issueLabels.issueId, row.id))).toHaveLength(1);
    expect(await people(row.id)).toEqual([]);
  });

  describe("inheritance", () => {
    it("two levels and 14 levels down the parent chain, whoever creates the child", async () => {
      const root = await memberTask();
      let parentId = root.id;
      const chain: string[] = [];
      for (let level = 2; level <= 14; level += 1) {
        // A long-lived key proves no run, so the parent's list is the only source here.
        const child = await request(app).post(`/api/companies/${companyId}/issues`).set(asKey())
          .send({ title: `Level ${level}`, projectId, parentId, status: "backlog" });
        expect(child.status, JSON.stringify(child.body)).toBe(201);
        chain.push(child.body.id);
        parentId = child.body.id;
      }
      // Stage 1b: each key write also marks its task unproven (and the child inherits that row).
      expect(await people(chain[0]!)).toEqual(["<unproven_write>", MEMBER]);
      expect(chain).toHaveLength(13);
      expect(await people(chain[12]!)).toEqual(["<unproven_write>", MEMBER]);
    });

    it("a delegated task, a follow-up and an unblock task made by a run on the member's task", async () => {
      const source = await memberTask();
      const runId = await runOn(source.id);
      const delegated = await request(app).post(`/api/issues/${source.id}/children`).set(asRun(runId))
        .send({ title: "Delegated", assigneeAgentId: otherAgentId, status: "backlog" });
      expect(delegated.status, JSON.stringify(delegated.body)).toBe(201);
      const followUp = await request(app).post(`/api/companies/${companyId}/issues`).set(asRun(runId))
        .send({ title: "Follow-up", projectId, parentId: null, status: "backlog" });
      expect(followUp.status, JSON.stringify(followUp.body)).toBe(201);
      // Re-created elsewhere: no parent, another project; the member's task waits on it.
      const unblock = await request(app).post(`/api/companies/${companyId}/issues`).set(asRun(runId))
        .send({ title: "Unblock", projectId: otherProjectId, parentId: null, status: "backlog" });
      expect(unblock.status, JSON.stringify(unblock.body)).toBe(201);
      for (const created of [delegated.body.issue ?? delegated.body, followUp.body, unblock.body]) {
        expect(await people(created.id)).toEqual([MEMBER]);
      }
      // PAR-20405: a link alone (the run wrote to the member's task, but was not
      // woken for it and does not work for him) does not carry him further.
      const linkedRun = await runOn(null);
      await db.insert(runAccessTasks).values({ companyId, runId: linkedRun, issueId: source.id });
      const linked = await request(app).post(`/api/companies/${companyId}/issues`).set(asRun(linkedRun))
        .send({ title: "From a linked run", projectId, parentId: null, status: "backlog" });
      expect(linked.status, JSON.stringify(linked.body)).toBe(201);
      expect(await people(linked.body.id)).toEqual([]);
    });

    it("a body naming a full-access run as originRunId changes nothing", async () => {
      const source = await memberTask();
      const limitedRun = await runOn(source.id);
      const systemTask = await task({ createdByUserId: null });
      const fullAccessRun = await runOn(systemTask.id);
      const named = await request(app).post(`/api/companies/${companyId}/issues`).set(asRun(limitedRun))
        .send({ title: "Named a system run", projectId, parentId: null, status: "backlog", originRunId: fullAccessRun });
      expect(named.status, JSON.stringify(named.body)).toBe(201);
      expect(await people(named.body.id)).toEqual([MEMBER]);
      // A key naming the member's run (header and body) proves no run: the body run is audit data only.
      const byKey = await request(app).post(`/api/companies/${companyId}/issues`).set(asKey(limitedRun))
        .send({ title: "By key", projectId, parentId: null, status: "backlog", originRunId: limitedRun, authenticatedRunId: limitedRun,
          agentWrite: { runId: limitedRun, proven: true } });
      expect(byKey.status, JSON.stringify(byKey.body)).toBe(201);
      // Stage 1b: the key's write leaves only an unproven row; the member's run is not linked.
      expect(await people(byKey.body.id)).toEqual(["<unproven_write>"]);
      expect((await db.select({ originRunId: issues.originRunId }).from(issues).where(eq(issues.id, byKey.body.id)))[0]?.originRunId)
        .toBe(limitedRun);
    });
  });

  it("nothing removes: agent key, run token, plugin call and request body each try to drop or replace people", async () => {
    const row = await memberTask();
    const emptyParent = await task({ createdByUserId: null });
    const runId = await runOn(row.id);
    const forged = { issueAccessPeople: [], accessPeople: [OWNER], people: [], removedAt: new Date().toISOString() };
    const byKey = await request(app).patch(`/api/issues/${row.id}`).set(asKey(runId)).send({ ...forged, parentId: emptyParent.id });
    expect(byKey.status, JSON.stringify(byKey.body)).toBe(200);
    const byRun = await request(app).patch(`/api/issues/${row.id}`).set(asRun(runId)).send({ ...forged, assigneeAgentId: otherAgentId });
    expect([200, 403, 409, 422]).toContain(byRun.status);
    // A plugin call reaches the same service write the plugin host makes.
    await issueService(db).update(row.id, { ...(forged as object), title: "Plugin edit", parentId: null } as never);
    const byBody = await request(app).patch(`/api/issues/${row.id}`).set(asUser(OWNER)).send({ ...forged, status: "todo" });
    expect(byBody.status, JSON.stringify(byBody.body)).toBe(200);
    expect(await people(row.id)).toContain(MEMBER);
    expect(await db.select().from(issueAccessPeople).where(and(
      eq(issueAccessPeople.issueId, row.id), sql`${issueAccessPeople.removedAt} is not null`))).toEqual([]);
  });

  it("fail closed: the people write fails and the action fails", async () => {
    const before = await db.select({ count: sql<number>`count(*)::int` }).from(issues).where(eq(issues.companyId, companyId));
    const created = await request(app).post(`/api/companies/${companyId}/issues`).set(asUser(FAILING))
      .send({ title: "Never written", projectId, status: "todo" });
    expect(created.status).toBe(500);
    const after = await db.select({ count: sql<number>`count(*)::int` }).from(issues).where(eq(issues.companyId, companyId));
    expect(after[0]!.count).toBe(before[0]!.count);

    const row = await task();
    const edit = await request(app).patch(`/api/issues/${row.id}`).set(asUser(FAILING)).send({ title: "Never shown" });
    expect(edit.status).toBe(500);
    expect((await db.select({ title: issues.title }).from(issues).where(eq(issues.id, row.id)))[0]!.title).toBe("Task");
    const comment = await request(app).post(`/api/issues/${row.id}/comments`).set(asUser(FAILING)).send({ body: "Never posted" });
    expect(comment.status).toBe(500);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, row.id))).toEqual([]);
  });

  it("F13 funnel: only a person's resolved answer adds; an agent's or a pending row adds nobody", async () => {
    const row = await task();
    const base = { companyId, issueId: row.id };
    await resolveTaskInteraction(db, [
      { ...base, status: "pending", resolvedByUserId: OWNER, resolvedByAgentId: null },
      { ...base, status: "accepted", resolvedByUserId: OWNER, resolvedByAgentId: agentId },
    ]);
    expect(await people(row.id)).toEqual([]);
    await resolveTaskInteraction(db, [{ ...base, status: "accepted", resolvedByUserId: MEMBER, resolvedByAgentId: null }]);
    expect(await people(row.id)).toEqual([MEMBER]);
  });

  it("tenant: another company's task passes nobody on", async () => {
    const otherCompany = randomUUID();
    await db.insert(companies).values({ id: otherCompany, name: "Other", issuePrefix: `O${otherCompany.slice(0, 6).toUpperCase()}` });
    const [foreign] = await db.insert(issues).values({ companyId: otherCompany, title: "Foreign", status: "todo" }).returning();
    await addTaskPeople(db, { companyId: otherCompany, issueId: foreign!.id, source: "user_action", userIds: [MEMBER] });
    const row = await task();
    await addTaskPeople(db, { companyId, issueId: row.id, source: "from_parent", fromIssueIds: [foreign!.id] });
    expect(await people(row.id)).toEqual([]);
  });

  it("today's insert statements still pass and the code from before ignores the tables", async () => {
    // The statements of the code before this change: raw inserts, updates and deletes, no people.
    const [row] = await db.insert(issues).values({ companyId, title: "Old path", status: "todo" }).returning();
    await db.update(issues).set({ title: "Old edit", assigneeAgentId: agentId }).where(eq(issues.id, row!.id));
    await db.insert(issueComments).values({ companyId, issueId: row!.id, authorUserId: MEMBER, body: "Old comment" });
    expect(await people(row!.id)).toEqual([]);
    const runId = await runOn(row!.id);
    await db.insert(runAccessTasks).values({ companyId, runId, issueId: row!.id });
    await addTaskPeople(db, { companyId, issueId: row!.id, source: "user_action", userIds: [MEMBER] });
    await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    await db.delete(issues).where(eq(issues.id, row!.id));
    expect(await db.select().from(issueAccessPeople).where(eq(issueAccessPeople.issueId, row!.id))).toEqual([]);
    expect(await db.select().from(runAccessTasks).where(eq(runAccessTasks.issueId, row!.id))).toEqual([]);
  });
});
