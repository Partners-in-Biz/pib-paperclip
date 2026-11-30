import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agentWakeupRequests,
  agents,
  authUsers,
  boardApiKeys,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
  planningCanvasAgentGrants,
  planningCanvases,
  principalPermissionGrants,
  projects,
} from "@paperclipai/db";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { planningCanvasChatRoutes } from "../routes/planning-canvas-chat.js";
import { planningCanvasSharingRoutes } from "../routes/planning-canvas-sharing.js";
import { planningCanvasRoutes } from "../routes/planning-canvases.js";
import type { AuthorizationActor } from "../services/authorization.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import {
  PLANNING_CANVAS_AGENT_GRANTS_ENV,
  agentRunCanvasLevel,
  planningCanvasAgentGrantEligible,
  planningCanvasChatAgentLevel,
  writePlanningCanvasAgentGrant,
} from "../services/planning-canvas-access.js";
import { PLANNING_CANVAS_CHAT_REVOKED_TEXT, assertPlanningCanvasChatAgentAccess } from "../services/planning-canvas-chat.js";
import { planningCanvasOpsService } from "../services/planning-canvas-ops.js";
import { PLANNING_CANVAS_CHAT_ENV } from "../services/planning-canvas-switches.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * A3 (PAR-15441, plan PAR-15423 rev 3 ticket A3, Q11, Q12, section G): board
 * chat on personal boards. The `chat` grant source and its CHECK, the writer in
 * the send transaction, the precheck before anything is created or woken, the
 * sticky revoke and "Allow again". Real router and real `actorMiddleware` on
 * embedded Postgres; the run's level is read through the middleware with a run
 * JWT. The run's acting person is proven in planning-canvas-chat-wakes.test.ts.
 */

const support = await getEmbeddedPostgresTestSupport();

describe("planning canvas chat grant database support", () => {
  it("embedded Postgres runs here", () => {
    expect(support.supported, JSON.stringify(support)).toBe(true);
  });
});

describe("assertPlanningCanvasChatAgentAccess (Q11, Q12)", () => {
  const codeOf = (access: Parameters<typeof assertPlanningCanvasChatAgentAccess>[0]) => {
    try {
      assertPlanningCanvasChatAgentAccess(access);
      return "accepted";
    } catch (err) {
      return (err as { details?: { code?: string }; message: string }).details?.code ?? (err as Error).message;
    }
  };
  it.each([
    ["none", false, "canvas_agent_no_access"],
    ["view", false, "canvas_agent_read_only"],
    ["comment", false, "canvas_agent_read_only"],
    ["edit", false, "accepted"],
    ["admin", false, "accepted"],
    ["edit", true, "canvas_agent_access_revoked"],
    ["none", true, "canvas_agent_access_revoked"],
  ] as const)("level %s, revoked %s: %s", (level, revoked, expected) => {
    expect(codeOf({ level, revoked, countsGrant: !revoked })).toBe(expected);
  });
  it("the revoke refusal carries the revoke text", () => {
    expect(() => assertPlanningCanvasChatAgentAccess({ level: "edit", revoked: true, countsGrant: false })).toThrow(PLANNING_CANVAS_CHAT_REVOKED_TEXT);
  });
});

(support.supported ? describe : describe.skip)("board chat on personal boards (A3, PAR-15441)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  const wakes: Array<{ agentId: string; payload: Record<string, unknown> | null | undefined }> = [];

  const OWNER = `owner-${randomUUID()}`;
  const ADMIN = `admin-${randomUUID()}`;
  const EDITOR = `editor-${randomUUID()}`;
  const RESTRICTED = `restricted-${randomUUID()}`;
  let Y = "", agentA = "", projectP = "";

  const session = (userId: string) => ({ "x-test-session": userId, origin: "http://localhost" });
  const chatUrl = (boardId: string) => `/api/companies/${Y}/planning-canvases/${boardId}/chat`;
  const chat = (headers: Record<string, string>, boardId: string, extra: Record<string, unknown> = {}) =>
    request(app).post(chatUrl(boardId)).set(headers).send({ agentId: agentA, body: "Sort my notes", clientRequestId: randomUUID(), ...extra });
  const grantsUrl = (boardId: string) => `/api/companies/${Y}/planning-canvases/${boardId}/agent-grants`;

  async function makeBoard(values: Partial<typeof planningCanvases.$inferInsert> = {}) {
    const [row] = await db
      .insert(planningCanvases)
      .values({ companyId: Y, userId: OWNER, title: `Board ${randomUUID().slice(0, 6)}`, scope: "personal", ...values })
      .returning();
    await planningCanvasOpsService(db).applyOps({
      companyId: row!.companyId,
      boardId: row!.id,
      actor: { type: "user", id: row!.userId! },
      batch: { ops: [{ op: "add", item: { itemType: "node", key: "n1", kind: "sticky", x: 0, y: 0, width: 100, height: 80, zIndex: 1, color: "yellow", title: "Mine", content: "" } }] },
    });
    return row!;
  }
  const threadsOf = (boardId: string) =>
    db.select().from(issues).where(and(eq(issues.companyId, Y), eq(issues.originKind, "planning_canvas"), eq(issues.originId, `${boardId}:chat`)));
  const grantsOf = (boardId: string) => db.select().from(planningCanvasAgentGrants).where(eq(planningCanvasAgentGrants.boardId, boardId));
  async function makeIssue() {
    const [row] = await db.insert(issues).values({ companyId: Y, title: "Scratch", status: "todo", priority: "medium", createdByUserId: OWNER }).returning();
    return row!;
  }
  async function boardKey(userId: string) {
    const token = `pcp_${randomUUID()}`;
    await db.insert(boardApiKeys).values({ userId, name: "test", keyHash: createHash("sha256").update(token).digest("hex") });
    return { authorization: `Bearer ${token}` };
  }
  /** The level a run of agent A for `person` gets on the board, through the real middleware with a run JWT. */
  async function runLevel(boardId: string, person: string) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId: Y, agentId: agentA, status: "running", responsibleUserId: person });
    const res = await request(app)
      .get(`/api/companies/${Y}/planning-canvases/${boardId}`)
      .set({ authorization: `Bearer ${createLocalAgentJwt(agentA, Y, "process", runId, person)}`, "x-paperclip-run-id": runId });
    return res.status;
  }
  function withUnreadableSwitch<T>(fn: () => Promise<T>): Promise<T> {
    const original = process.env;
    process.env = new Proxy({ ...original, [PLANNING_CANVAS_AGENT_GRANTS_ENV]: "on" }, {
      get(target, prop) {
        if (prop === PLANNING_CANVAS_AGENT_GRANTS_ENV) throw new Error("fixture: env unreadable");
        return Reflect.get(target, prop);
      },
    });
    return fn().finally(() => {
      process.env = original;
    });
  }
  const sessionActor = (userId: string): AuthorizationActor => ({
    type: "board", userId, source: "session", isInstanceAdmin: false, companyIds: [Y],
    memberships: [{ companyId: Y, status: "active", membershipRole: "operator" }],
  } as AuthorizationActor);

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-planning-canvas-chat-grants-");
    db = createDb(tempDb.connectionString);
    app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, {
      deploymentMode: "authenticated",
      resolveSession: async (req) => {
        const userId = req.header("x-test-session");
        return userId ? ({ session: { id: `session-${userId}`, userId }, user: { id: userId, name: userId, email: null } } as never) : null;
      },
    }));
    const api = express.Router();
    api.use(memberRestrictionRouteGuard(db));
    const heartbeat = {
      wakeup: async (agentId: string, opts: { reason?: string | null; payload?: Record<string, unknown> | null }) => {
        wakes.push({ agentId, payload: opts.payload });
        await db.insert(agentWakeupRequests).values({ companyId: Y, agentId, source: "assignment", reason: opts.reason ?? null, payload: opts.payload ?? null });
        return null;
      },
    };
    api.use(planningCanvasRoutes(db));
    api.use(planningCanvasSharingRoutes(db));
    api.use(planningCanvasChatRoutes(db, { heartbeat }));
    app.use("/api", api);
    app.use(errorHandler);

    const [y] = await db.insert(companies).values({ name: "Y", issuePrefix: `G${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" }).returning();
    Y = y!.id;
    const now = new Date();
    const people = [OWNER, ADMIN, EDITOR, RESTRICTED];
    await db.insert(authUsers).values(people.map((id) => ({ id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    const [a] = await db.insert(agents).values({ companyId: Y, name: "Agent A", role: "engineer", adapterType: "process", status: "idle" }).returning();
    agentA = a!.id;
    await db.insert(companyMemberships).values([
      { companyId: Y, principalType: "user", principalId: OWNER, status: "active", membershipRole: "operator" },
      { companyId: Y, principalType: "user", principalId: ADMIN, status: "active", membershipRole: "admin" },
      { companyId: Y, principalType: "user", principalId: EDITOR, status: "active", membershipRole: "operator" },
      { companyId: Y, principalType: "user", principalId: RESTRICTED, status: "active", membershipRole: "operator", restricted: true, restrictedAgentIds: [agentA] },
    ]);
    await db.insert(principalPermissionGrants).values([OWNER, EDITOR, RESTRICTED].map((principalId) => ({
      companyId: Y, principalType: "user" as const, principalId, permissionKey: "tasks:assign",
    })));
    const [p] = await db.insert(projects).values({ companyId: Y, name: "Open project", privacyOwnerUserId: OWNER }).returning();
    projectP = p!.id;
  }, 120_000);

  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "planning-canvas-chat-grants");
    vi.stubEnv(PLANNING_CANVAS_CHAT_ENV, "on");
    vi.stubEnv(PLANNING_CANVAS_AGENT_GRANTS_ENV, "on");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    wakes.length = 0;
  });
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  describe("migration 0459: the source CHECK", () => {
    it.each(["mention", "handoff", "chat"] as const)("a %s row passes the CHECK", async (source) => {
      const board = await makeBoard();
      const issue = await makeIssue();
      const [row] = await db.insert(planningCanvasAgentGrants)
        .values({ companyId: Y, boardId: board.id, agentId: agentA, issueId: issue.id, grantedByUserId: OWNER, source }).returning();
      expect(row!.source).toBe(source);
    });
    it("any other source is refused by the CHECK", async () => {
      const board = await makeBoard();
      const issue = await makeIssue();
      await expect(db.insert(planningCanvasAgentGrants)
        .values({ companyId: Y, boardId: board.id, agentId: agentA, issueId: issue.id, grantedByUserId: OWNER, source: "bogus" as never }))
        .rejects.toThrow();
    });
  });

  describe("first message, open thread, repeat, reopen", () => {
    it("first message to a new thread: precheck passes, one chat row for the thread, and the run gets edit", async () => {
      const board = await makeBoard();
      expect(await runLevel(board.id, OWNER)).toBe(404);
      const res = await chat(session(OWNER), board.id);
      expect(res.status, res.text).toBe(201);
      expect(res.body.thread).toBe("created");
      const grants = await grantsOf(board.id);
      expect(grants.map((g) => ({ source: g.source, issueId: g.issueId, agentId: g.agentId, grantedByUserId: g.grantedByUserId, revokedAt: g.revokedAt })))
        .toEqual([{ source: "chat", issueId: res.body.threadIssueId, agentId: agentA, grantedByUserId: OWNER, revokedAt: null }]);
      expect(wakes).toHaveLength(1);
      expect(await runLevel(board.id, OWNER)).toBe(200);
      expect(await agentRunCanvasLevel(db, { agentId: agentA, personId: OWNER, board })).toBe("edit");
      // Reader (A2): a run for anyone else, or with no person, still gets nothing.
      expect(await runLevel(board.id, EDITOR)).toBe(404);
      expect(await agentRunCanvasLevel(db, { agentId: agentA, personId: null, board })).toBe("none");
    });

    it("a second message keeps one row; a clientRequestId repeat writes nothing", async () => {
      const board = await makeBoard();
      const first = await chat(session(OWNER), board.id);
      expect(first.status, first.text).toBe(201);
      const [before] = await grantsOf(board.id);
      const clientRequestId = randomUUID();
      const second = await chat(session(OWNER), board.id, { body: "And the risks", clientRequestId });
      expect(second.status, second.text).toBe(201);
      const repeat = await chat(session(OWNER), board.id, { body: "And the risks", clientRequestId });
      expect(repeat.status, repeat.text).toBe(200);
      expect(repeat.body.repeat).toBe(true);
      const after = await grantsOf(board.id);
      expect(after).toHaveLength(1);
      expect(after[0]).toEqual(before);
    });

    it("a done thread: the grant opens nothing until the next message reopens the thread and writes its row", async () => {
      const board = await makeBoard();
      const first = await chat(session(OWNER), board.id);
      expect(first.status, first.text).toBe(201);
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, first.body.threadIssueId));
      // Thread issue done: none.
      expect(await agentRunCanvasLevel(db, { agentId: agentA, personId: OWNER, board })).toBe("none");
      expect(await runLevel(board.id, OWNER)).toBe(404);
      // The reopen path calls the writer itself: drop the row, and the reopen writes it again.
      await db.delete(planningCanvasAgentGrants).where(eq(planningCanvasAgentGrants.boardId, board.id));
      const next = await chat(session(OWNER), board.id, { body: "One more thing" });
      expect(next.status, next.text).toBe(201);
      expect(next.body.thread).toBe("reopened");
      expect((await grantsOf(board.id)).map((g) => ({ source: g.source, issueId: g.issueId, revokedAt: g.revokedAt })))
        .toEqual([{ source: "chat", issueId: first.body.threadIssueId, revokedAt: null }]);
      expect(await runLevel(board.id, OWNER)).toBe(200);
    });

    it("a company board writes no grant and still chats", async () => {
      const board = await makeBoard({ scope: "company", memberAccess: "edit" });
      const res = await chat(session(OWNER), board.id);
      expect(res.status, res.text).toBe(201);
      expect(await grantsOf(board.id)).toEqual([]);
    });
  });

  describe("refusals before anything is created or woken", () => {
    async function expectNothingWritten(boardId: string) {
      expect(await threadsOf(boardId)).toEqual([]);
      expect(await grantsOf(boardId)).toEqual([]);
      expect(wakes).toEqual([]);
    }

    it("the switch is off: canvas_agent_no_access", async () => {
      vi.stubEnv(PLANNING_CANVAS_AGENT_GRANTS_ENV, "off");
      const board = await makeBoard();
      const res = await chat(session(OWNER), board.id);
      expect(res.status, res.text).toBe(403);
      expect(res.body.code).toBe("canvas_agent_no_access");
      await expectNothingWritten(board.id);
    });

    it("reading the switch throws: canvas_agent_no_access, the writer writes nothing, the precheck counts nothing", async () => {
      const board = await makeBoard();
      const issue = await makeIssue();
      await withUnreadableSwitch(async () => {
        const res = await chat(session(OWNER), board.id);
        expect(res.status, res.text).toBe(403);
        expect(res.body.code).toBe("canvas_agent_no_access");
        const actor = sessionActor(OWNER);
        expect(planningCanvasAgentGrantEligible(actor, board)).toBe(false);
        expect(await writePlanningCanvasAgentGrant(db, { actor, board, agentId: agentA, issueId: issue.id, source: "chat" })).toBeNull();
        expect(await planningCanvasChatAgentLevel(db, { asker: actor, board, agentId: agentA, threadIssueId: null }))
          .toEqual({ level: "none", countsGrant: false, revoked: false });
      });
      await expectNothingWritten(board.id);
    });

    it("the owner's board key (not a session): no row, and the precheck refuses", async () => {
      const board = await makeBoard();
      const res = await chat(await boardKey(OWNER), board.id);
      expect(res.status, res.text).toBe(403);
      expect(res.body.code).toBe("canvas_agent_no_access");
      await expectNothingWritten(board.id);
    });

    it("a non-owner asker: the precheck counts no grant and the writer writes none", async () => {
      const board = await makeBoard();
      const issue = await makeIssue();
      // The route answers the unknown-id 404 first (the member cannot open the owner's personal board).
      expect((await chat(session(EDITOR), board.id)).status).toBe(404);
      const actor = sessionActor(EDITOR);
      expect(await planningCanvasChatAgentLevel(db, { asker: actor, board, agentId: agentA, threadIssueId: null }))
        .toEqual({ level: "none", countsGrant: false, revoked: false });
      expect(await writePlanningCanvasAgentGrant(db, { actor, board, agentId: agentA, issueId: issue.id, source: "chat" })).toBeNull();
      await expectNothingWritten(board.id);
    });

    it("a restricted owner: the run would get none, so the message is refused and nothing is written", async () => {
      const board = await makeBoard({ userId: RESTRICTED });
      expect((await planningCanvasChatAgentLevel(db, { asker: sessionActor(RESTRICTED), board, agentId: agentA, threadIssueId: null })).level).toBe("none");
      const res = await chat(session(RESTRICTED), board.id);
      expect(res.status, res.text).toBeGreaterThanOrEqual(400);
      await expectNothingWritten(board.id);
    });

    it("a project board the agent cannot read: canvas_agent_no_access", async () => {
      const [privateProject] = await db.insert(projects).values({ companyId: Y, name: "Private", visibility: "private", privacyOwnerUserId: OWNER }).returning();
      const board = await makeBoard({ scope: "project", projectId: privateProject!.id, memberAccess: "edit" });
      const res = await chat(session(OWNER), board.id);
      expect(res.status, res.text).toBe(403);
      expect(res.body.code).toBe("canvas_agent_no_access");
      expect(await threadsOf(board.id)).toEqual([]);
      expect(wakes).toEqual([]);
      // Control: an open project board chats.
      const open = await makeBoard({ scope: "project", projectId: projectP, memberAccess: "edit" });
      expect((await chat(session(OWNER), open.id)).status).toBe(201);
    });
  });

  describe("sticky revoke and Allow again (Q12)", () => {
    it("owner revokes, then sends: still revoked, refused with the revoke text; Allow again, then send: accepted", async () => {
      const board = await makeBoard();
      const first = await chat(session(OWNER), board.id);
      expect(first.status, first.text).toBe(201);
      const [grant] = await grantsOf(board.id);
      const revoked = await request(app).delete(`${grantsUrl(board.id)}/${grant!.id}`).set(session(OWNER));
      expect(revoked.status, revoked.text).toBe(200);
      expect(await runLevel(board.id, OWNER)).toBe(404);
      const commentsBefore = await db.select().from(issueComments).where(eq(issueComments.issueId, first.body.threadIssueId));
      wakes.length = 0;

      const refused = await chat(session(OWNER), board.id, { body: "Are you there?" });
      expect(refused.status, refused.text).toBe(403);
      expect(refused.body).toMatchObject({ code: "canvas_agent_access_revoked", error: PLANNING_CANVAS_CHAT_REVOKED_TEXT });
      expect((await grantsOf(board.id))[0]!.revokedAt).not.toBeNull();
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId, first.body.threadIssueId))).toHaveLength(commentsBefore.length);
      expect(wakes).toEqual([]);

      // A revoked thread that is done is refused too: the reopen never renews the row.
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, first.body.threadIssueId));
      expect((await chat(session(OWNER), board.id)).body.code).toBe("canvas_agent_access_revoked");
      expect((await db.select().from(issues).where(eq(issues.id, first.body.threadIssueId)))[0]!.status).toBe("done");
      await db.update(issues).set({ status: "todo" }).where(eq(issues.id, first.body.threadIssueId));

      const allowed = await request(app).post(`${grantsUrl(board.id)}/${grant!.id}/allow`).set(session(OWNER)).send({});
      expect(allowed.status, allowed.text).toBe(200);
      expect(allowed.body.revokedAt).toBeNull();
      const accepted = await chat(session(OWNER), board.id, { body: "Now?" });
      expect(accepted.status, accepted.text).toBe(201);
      expect(await runLevel(board.id, OWNER)).toBe(200);
    });

    it("the writer leaves a revoked chat row revoked; a mention or hand-off on its own issue still renews", async () => {
      const board = await makeBoard();
      const actor = sessionActor(OWNER);
      for (const source of ["chat", "mention", "handoff"] as const) {
        const issue = await makeIssue();
        await db.insert(planningCanvasAgentGrants).values({ companyId: Y, boardId: board.id, agentId: agentA, issueId: issue.id,
          grantedByUserId: OWNER, source, revokedAt: new Date() });
        const row = await writePlanningCanvasAgentGrant(db, { actor, board, agentId: agentA, issueId: issue.id, source });
        expect({ source, revoked: row?.revokedAt !== null }).toEqual({ source, revoked: source === "chat" });
      }
    });

    it("Allow again: owner session only; a board key, an admin who is not the owner and a switched-off instance are refused", async () => {
      const board = await makeBoard();
      expect((await chat(session(OWNER), board.id)).status).toBe(201);
      const [grant] = await grantsOf(board.id);
      await request(app).delete(`${grantsUrl(board.id)}/${grant!.id}`).set(session(OWNER));
      const allow = (headers: Record<string, string>) => request(app).post(`${grantsUrl(board.id)}/${grant!.id}/allow`).set(headers).send({});

      const byKey = await allow(await boardKey(OWNER));
      expect(byKey.status, byKey.text).toBe(403);
      expect(byKey.body.code).toBe("canvas_agent_grant_owner_session_only");
      // A company admin cannot open the owner's personal board at all: the unknown-id answer.
      expect((await allow(session(ADMIN))).status).toBe(404);
      vi.stubEnv(PLANNING_CANVAS_AGENT_GRANTS_ENV, "off");
      expect((await allow(session(OWNER))).body.code).toBe("canvas_agent_grant_owner_session_only");
      vi.stubEnv(PLANNING_CANVAS_AGENT_GRANTS_ENV, "on");
      expect((await grantsOf(board.id))[0]!.revokedAt).not.toBeNull();
      expect((await request(app).post(`${grantsUrl(board.id)}/${randomUUID()}/allow`).set(session(OWNER)).send({})).status).toBe(404);
      expect((await allow(session(OWNER))).status).toBe(200);
      expect((await grantsOf(board.id))[0]!.revokedAt).toBeNull();
    });
  });

  describe("one eligibility predicate (Quinn condition 3)", () => {
    // Fails when the chat writer or the precheck changes its own condition alone: for every
    // actor, board and switch state, the precheck counts a grant exactly when the writer writes one.
    it("the precheck counts the grant exactly when the chat writer writes it", async () => {
      const personal = await makeBoard();
      const company = await makeBoard({ scope: "company", memberAccess: "edit" });
      const project = await makeBoard({ scope: "project", projectId: projectP, memberAccess: "edit" });
      const othersPersonal = await makeBoard({ userId: EDITOR });
      const actors: Array<[string, AuthorizationActor]> = [
        ["owner session", sessionActor(OWNER)],
        ["owner board key", { ...sessionActor(OWNER), source: "board_key" } as AuthorizationActor],
        ["owner local implicit", { ...sessionActor(OWNER), source: "local_implicit" } as AuthorizationActor],
        ["member session", sessionActor(EDITOR)],
        ["agent", { type: "agent", agentId: agentA, companyId: Y, source: "agent_jwt", onBehalfOfUserId: OWNER } as AuthorizationActor],
      ];
      const seen = new Set<string>();
      for (const how of ["on", "off", "throws"] as const) {
        for (const [label, actor] of actors) {
          for (const board of [personal, othersPersonal, company, project]) {
            const issue = await makeIssue();
            const check = async () => {
              const access = await planningCanvasChatAgentLevel(db, { asker: actor, board, agentId: agentA, threadIssueId: issue.id });
              const written = await writePlanningCanvasAgentGrant(db, { actor, board, agentId: agentA, issueId: issue.id, source: "chat" });
              return { countsGrant: access.countsGrant, wrote: written !== null };
            };
            vi.stubEnv(PLANNING_CANVAS_AGENT_GRANTS_ENV, how === "off" ? "off" : "on");
            const result = how === "throws" ? await withUnreadableSwitch(check) : await check();
            seen.add(`${result.countsGrant}`);
            expect({ how, label, board: board.scope, countsGrant: result.countsGrant })
              .toEqual({ how, label, board: board.scope, countsGrant: result.wrote });
            await db.delete(planningCanvasAgentGrants).where(eq(planningCanvasAgentGrants.issueId, issue.id));
          }
        }
      }
      // Not trivially all-false: the owner's session on his personal board with the switch on counts.
      expect([...seen].sort()).toEqual(["false", "true"]);
    });
  });
});
