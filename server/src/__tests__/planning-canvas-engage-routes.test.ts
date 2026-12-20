import { createHash, randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import express from "express";
import pino from "pino";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  activityLog,
  agentApiKeys,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  planningCanvasEngageAnswers,
  planningCanvasEngageSessions,
  planningCanvasItems,
  planningCanvasReactions,
  planningCanvases,
} from "@paperclipai/db";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { createHttpLogger } from "../middleware/logger.js";
import { planningCanvasEngageRoutes } from "../routes/planning-canvas-engage.js";
import { planningCanvasGuestRoutes } from "../routes/planning-canvas-guest.js";
import { planningCanvasSessionRoutes } from "../routes/planning-canvas-sessions.js";
import { planningCanvasRoutes } from "../routes/planning-canvases.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { PLANNING_CANVAS_ENGAGE_VOTER_SECRET_ENV } from "../services/planning-canvas-engage-secret.js";
import { flushPlanningCanvasEngageEvents } from "../services/planning-canvas-engage.js";
import { subscribeAllPlanningCanvasEvents, type PlanningCanvasEvent } from "../services/planning-canvas-events.js";
import { planningCanvasOpsService } from "../services/planning-canvas-ops.js";
import { PLANNING_CANVAS_ENGAGE_ENV } from "../services/planning-canvas-switches.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-21337 (plan PAR-14257 D/E 15a, wave 4 checks 2-6, Quinn Q-1 to Q-7):
 * the engage routes through the real router, the real `actorMiddleware`, the
 * member-restriction guard and the real http logger, on embedded Postgres.
 */

const fixture = vi.hoisted(() => ({ switchThrows: false, secretThrows: false }));
vi.mock("../services/planning-canvas-switches.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/planning-canvas-switches.js")>();
  return {
    ...actual,
    planningCanvasEngageOn: () => {
      if (fixture.switchThrows) throw new Error("fixture: switch read failed");
      return actual.planningCanvasEngageOn();
    },
  };
});
vi.mock("../services/planning-canvas-engage-secret.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/planning-canvas-engage-secret.js")>();
  return {
    ...actual,
    readPlanningCanvasEngageVoterSecret: () => {
      if (fixture.secretThrows) throw new Error("fixture: secret read failed");
      return actual.readPlanningCanvasEngageVoterSecret();
    },
  };
});

const support = await getEmbeddedPostgresTestSupport();
const JWT_SECRET = "planning-canvas-engage-routes";
// Throwaway test value, never a real secret.
const TEST_VOTER_SECRET = `test-only-${randomUUID()}-${randomUUID()}`;

describe("planning canvas engage database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("planning canvas engage (PAR-21337)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  const events: PlanningCanvasEvent[] = [];
  const logLines: string[] = [];
  let unsubscribe = () => {};

  const OWNER = `owner-${randomUUID()}`;
  const EDITOR = `editor-${randomUUID()}`;
  const SECOND = `second-${randomUUID()}`;
  const THIRD = `third-${randomUUID()}`;
  const VIEWER = `viewer-${randomUUID()}`;
  const RESTRICTED = `restricted-${randomUUID()}`;
  const OTHERCO = `otherco-${randomUUID()}`;
  let Y = "", X = "", agentY = "";

  type Headers = Record<string, string>;
  const session = (userId: string): Headers => ({ "x-test-session": userId, origin: "http://localhost" });
  const jwt = (person: string | null): Headers => ({ authorization: `Bearer ${createLocalAgentJwt(agentY, Y, "process", randomUUID(), person)}` });
  async function agentKey(person: string): Promise<Headers> {
    const token = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({ companyId: Y, agentId: agentY, responsibleUserId: person, name: "test", keyHash: createHash("sha256").update(token).digest("hex") });
    return { authorization: `Bearer ${token}` };
  }

  const base = (boardId: string, companyId = Y) => `/api/companies/${companyId}/planning-canvases/${boardId}/engage`;
  const POLL = { mode: "poll", question: "Lunch?", options: [{ id: "a", label: "Pizza" }, { id: "b", label: "Salad" }, { id: "c", label: "Soup" }] };

  async function makeBoard(values: Partial<typeof planningCanvases.$inferInsert> = {}) {
    const [row] = await db.insert(planningCanvases)
      .values({ companyId: Y, userId: OWNER, title: `Board ${randomUUID().slice(0, 6)}`, scope: "company", memberAccess: "edit", ...values })
      .returning();
    const node = (key: string, kind: string, data?: unknown) => ({ op: "add", item: { itemType: "node", key, kind, x: 0, y: 0, width: 100, height: 80, zIndex: 1, color: "yellow", title: key, content: "", ...(data ? { data } : {}) } });
    const result = await planningCanvasOpsService(db).applyOps({
      companyId: row!.companyId, boardId: row!.id, actor: { type: "user", id: row!.userId! },
      batch: { ops: [node("p1", "poll", POLL), node("p2", "poll", { mode: "wordcloud", question: "One word" }), node("s1", "sticky"), node("s2", "sticky"), node("s3", "sticky")] },
    } as never);
    expect(JSON.stringify(result)).not.toContain("rejected");
    return row!;
  }

  async function editNode(boardId: string, key: string, data: unknown) {
    const [item] = await db.select({ version: planningCanvasItems.version }).from(planningCanvasItems)
      .where(and(eq(planningCanvasItems.boardId, boardId), eq(planningCanvasItems.itemKey, key)));
    const result = await planningCanvasOpsService(db).applyOps({
      companyId: Y, boardId, actor: { type: "user", id: EDITOR }, batch: { ops: [{ op: "update", key, baseVersion: item!.version, set: { data } }] },
    } as never);
    expect(JSON.stringify(result)).not.toContain("rejected");
  }

  const create = (headers: Headers, boardId: string, body: Record<string, unknown> = {}, companyId = Y) =>
    request(app).post(`${base(boardId, companyId)}/sessions`).set(headers).send({ itemKey: "p1", anonymous: true, ...POLL, ...body });
  const answer = (headers: Headers, boardId: string, sessionId: string, value: unknown, companyId = Y) =>
    request(app).post(`${base(boardId, companyId)}/sessions/${sessionId}/answer`).set(headers).send({ answer: value });
  const results = (headers: Headers, boardId: string, sessionId: string, companyId = Y) =>
    request(app).get(`${base(boardId, companyId)}/sessions/${sessionId}/results`).set(headers);
  const close = (headers: Headers, boardId: string, sessionId: string, companyId = Y) =>
    request(app).post(`${base(boardId, companyId)}/sessions/${sessionId}/close`).set(headers).send({});
  const react = (headers: Headers, boardId: string, body: Record<string, unknown>, method: "post" | "delete" = "post", companyId = Y) =>
    request(app)[method](`${base(boardId, companyId)}/reactions`).set(headers).send(body);

  async function openSession(boardId: string, body: Record<string, unknown> = {}) {
    const res = await create(session(OWNER), boardId, body);
    expect(res.status, res.text).toBe(201);
    return res.body.session.id as string;
  }
  const answersOf = (sessionId: string) => db.select().from(planningCanvasEngageAnswers).where(eq(planningCanvasEngageAnswers.sessionId, sessionId));

  async function guestFor(boardId: string) {
    const link = await request(app).post(`/api/companies/${Y}/planning-canvases/${boardId}/invite-links`).set(session(OWNER))
      .send({ label: "Client", access: "edit", allowVoice: false, expiresInHours: 24 });
    expect(link.status, link.text).toBe(201);
    const joined = await request(app).post(`/api/canvas-guest/invites/${link.body.token}/join`).send({ name: "Guest", email: "guest@example.test" });
    expect(joined.status, joined.text).toBe(201);
    return { authorization: `Bearer ${joined.body.guestToken}` } as Headers;
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-planning-canvas-engage-");
    db = createDb(tempDb.connectionString);
    const capture = new Writable({ write(chunk, _enc, done) { logLines.push(String(chunk)); done(); } });
    app = express();
    app.use(createHttpLogger(pino({ level: "info" }, capture)));
    app.use(express.json());
    app.use("/api/canvas-guest", planningCanvasGuestRoutes(db));
    app.use(actorMiddleware(db, {
      deploymentMode: "authenticated",
      resolveSession: async (req) => {
        const userId = req.header("x-test-session");
        return userId ? ({ session: { id: `session-${userId}`, userId }, user: { id: userId, name: `Name ${userId}`, email: null } } as never) : null;
      },
    }));
    const api = express.Router();
    api.use(memberRestrictionRouteGuard(db));
    api.use(planningCanvasRoutes(db));
    api.use(planningCanvasSessionRoutes(db, {} as never));
    api.use(planningCanvasEngageRoutes(db));
    app.use("/api", api);
    app.use(errorHandler);

    const [y, x] = await db.insert(companies).values([
      { name: "Y", issuePrefix: `E${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" },
      { name: "X", issuePrefix: `X${randomUUID().slice(0, 6).toUpperCase()}` },
    ]).returning();
    Y = y!.id;
    X = x!.id;
    const now = new Date();
    const people = [OWNER, EDITOR, SECOND, THIRD, VIEWER, RESTRICTED, OTHERCO];
    await db.insert(authUsers).values(people.map((id) => ({ id, name: `Name ${id}`, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    const [a] = await db.insert(agents).values({ companyId: Y, name: "Agent", role: "engineer", adapterType: "process", status: "idle" }).returning();
    agentY = a!.id;
    await db.insert(companyMemberships).values([
      ...[OWNER, EDITOR, SECOND, THIRD].map((principalId) => ({ companyId: Y, principalType: "user" as const, principalId, status: "active" as const, membershipRole: "operator" })),
      { companyId: Y, principalType: "user", principalId: VIEWER, status: "active", membershipRole: "viewer" },
      { companyId: Y, principalType: "user", principalId: RESTRICTED, status: "active", membershipRole: "operator", restricted: true },
      { companyId: X, principalType: "user", principalId: OTHERCO, status: "active", membershipRole: "owner" },
    ]);
    unsubscribe = subscribeAllPlanningCanvasEvents((event) => { if (event.type === "engage.changed") events.push(event); });
  }, 120_000);

  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", JWT_SECRET);
    vi.stubEnv(PLANNING_CANVAS_ENGAGE_ENV, "on");
    vi.stubEnv(PLANNING_CANVAS_ENGAGE_VOTER_SECRET_ENV, TEST_VOTER_SECRET);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fixture.switchThrows = false;
    fixture.secretThrows = false;
    flushPlanningCanvasEngageEvents();
    events.length = 0;
  });
  afterAll(async () => {
    unsubscribe();
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  // One call per route; `ctx` gives a fresh open session on `boardId`.
  type RouteName = "create" | "close" | "answer" | "results" | "react";
  const ROUTES: RouteName[] = ["create", "close", "answer", "results", "react"];
  async function callRoute(name: RouteName, headers: Headers, boardId: string, sessionId: string, companyId = Y) {
    switch (name) {
      case "create": return create(headers, boardId, { itemKey: "p2", mode: "wordcloud", options: undefined, question: "Word" }, companyId);
      case "close": return close(headers, boardId, sessionId, companyId);
      case "answer": return answer(headers, boardId, sessionId, "a", companyId);
      case "results": return results(headers, boardId, sessionId, companyId);
      case "react": return react(headers, boardId, { itemKey: "s1", emoji: "👍" }, "post", companyId);
    }
  }
  const OK: Record<RouteName, number[]> = { create: [201], close: [200], answer: [201, 200], results: [200], react: [201, 200] };

  describe("G.1 matrix per route", () => {
    it.each(ROUTES)("%s: restricted member, other company, missing grant row answer the unknown-id bytes; positive control works", async (name) => {
      const board = await makeBoard();
      const personal = await makeBoard({ scope: "personal" });
      const sessionId = await openSession(board.id);
      const unknown = await callRoute(name, session(EDITOR), randomUUID(), sessionId);
      expect(unknown.status).toBe(404);
      const denials = [
        await callRoute(name, session(RESTRICTED), board.id, sessionId),
        await callRoute(name, session(OTHERCO), board.id, sessionId),
        await callRoute(name, session(OTHERCO), board.id, sessionId, X),
        // An agent run for the owner on a personal board with no grant row.
        await callRoute(name, jwt(OWNER), personal.id, sessionId),
      ];
      for (const res of denials) expect({ status: res.status, text: res.text }).toEqual({ status: 404, text: unknown.text });
      const ok = await callRoute(name, session(EDITOR), board.id, sessionId);
      expect(OK[name], ok.text).toContain(ok.status);
    });

    it.each(ROUTES)("%s: switch off and switch read throws are 403 canvas_engage_disabled", async (name) => {
      const board = await makeBoard();
      const sessionId = await openSession(board.id);
      vi.stubEnv(PLANNING_CANVAS_ENGAGE_ENV, "off");
      const off = await callRoute(name, session(EDITOR), board.id, sessionId);
      expect(off.status, off.text).toBe(403);
      expect(off.body.code).toBe("canvas_engage_disabled");
      vi.stubEnv(PLANNING_CANVAS_ENGAGE_ENV, "on");
      fixture.switchThrows = true;
      const thrown = await callRoute(name, session(EDITOR), board.id, sessionId);
      expect(thrown.status).toBe(403);
      expect(thrown.body.code).toBe("canvas_engage_disabled");
    });

    it.each(ROUTES)("%s: agent key, run JWT, run JWT for a person and a caller-chosen run id get 403; a guest token gets 401", async (name) => {
      const board = await makeBoard();
      const sessionId = await openSession(board.id);
      for (const headers of [await agentKey(OWNER), jwt(null), jwt(OWNER)]) {
        const res = await callRoute(name, headers, board.id, sessionId);
        expect(res.status, res.text).toBe(403);
        expect(res.body.code).toBe("canvas_engage_agent_caller");
      }
      const runNamed = await callRoute(name, { ...session(EDITOR), "x-paperclip-run-id": randomUUID() }, board.id, sessionId);
      expect(runNamed.status).toBe(403);
      expect(runNamed.body.code).toBe("canvas_engage_person_required");
      const guest = await callRoute(name, await guestFor(board.id), board.id, sessionId);
      expect(guest.status, guest.text).toBe(401);
    });
  });

  describe("answers", () => {
    it("one answer per person per session: the second call updates; view-only cannot answer; comment cannot create", async () => {
      const board = await makeBoard({ memberAccess: "comment" });
      const sessionId = await openSession(board.id);
      expect((await answer(session(EDITOR), board.id, sessionId, "a")).status).toBe(201);
      expect((await answer(session(EDITOR), board.id, sessionId, "b")).status).toBe(200);
      const rows = await answersOf(sessionId);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.answer).toBe("b");
      const viewer = await answer(session(VIEWER), board.id, sessionId, "a");
      expect(viewer.status).toBe(403);
      expect(viewer.body.details.code).toBe("PLANNING_CANVAS_ACCESS_TOO_LOW");
      expect((await create(session(EDITOR), board.id, { itemKey: "p2", mode: "wordcloud", options: undefined })).status).toBe(403);
      expect(await answersOf(sessionId)).toHaveLength(1);
    });

    it("a closed session refuses answers; close is logged, answers are not", async () => {
      const board = await makeBoard();
      const sessionId = await openSession(board.id);
      expect((await answer(session(EDITOR), board.id, sessionId, "a")).status).toBe(201);
      expect((await close(session(OWNER), board.id, sessionId)).body.session.status).toBe("closed");
      const late = await answer(session(SECOND), board.id, sessionId, "a");
      expect(late.status).toBe(409);
      expect(late.body.code).toBe("canvas_engage_session_closed");
      const actions = (await db.select().from(activityLog).where(eq(activityLog.entityId, board.id))).map((row) => row.action);
      expect(actions.sort()).toEqual(["planning_canvas.engage_session_closed", "planning_canvas.engage_session_created"]);
    });

    it("validates each mode against the session; errors carry the code only", async () => {
      const board = await makeBoard();
      const poll = await openSession(board.id);
      for (const bad of ["zzz", ["a"], 1]) {
        const res = await answer(session(EDITOR), board.id, poll, bad);
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: "Validation error", code: "canvas_engage_invalid_answer", details: { code: "canvas_engage_invalid_answer" } });
      }
      const vote = await openSession(board.id, { itemKey: "p2", mode: "vote", options: undefined, optionKeys: ["s1", "s2", "s3"], maxVotes: 2 });
      expect((await answer(session(EDITOR), board.id, vote, ["s1", "s1"])).status).toBe(400);
      expect((await answer(session(EDITOR), board.id, vote, ["s1", "s2", "s3"])).status).toBe(400);
      expect((await answer(session(EDITOR), board.id, vote, ["s1", "s2"])).status).toBe(201);
      await close(session(OWNER), board.id, vote);
      const scale = await openSession(board.id, { itemKey: "p2", mode: "scale", options: undefined, scaleMax: 5 });
      for (const bad of [0, 6, 2.5, "3"]) expect((await answer(session(EDITOR), board.id, scale, bad)).status).toBe(400);
      expect((await answer(session(EDITOR), board.id, scale, 5)).status).toBe(201);
      await close(session(OWNER), board.id, scale);
      const ranking = await openSession(board.id, { itemKey: "p2", mode: "ranking" });
      expect((await answer(session(EDITOR), board.id, ranking, ["a", "b"])).status).toBe(400);
      expect((await answer(session(EDITOR), board.id, ranking, ["c", "a", "b"])).status).toBe(201);
      const unknownOption = await create(session(OWNER), board.id, { itemKey: "p1", mode: "vote", options: undefined, optionKeys: ["s1", "nope"] });
      expect(unknownOption.status).toBe(422);
    });

    it("word-cloud text is stored as plain text with bidi and zero-width characters stripped", async () => {
      const board = await makeBoard();
      const sessionId = await openSession(board.id, { itemKey: "p2", mode: "wordcloud", options: undefined });
      expect((await answer(session(EDITOR), board.id, sessionId, "  <b>Go\u202Efast\u200B!</b>\n ")).status).toBe(201);
      expect((await answersOf(sessionId))[0]!.answer).toBe("<b>Gofast!</b>");
      expect((await answer(session(SECOND), board.id, sessionId, "x".repeat(41))).status).toBe(400);
      expect((await answer(session(SECOND), board.id, sessionId, "\u200B\u202E")).status).toBe(400);
    });

    it("close race: after close returns, no answer row changes (Q-2)", async () => {
      const board = await makeBoard();
      const voters = Array.from({ length: 12 }, (_, i) => `racer-${i}-${randomUUID()}`);
      await db.insert(authUsers).values(voters.map((id) => ({ id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() })));
      await db.insert(companyMemberships).values(voters.map((principalId) => ({ companyId: Y, principalType: "user" as const, principalId, status: "active" as const, membershipRole: "operator" })));
      const sessionId = await openSession(board.id);
      const inflight = voters.map((v, i) => answer(session(v), board.id, sessionId, ["a", "b", "c"][i % 3]).then((r) => r));
      const closed = await close(session(OWNER), board.id, sessionId);
      expect(closed.status).toBe(200);
      const atClose = JSON.stringify((await answersOf(sessionId)).map((r) => [r.voterKey, r.answer, r.updatedAt]).sort());
      const settled = await Promise.all(inflight);
      for (const res of settled) expect([201, 409]).toContain(res.status);
      expect(JSON.stringify((await answersOf(sessionId)).map((r) => [r.voterKey, r.answer, r.updatedAt]).sort())).toBe(atClose);
    });

    it("close race, deterministic: an answer or a changed answer sent while a close is uncommitted waits and gets 409 (Q-2)", async () => {
      const board = await makeBoard();
      const sessionId = await openSession(board.id);
      expect((await answer(session(EDITOR), board.id, sessionId, "a")).status).toBe(201);
      const before = JSON.stringify(await answersOf(sessionId));
      // A second connection holds the close uncommitted, so the answers read the row while it is still `open`
      // unless they lock it (`FOR SHARE` waits for the close to commit).
      const closer = await db.$client.reserve();
      try {
        await closer`BEGIN`;
        await closer`UPDATE planning_canvas_engage_sessions SET status = 'closed', closed_at = now() WHERE id = ${sessionId}`;
        const fresh = answer(session(SECOND), board.id, sessionId, "b").then((r) => r);
        const changed = answer(session(EDITOR), board.id, sessionId, "c").then((r) => r);
        await new Promise((resolve) => setTimeout(resolve, 300));
        await closer`COMMIT`;
        for (const res of await Promise.all([fresh, changed])) {
          expect(res.status, res.text).toBe(409);
          expect(res.body.code).toBe("canvas_engage_session_closed");
        }
      } finally {
        closer.release();
      }
      expect(JSON.stringify(await answersOf(sessionId))).toBe(before);
    });
  });

  describe("snapshot and session lookup (Q-1, Q-7b)", () => {
    it("rewriting the poll node does not change what answers validate against; an edit guest cannot touch the poll node", async () => {
      const board = await makeBoard();
      const sessionId = await openSession(board.id);
      const forged = { mode: "poll", question: "Forged", options: [{ id: "x", label: "Forged" }], sessionId };
      const guest = await guestFor(board.id);
      const guestOps = await request(app).post("/api/canvas-guest/ops").set(guest).send({ ops: [{ op: "update", key: "p1", set: { data: forged } }] });
      expect(guestOps.status, guestOps.text).toBe(403);
      expect(guestOps.body.details).toMatchObject({ code: "PLANNING_CANVAS_PARTNER_OP_REFUSED", reason: "hidden_item" });
      // A member with edit access can rewrite the node; the session snapshot still decides.
      await editNode(board.id, "p1", forged);
      expect((await answer(session(EDITOR), board.id, sessionId, "a")).status).toBe(201);
      expect((await answer(session(SECOND), board.id, sessionId, "x")).status).toBe(400);
      expect((await close(session(OWNER), board.id, sessionId)).body.session).toMatchObject({ question: "Lunch?", options: POLL.options });
    });

    it("another board's session id is not found under this board; a same-board sessionId swap on the node only changes which session it shows", async () => {
      const board = await makeBoard();
      const other = await makeBoard();
      const foreign = await openSession(other.id);
      const unknown = await results(session(EDITOR), board.id, randomUUID());
      expect(unknown.status).toBe(404);
      for (const res of [await results(session(EDITOR), board.id, foreign), await answer(session(EDITOR), board.id, foreign, "a"), await close(session(OWNER), board.id, foreign), await results(session(EDITOR), board.id, "not-a-uuid")]) {
        expect({ status: res.status, text: res.text }).toEqual({ status: 404, text: unknown.text });
      }
      const first = await openSession(board.id);
      const second = await openSession(board.id, { itemKey: "p2", mode: "wordcloud", options: undefined });
      await answer(session(EDITOR), board.id, first, "a");
      await editNode(board.id, "p1", { ...POLL, sessionId: second });
      const [firstRow] = await db.select().from(planningCanvasEngageSessions).where(eq(planningCanvasEngageSessions.id, first));
      expect(firstRow).toMatchObject({ itemKey: "p1", status: "open", mode: "poll" });
      expect(await answersOf(first)).toHaveLength(1);
      expect(await answersOf(second)).toHaveLength(0);
    });

    it("caps: one open session per item and 20 open sessions per board (409)", async () => {
      const board = await makeBoard();
      await openSession(board.id);
      const again = await create(session(OWNER), board.id);
      expect(again.status).toBe(409);
      expect(again.body.code).toBe("canvas_engage_item_has_open_session");
      await db.insert(planningCanvasEngageSessions).values(Array.from({ length: 19 }, (_, i) => ({
        companyId: Y, boardId: board.id, itemKey: `seed-${i}`, mode: "poll" as const, anonymous: true, question: "q", options: [], createdByUserId: OWNER,
      })));
      const full = await create(session(OWNER), board.id, { itemKey: "p2", mode: "wordcloud", options: undefined });
      expect(full.status).toBe(409);
      expect(full.body.code).toBe("canvas_engage_session_limit");
    });
  });

  describe("secret (Q-4a)", () => {
    it.each([
      ["missing", () => vi.stubEnv(PLANNING_CANVAS_ENGAGE_VOTER_SECRET_ENV, undefined as unknown as string)],
      ["short", () => vi.stubEnv(PLANNING_CANVAS_ENGAGE_VOTER_SECRET_ENV, "too-short")],
      ["dev default", () => vi.stubEnv(PLANNING_CANVAS_ENGAGE_VOTER_SECRET_ENV, "replace-me-with-a-long-random-secret-value")],
      ["one repeated character", () => vi.stubEnv(PLANNING_CANVAS_ENGAGE_VOTER_SECRET_ENV, "a".repeat(64))],
      ["read throws", () => { fixture.secretThrows = true; }],
    ])("%s: create and answer refuse with a clear 503 and write nothing", async (_label, breakSecret) => {
      const board = await makeBoard();
      const sessionId = await openSession(board.id);
      breakSecret();
      const created = await create(session(OWNER), board.id, { itemKey: "p2", mode: "wordcloud", options: undefined });
      const answered = await answer(session(EDITOR), board.id, sessionId, "a");
      for (const res of [created, answered]) {
        expect(res.status).toBe(503);
        expect(res.body).toMatchObject({ error: "Engage voter secret not configured", details: { code: "canvas_engage_voter_secret_not_configured" } });
      }
      expect(await answersOf(sessionId)).toHaveLength(0);
      expect(await db.select().from(planningCanvasEngageSessions).where(eq(planningCanvasEngageSessions.boardId, board.id))).toHaveLength(1);
    });
  });

  describe("anonymity (Q-4b to Q-4e)", () => {
    it("small groups: 2 answers return only the count, 3 return results, close returns results; private, no-store", async () => {
      const board = await makeBoard();
      const sessionId = await openSession(board.id);
      await answer(session(EDITOR), board.id, sessionId, "a");
      await answer(session(SECOND), board.id, sessionId, "b");
      const two = await results(session(EDITOR), board.id, sessionId);
      expect(two.headers["cache-control"]).toBe("private, no-store");
      expect(Object.keys(two.body).sort()).toEqual(["answerCount", "session"]);
      expect(two.body.answerCount).toBe(2);
      await answer(session(THIRD), board.id, sessionId, "a");
      const three = await results(session(EDITOR), board.id, sessionId);
      expect(three.body.results).toEqual({ mode: "poll", counts: [{ id: "a", count: 2 }, { id: "b", count: 1 }, { id: "c", count: 0 }] });
      expect(three.body.mine).toBe("a");
      expect(three.body.answers).toBeUndefined();
      const small = await openSession(board.id, { itemKey: "p2", mode: "scale", options: undefined, scaleMax: 5 });
      await answer(session(EDITOR), board.id, small, 4);
      await close(session(OWNER), board.id, small);
      const closed = await results(session(VIEWER), board.id, small);
      expect(closed.body.results).toEqual({ mode: "scale", counts: [1, 2, 3, 4, 5].map((value) => ({ value, count: value === 4 ? 1 : 0 })), average: 4 });
      expect(closed.body.mine).toBeNull();
    });

    it("two answers within 3 s emit one engage.changed carrying only the session id", async () => {
      const board = await makeBoard();
      const sessionId = await openSession(board.id);
      flushPlanningCanvasEngageEvents();
      events.length = 0;
      await answer(session(EDITOR), board.id, sessionId, "a");
      await answer(session(SECOND), board.id, sessionId, "b");
      expect(events).toHaveLength(0);
      flushPlanningCanvasEngageEvents();
      expect(events).toEqual([{ type: "engage.changed", companyId: Y, boardId: board.id, sessionId }]);
    });

    it("the user id never appears next to an anonymous answer: rows, activity, events, results, logs", async () => {
      const board = await makeBoard();
      const sessionId = await openSession(board.id, { itemKey: "p2", mode: "wordcloud", options: undefined });
      const MARK = `zebra${randomUUID().slice(0, 8)}`;
      logLines.length = 0;
      flushPlanningCanvasEngageEvents();
      events.length = 0;
      for (const who of [EDITOR, SECOND, THIRD]) expect((await answer(session(who), board.id, sessionId, `${MARK}${who.slice(0, 3)}`)).status).toBe(201);
      // Validation and closed-session errors also go through the logger.
      expect((await answer(session(EDITOR), board.id, sessionId, `${MARK}${"y".repeat(50)}`)).status).toBe(400);
      flushPlanningCanvasEngageEvents();
      const bodies = [await results(session(EDITOR), board.id, sessionId), await results(session(VIEWER), board.id, sessionId)];
      await close(session(OWNER), board.id, sessionId);
      expect((await answer(session(EDITOR), board.id, sessionId, `${MARK}late`)).status).toBe(409);
      bodies.push(await results(session(EDITOR), board.id, sessionId));
      flushPlanningCanvasEngageEvents();

      const rows = await answersOf(sessionId);
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(row.userId).toBeNull();
        expect(row.voterKey).toMatch(/^[0-9a-f]{64}$/);
      }
      const activity = JSON.stringify(await db.select().from(activityLog).where(eq(activityLog.entityId, board.id)));
      expect(activity).not.toContain(MARK);
      const haystacks = [JSON.stringify(rows), JSON.stringify(events), ...bodies.map((b) => b.text)];
      for (const hay of haystacks) {
        for (const who of [EDITOR, SECOND, THIRD]) expect(hay).not.toContain(who);
        for (const row of rows) if (hay !== JSON.stringify(rows)) expect(hay).not.toContain(row.voterKey);
      }
      for (const event of events) expect(Object.keys(event).sort()).toEqual(["boardId", "companyId", "sessionId", "type"]);
      const engageLines = logLines.filter((line) => line.includes("/engage/"));
      expect(engageLines.length).toBeGreaterThan(0);
      for (const line of engageLines) expect(line).not.toContain(MARK);
    });

    it("named sessions: names visible at view level; a restricted member gets the board not-found", async () => {
      const board = await makeBoard();
      const sessionId = await openSession(board.id, { anonymous: false });
      await answer(session(EDITOR), board.id, sessionId, "a");
      const viewed = await results(session(VIEWER), board.id, sessionId);
      expect(viewed.status).toBe(200);
      expect(viewed.body.answers).toEqual([{ userId: EDITOR, name: `Name ${EDITOR}`, answer: "a" }]);
      expect((await answersOf(sessionId))[0]!.userId).toBe(EDITOR);
      const restricted = await results(session(RESTRICTED), board.id, sessionId);
      const unknownBoard = await results(session(RESTRICTED), randomUUID(), sessionId);
      expect({ status: restricted.status, text: restricted.text }).toEqual({ status: 404, text: unknownBoard.text });
    });
  });

  describe("reactions (Q-6)", () => {
    it("fixed emoji, live item, names to readers, remove, and the per-person cap", async () => {
      const board = await makeBoard();
      expect((await react(session(EDITOR), board.id, { itemKey: "s1", emoji: "💩" })).status).toBe(400);
      const missing = await react(session(EDITOR), board.id, { itemKey: "gone", emoji: "👍" });
      expect(missing.status).toBe(404);
      expect(missing.body.code).toBe("canvas_engage_item_not_found");
      expect((await react(session(EDITOR), board.id, { itemKey: "s1", emoji: "👍" })).status).toBe(201);
      expect((await react(session(EDITOR), board.id, { itemKey: "s1", emoji: "👍" })).status).toBe(200);
      expect((await react(session(VIEWER), board.id, { itemKey: "s1", emoji: "👍" })).status).toBe(403);
      const list = await request(app).get(`${base(board.id)}/reactions`).set(session(VIEWER));
      expect(list.body.reactions).toEqual([{ itemKey: "s1", emoji: "👍", users: [{ userId: EDITOR, name: `Name ${EDITOR}` }] }]);
      expect((await react(session(EDITOR), board.id, { itemKey: "s1", emoji: "👍" }, "delete")).status).toBe(200);
      expect(await db.select().from(planningCanvasReactions).where(eq(planningCanvasReactions.boardId, board.id))).toHaveLength(0);
      await db.insert(planningCanvasReactions).values(Array.from({ length: 200 }, (_, i) => ({ boardId: board.id, itemKey: `seed-${i}`, userId: SECOND, emoji: "👍" })));
      const capped = await react(session(SECOND), board.id, { itemKey: "s2", emoji: "🔥" });
      expect(capped.status).toBe(409);
      expect(capped.body.code).toBe("canvas_engage_reaction_limit");
      expect((await react(session(EDITOR), board.id, { itemKey: "s2", emoji: "🔥" })).status).toBe(201);
    });
  });
});
