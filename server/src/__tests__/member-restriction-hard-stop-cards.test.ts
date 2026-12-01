import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentApiKeys, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, instanceUserRoles, issueComments,
  issueThreadInteractions, issues,
} from "@paperclipai/db";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { approvalRoutes } from "../routes/approvals.js";
import { decisionRoutes } from "../routes/decisions.js";
import { issueRoutes } from "../routes/issues.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { assertRestrictedActorMayCloseCard, hardStopCardAddressee } from "../services/member-restriction/hard-stop-cards.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// The failing-read fixture (AC-X1): every restriction read fails while on.
const resolverFails = vi.hoisted(() => ({ on: false }));
vi.mock("../services/member-restriction/resolver.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/member-restriction/resolver.js")>();
  return {
    ...actual,
    memberRestrictionFor: (...args: Parameters<typeof actual.memberRestrictionFor>) =>
      resolverFails.on
        ? Promise.reject(new actual.MemberRestrictionReadError("fixture: restriction unreadable"))
        : actual.memberRestrictionFor(...args),
    memberRestrictionResolver: (db: Parameters<typeof actual.memberRestrictionResolver>[0]) => {
      const real = actual.memberRestrictionResolver(db);
      return (personId: string, companyId: string) => resolverFails.on
        ? Promise.reject(new actual.MemberRestrictionReadError("fixture: restriction unreadable"))
        : real(personId, companyId);
    },
  };
});

/**
 * PAR-15262 (PAR-15255 T3, spec 3.3, G5): hard stops reach the owner. Through
 * the real auth middleware (session, run JWT, agent key) and the route-table
 * guard. O = owner, U = unflagged operator, R = flagged operator; agent A is on
 * R's list and holds R's task with a run working for R.
 */

const support = await getEmbeddedPostgresTestSupport();
type Mode = "off" | "report" | "enforce";
type Res = request.Response;

describe("hard-stop cards database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("hard-stop cards (PAR-15255 3.3)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  let localApp: express.Express;
  const ADMIN = `instance-admin-${randomUUID()}`;
  const O = `owner-${randomUUID()}`;
  const O2 = `owner2-${randomUUID()}`;
  const U = `operator-${randomUUID()}`;
  const R = `restricted-${randomUUID()}`;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-restriction-hard-stop-cards-");
    db = createDb(tempDb.connectionString);
    const build = (deploymentMode: "authenticated" | "local_trusted") => {
      const server = express();
      server.use(express.json());
      server.use(actorMiddleware(db, {
        deploymentMode,
        resolveSession: async (req) => {
          const userId = req.header("x-test-user");
          return userId ? { session: { id: `s-${userId}`, userId }, user: { id: userId, name: userId, email: null } } as never : null;
        },
      }));
      const api = express.Router();
      api.use(memberRestrictionRouteGuard(db));
      api.use(issueRoutes(db, {} as never));
      api.use(approvalRoutes(db));
      api.use(decisionRoutes(db, {} as never));
      server.use("/api", api);
      server.use(errorHandler);
      return server;
    };
    app = build("authenticated");
    localApp = build("local_trusted");
    const now = new Date();
    await db.insert(authUsers).values([O, O2, U, R, ADMIN].map((id) => ({
      id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now,
    })));
    await db.insert(instanceUserRoles).values({ userId: ADMIN, role: "instance_admin" });
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resolverFails.on = false;
  });

  const jwtEnv = () => vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "member-restriction-hard-stop-cards");

  /** One company per test: R's task held by A's run for R, and R's chat with A. */
  async function world(mode: Mode, options: { owners?: boolean; defaultResponsible?: string; restricted?: string } = {}) {
    const rPerson = options.restricted ?? R;
    const [company] = await db.insert(companies).values({
      name: "Y", issuePrefix: `Y${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: mode,
      defaultResponsibleUserId: options.defaultResponsible ?? null,
    }).returning();
    const companyId = company!.id;
    const [A, B] = await db.insert(agents).values(["A", "B"].map((name) => ({
      companyId, name: `${name} ${randomUUID().slice(0, 6)}`, role: "engineer", adapterType: "process", status: "idle",
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } },
    }))).returning();
    const owners = options.owners ?? true;
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: O, status: "active", membershipRole: owners ? "owner" : "operator",
        createdAt: new Date(Date.now() - 60_000) },
      { companyId, principalType: "user", principalId: O2, status: "active", membershipRole: owners ? "owner" : "operator" },
      { companyId, principalType: "user", principalId: U, status: "active", membershipRole: "operator" },
      { companyId, principalType: "user", principalId: rPerson, status: "active", membershipRole: "operator", restricted: true,
        restrictedAgentIds: [A!.id, B!.id] },
    ]);
    const [task, chat] = await db.insert(issues).values([
      { companyId, title: "R's task", status: "in_progress", assigneeAgentId: A!.id, createdByUserId: R, responsibleUserId: R },
      { companyId, title: "R's chat", status: "todo", assigneeAgentId: A!.id, conversationAgentId: A!.id,
        conversationUserId: R, conversationState: "active", createdByUserId: R, responsibleUserId: R },
    ]).returning();
    const runOn = async (issueId: string, worksFor: string) => {
      const [run] = await db.insert(heartbeatRuns).values({
        companyId, agentId: A!.id, status: "running", responsibleUserId: worksFor, contextSnapshot: { issueId, taskId: issueId },
      }).returning();
      await db.update(issues).set({ executionRunId: run!.id }).where(eq(issues.id, issueId));
      return run!.id;
    };
    const taskRun = await runOn(task!.id, R);
    const chatRun = await runOn(chat!.id, R);
    const keyFor = async (person: string) => {
      const token = `pcp_${randomUUID()}`;
      await db.insert(agentApiKeys).values({ companyId, agentId: A!.id, responsibleUserId: person, name: "key",
        keyHash: createHash("sha256").update(token).digest("hex") });
      return `Bearer ${token}`;
    };
    jwtEnv();
    const jwtFor = (runId: string, person: string) => `Bearer ${createLocalAgentJwt(A!.id, companyId, "process", runId, person)}`;
    return {
      companyId, agentA: A!.id, agentB: B!.id, taskId: task!.id, chatId: chat!.id, taskRun, chatRun,
      taskRunJwt: jwtFor(taskRun, R), chatRunJwt: jwtFor(chatRun, R), rKey: await keyFor(R),
    };
  }
  type World = Awaited<ReturnType<typeof world>>;

  const CONFIRM = { kind: "request_confirmation", continuationPolicy: "none", payload: { version: 1, prompt: "Ship to the client's live site?" } };
  const VERDICTS = { kind: "request_item_verdicts", continuationPolicy: "none",
    payload: { version: 1, prompt: "Review", items: [{ id: "one", label: "One" }] } };
  const ASK = { kind: "ask_user_questions", continuationPolicy: "none", payload: { version: 1, questions: [
    { id: "scope", prompt: "Scope?", required: true, selectionMode: "single", options: [{ id: "all", label: "All" }] },
  ] } };
  const ANSWERS = { answers: [{ questionId: "scope", optionIds: ["all"] }] };

  type Headers = Record<string, string>;
  const asUser = (userId: string): Headers => ({ "x-test-user": userId });
  const asRun = (w: World, chat = false): Headers => ({ authorization: chat ? w.chatRunJwt : w.taskRunJwt });
  const asKey = (w: World): Headers => ({ authorization: w.rKey, "x-paperclip-run-id": w.taskRun });
  const post = (path: string, headers: Record<string, string>, body: unknown = {}) => request(app).post(path).set(headers).send(body as object);
  const create = (w: World, headers: Record<string, string>, body: unknown, issueId = w.taskId) =>
    post(`/api/issues/${issueId}/interactions`, headers, body);
  const statusOf = async (id: string) => (await db.select({ status: issueThreadInteractions.status, dismissedAt: issueThreadInteractions.dismissedAt })
    .from(issueThreadInteractions).where(eq(issueThreadInteractions.id, id)))[0]!;
  const ok = (res: Res) => expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  const refusedAsMismatch = (res: Res) => {
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.code ?? res.body.details?.code, JSON.stringify(res.body)).toBe("interaction_addressee_mismatch");
  };

  describe("create: the server picks the addressee", () => {
    it("a run for R: request_confirmation and item verdicts on his task go to the owner (enforce)", async () => {
      const w = await world("enforce");
      for (const body of [CONFIRM, VERDICTS]) {
        const res = await create(w, asRun(w), body);
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect(res.body.addresseeUserId).toBe(O);
      }
    });

    // Spec 3.3 says "in R's chat: owner", but a chat is its person's alone:
    // no owner can open it (authorization.ts chatReadCondition), so naming
    // him fails the mutate check. The decision card is refused instead.
    it("in R's chat: a decision card is 422 (the owner cannot open his chat); ask_user_questions goes to R", async () => {
      const w = await world("enforce");
      const confirm = await create(w, asRun(w, true), CONFIRM, w.chatId);
      expect(confirm.status, JSON.stringify(confirm.body)).toBe(422);
      expect(confirm.body.details?.code ?? confirm.body.code).toBe("interaction_hard_stop_in_chat");
      const named = await create(w, asRun(w, true), { ...CONFIRM, addresseeUserId: O }, w.chatId);
      expect(named.status, JSON.stringify(named.body)).toBe(422);
      const ask = await create(w, asRun(w, true), ASK, w.chatId);
      expect(ask.status, JSON.stringify(ask.body)).toBe(201);
      expect(ask.body.addresseeUserId).toBe(R);
    });

    it("the company's default person wins when he is an active owner; else the earliest owner", async () => {
      const preferred = await world("enforce", { defaultResponsible: O2 });
      expect((await create(preferred, asRun(preferred), CONFIRM)).body.addresseeUserId).toBe(O2);
      const notOwner = await world("enforce", { defaultResponsible: R });
      expect((await create(notOwner, asRun(notOwner), CONFIRM)).body.addresseeUserId).toBe(O);
    });

    it("explicit addressee from a run for R: R or an owner is kept; U or an agent is 422", async () => {
      const w = await world("enforce");
      for (const person of [R, O2]) {
        const res = await create(w, asRun(w), { ...CONFIRM, addresseeUserId: person });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect(res.body.addresseeUserId).toBe(person);
      }
      for (const named of [{ addresseeUserId: U }, { addresseeAgentId: w.agentB }]) {
        const res = await create(w, asRun(w), { ...CONFIRM, ...named });
        expect(res.status, JSON.stringify(res.body)).toBe(422);
        expect(res.body.details?.code ?? res.body.code).toBe("interaction_hard_stop_addressee");
      }
    });

    it("no active owner: 422, nothing written", async () => {
      const w = await world("enforce", { owners: false });
      const res = await create(w, asRun(w), CONFIRM);
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.details?.code ?? res.body.code).toBe("interaction_hard_stop_no_owner");
      expect(await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, w.taskId))).toHaveLength(0);
    });

    it("a run for R with an agent key naming his run: the owner", async () => {
      const w = await world("enforce");
      const res = await create(w, asKey(w), CONFIRM);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.addresseeUserId).toBe(O);
    });

    it.each(["off", "report"] as const)("%s: today's answer (no addressee; U may be named)", async (mode) => {
      const w = await world(mode);
      const bare = await create(w, asRun(w), CONFIRM);
      expect(bare.status, JSON.stringify(bare.body)).toBe(201);
      expect(bare.body.addresseeUserId).toBeNull();
      const named = await create(w, asRun(w), { ...CONFIRM, addresseeUserId: U });
      expect(named.status, JSON.stringify(named.body)).toBe(201);
      expect(named.body.addresseeUserId).toBe(U);
    });

    it("kill switch: today's answer under enforce", async () => {
      const w = await world("enforce");
      vi.stubEnv("PAPERCLIP_MEMBER_RESTRICTION", "off");
      const res = await create(w, asRun(w), CONFIRM);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.addresseeUserId).toBeNull();
    });

    it("a run for U (unflagged) on U's task: unchanged", async () => {
      const w = await world("enforce");
      const [uTask] = await db.insert(issues).values({ companyId: w.companyId, title: "U's task", status: "in_progress",
        assigneeAgentId: w.agentA, createdByUserId: U, responsibleUserId: U }).returning();
      const [uRun] = await db.insert(heartbeatRuns).values({ companyId: w.companyId, agentId: w.agentA, status: "running",
        responsibleUserId: U, contextSnapshot: { issueId: uTask!.id, taskId: uTask!.id } }).returning();
      await db.update(issues).set({ executionRunId: uRun!.id }).where(eq(issues.id, uTask!.id));
      const res = await create(w, { authorization: `Bearer ${createLocalAgentJwt(w.agentA, w.companyId, "process", uRun!.id, U)}` },
        CONFIRM, uTask!.id);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.addresseeUserId).toBeNull();
    });

    it("a person creating directly (O, R's own session) and a run for O: unchanged", async () => {
      const w = await world("enforce");
      for (const userId of [O, R]) {
        const res = await create(w, asUser(userId), CONFIRM);
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect(res.body.addresseeUserId).toBeNull();
      }
      // A's run on O's task works for O.
      const [oTask] = await db.insert(issues).values({ companyId: w.companyId, title: "O's task", status: "in_progress",
        assigneeAgentId: w.agentA, createdByUserId: O, responsibleUserId: O }).returning();
      const [oRun] = await db.insert(heartbeatRuns).values({ companyId: w.companyId, agentId: w.agentA, status: "running",
        responsibleUserId: O, contextSnapshot: { issueId: oTask!.id, taskId: oTask!.id } }).returning();
      await db.update(issues).set({ executionRunId: oRun!.id }).where(eq(issues.id, oTask!.id));
      const res = await create(w, { authorization: `Bearer ${createLocalAgentJwt(w.agentA, w.companyId, "process", oRun!.id, O)}` },
        { ...CONFIRM, addresseeUserId: U }, oTask!.id);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.addresseeUserId).toBe(U);
    });

    it("AC-X1 (service): a run for R whose restriction cannot be read creates nothing (503)", async () => {
      const w = await world("enforce");
      resolverFails.on = true;
      await expect(issueThreadInteractionService(db).create({ id: w.taskId, companyId: w.companyId },
        { ...CONFIRM, sourceRunId: w.taskRun } as never, { agentId: w.agentA }))
        .rejects.toMatchObject({ status: 503 });
      resolverFails.on = false;
      expect(await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, w.taskId))).toHaveLength(0);
    });

    /**
     * The database the service gets, with one read inside `hardStopCardAddressee`
     * failing as a dropped connection does (a plain Error, not a typed one). The
     * read is picked by the keys it selects, which only that helper uses.
     */
    const failingRead = (keys: string) => new Proxy(db, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (prop !== "select") return value;
        return (fields?: Record<string, unknown>) => {
          if (fields && Object.keys(fields).sort().join(",") === keys) {
            const chain: unknown = new Proxy(() => undefined, {
              get: (_t, step) => step === "then"
                ? (_ok: unknown, fail: (error: unknown) => void) => fail(new Error("connection reset"))
                : () => chain,
            });
            return chain;
          }
          return (target.select as (f?: Record<string, unknown>) => unknown).call(target, fields);
        };
      },
    }) as typeof db;
    const unavailable = { status: 503, details: { code: "MEMBER_RESTRICTION_UNAVAILABLE" } };

    it.each([
      { read: "the run's person", keys: "personId", chat: false },
      { read: "the company's default person", keys: "defaultUserId", chat: false },
      { read: "the owners", keys: "userId", chat: false },
      { read: "the chat check", keys: "chatAgentId", chat: true },
    ])("AC-X1: a plain database error on $read is 503, nothing written (never an unaddressed card)", async ({ keys, chat }) => {
      const w = await world("enforce");
      const issueId = chat ? w.chatId : w.taskId;
      await expect(issueThreadInteractionService(failingRead(keys)).create({ id: issueId, companyId: w.companyId },
        { ...CONFIRM, sourceRunId: chat ? w.chatRun : w.taskRun } as never, { agentId: w.agentA }))
        .rejects.toMatchObject(unavailable);
      expect(await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, issueId))).toHaveLength(0);
    });

    it("AC-X1: an unknown company mode is 503, nothing written (never read as `off`)", async () => {
      const w = await world("enforce");
      // The check constraint keeps such a value out; drop it to stand for schema drift.
      await db.execute(sql`ALTER TABLE companies DROP CONSTRAINT companies_member_restriction_mode_check`);
      try {
        await db.execute(sql`UPDATE companies SET member_restriction_mode = 'audit' WHERE id = ${w.companyId}`);
        await expect(issueThreadInteractionService(db).create({ id: w.taskId, companyId: w.companyId },
          { ...CONFIRM, sourceRunId: w.taskRun } as never, { agentId: w.agentA }))
          .rejects.toMatchObject(unavailable);
      } finally {
        await db.execute(sql`UPDATE companies SET member_restriction_mode = 'enforce' WHERE id = ${w.companyId}`);
        await db.execute(sql`ALTER TABLE companies ADD CONSTRAINT companies_member_restriction_mode_check
          CHECK (member_restriction_mode IN ('off', 'report', 'enforce'))`);
      }
      expect(await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, w.taskId))).toHaveLength(0);
      await expect(hardStopCardAddressee(db, { companyId: w.companyId, issueId: w.taskId, kind: "request_confirmation",
        sourceRunId: w.taskRun, actorUserId: null, addresseeUserId: null, addresseeAgentId: null, knownMode: "audit" }))
        .rejects.toMatchObject(unavailable);
    });

    it("AC-X1: the restriction cannot be read: 503, nothing written", async () => {
      const w = await world("enforce");
      resolverFails.on = true;
      const res = await create(w, asRun(w), CONFIRM);
      expect(res.status, JSON.stringify(res.body)).toBe(503);
      resolverFails.on = false;
      expect(await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, w.taskId))).toHaveLength(0);
    });
  });

  describe("resolve and close: an owner-addressed card on R's task", () => {
    /** Fresh cards addressed to O on R's task: by A's run for R, and one by agent B (for withdraw). */
    async function cards(w: World) {
      const svc = issueThreadInteractionService(db);
      const at = { id: w.taskId, companyId: w.companyId };
      const byRun = { agentId: w.agentA };
      const confirm = await svc.create(at, { ...CONFIRM, addresseeUserId: O, sourceRunId: w.taskRun } as never, byRun);
      const verdicts = await svc.create(at, { ...VERDICTS, addresseeUserId: O, sourceRunId: w.taskRun } as never, byRun);
      const ask = await svc.create(at, { ...ASK, addresseeUserId: O } as never, byRun);
      const byB = await svc.create(at, { ...CONFIRM, addresseeUserId: O } as never, { agentId: w.agentB });
      for (const card of [confirm, verdicts, ask, byB]) expect(card.addresseeUserId).toBe(O);
      const [reply] = await db.insert(issueComments).values({ companyId: w.companyId, issueId: w.taskId, authorType: "user",
        authorUserId: R, body: "Yes, ship it", createdAt: new Date(new Date(confirm.createdAt).getTime() + 1000) }).returning();
      return { confirm: confirm.id, verdicts: verdicts.id, ask: ask.id, byB: byB.id, replyId: reply!.id };
    }
    type Cards = Awaited<ReturnType<typeof cards>>;
    const path = (w: World, id: string, verb: string) => `/api/issues/${w.taskId}/interactions/${id}/${verb}`;
    const VERBS: Array<{ verb: string; card: (c: Cards) => string; body: (c: Cards) => unknown }> = [
      { verb: "accept", card: (c) => c.confirm, body: () => ({}) },
      { verb: "reject", card: (c) => c.confirm, body: () => ({ reason: "No" }) },
      { verb: "respond", card: (c) => c.ask, body: () => ANSWERS },
      { verb: "verdicts", card: (c) => c.verdicts, body: () => ({ verdicts: [{ id: "one", verdict: "approve" }] }) },
      { verb: "withdraw", card: (c) => c.byB, body: () => ({}) },
      { verb: "dismiss", card: (c) => c.ask, body: () => ({}) },
      { verb: "skip", card: (c) => c.ask, body: () => ({}) },
      { verb: "cancel", card: (c) => c.ask, body: () => ({}) },
    ];

    it.each(VERBS)("$verb: R's session, R's run (JWT) and R's agent key are refused; nothing changes", async ({ verb, card, body }) => {
      const w = await world("enforce");
      const c = await cards(w);
      for (const headers of [asUser(R), asRun(w), asKey(w)]) {
        const res = await post(path(w, card(c), verb), headers, body(c));
        expect(res.status, `${verb} ${JSON.stringify(headers)} ${JSON.stringify(res.body)}`).toBe(403);
        if (headers["x-test-user"] || ["accept", "reject", "respond", "verdicts", "withdraw"].includes(verb)) refusedAsMismatch(res);
        expect(await statusOf(card(c))).toEqual({ status: "pending", dismissedAt: null });
      }
    });

    it("resolve-from-comment: R's run relaying R's reply is refused", async () => {
      const w = await world("enforce");
      const c = await cards(w);
      for (const headers of [asRun(w), asKey(w)]) {
        const res = await post(path(w, c.confirm, "resolve-from-comment"), headers, { commentId: c.replyId, decision: "accept" });
        expect(res.status, JSON.stringify(res.body)).toBe(403);
      }
      expect((await statusOf(c.confirm)).status).toBe("pending");
    });

    it("withdraw: the creating agent (A's run for R) still withdraws its own card", async () => {
      const w = await world("enforce");
      const c = await cards(w);
      ok(await post(path(w, c.confirm, "withdraw"), asRun(w), {}));
      expect((await statusOf(c.confirm)).status).not.toBe("pending");
    });

    it.each(VERBS)("$verb: O succeeds", async ({ verb, card, body }) => {
      const w = await world("enforce");
      const c = await cards(w);
      ok(await post(path(w, card(c), verb), asUser(O), body(c)));
    });

    // Today: withdraw, skip and cancel are open to any board user; answering
    // and dismiss already need the addressee (resolver audience check).
    const TODAY_OPEN = ["withdraw", "skip", "cancel"];
    const closeAs = async (w: World, userId: string) => {
      for (const verb of TODAY_OPEN) {
        const c = await cards(w);
        ok(await post(path(w, verb === "withdraw" ? c.byB : c.ask, verb), asUser(userId), {}));
      }
      for (const verb of ["accept", "dismiss"]) {
        const c = await cards(w);
        refusedAsMismatch(await post(path(w, verb === "accept" ? c.confirm : c.ask, verb), asUser(userId), {}));
      }
    };

    it.each(["off", "report"] as const)("%s: R's session gets today's answers", async (mode) => {
      await closeAs(await world(mode), R);
    });

    it("kill switch: R's session gets today's answers under enforce", async () => {
      const w = await world("enforce");
      vi.stubEnv("PAPERCLIP_MEMBER_RESTRICTION", "off");
      await closeAs(w, R);
    });

    it("U (unflagged operator) gets today's answers under enforce", async () => {
      await closeAs(await world("enforce"), U);
    });

    // Section 6 grid: every caller who is not R gets the kill switch's answer.
    it.each([
      { who: "owner O", local: false, headers: () => asUser(O) },
      { who: "unflagged operator U", local: false, headers: () => asUser(U) },
      { who: "instance admin (no member)", local: false, headers: () => asUser(ADMIN) },
      { who: "local board", local: true, headers: (): Headers => ({}) },
    ])("$who: every verb answers as with the kill switch", async ({ local, headers }) => {
      for (const { verb, card, body } of VERBS) {
        const send = async () => {
          const w = await world("enforce");
          const c = await cards(w);
          return (local ? request(localApp) : request(app)).post(path(w, card(c), verb)).set(headers()).send(body(c) as object);
        };
        const now = await send();
        vi.stubEnv("PAPERCLIP_MEMBER_RESTRICTION", "off");
        const today = await send();
        vi.unstubAllEnvs();
        expect(now.status, `${verb} ${JSON.stringify(now.body)}`).toBe(today.status);
      }
    });

    it("an unaddressed card created by O: R may answer (the owner's choice)", async () => {
      const w = await world("enforce");
      const created = await create(w, asUser(O), CONFIRM);
      expect(created.body.addresseeUserId).toBeNull();
      ok(await post(path(w, created.body.id, "accept"), asUser(R), {}));
    });

    it("AC-X1 (close check): an unreadable restriction is 503 and the card is not read", async () => {
      const w = await world("enforce");
      const load = vi.fn(async () => ({ addresseeUserId: O, createdByAgentId: null }));
      await expect(assertRestrictedActorMayCloseCard(db, { type: "board", userId: R, source: "session" }, w.companyId, load, {
        resolve: () => Promise.reject(new Error("fixture: unreadable")),
      })).rejects.toMatchObject({ status: 503 });
      expect(load).not.toHaveBeenCalled();
    });

    it("AC-X1: the restriction cannot be read: 503 on dismiss, nothing changes", async () => {
      const w = await world("enforce");
      const c = await cards(w);
      const actorWithoutFields = asKey(w);
      resolverFails.on = true;
      const res = await post(path(w, c.ask, "dismiss"), asUser(R), {});
      expect([403, 503], JSON.stringify(res.body)).toContain(res.status);
      const viaKey = await post(path(w, c.byB, "withdraw"), actorWithoutFields, {});
      expect(viaKey.status, JSON.stringify(viaKey.body)).toBe(503);
      resolverFails.on = false;
      expect(await statusOf(c.ask)).toEqual({ status: "pending", dismissedAt: null });
      expect((await statusOf(c.byB)).status).toBe("pending");
    });
  });

  describe("/decisions and core approvals are closed to R under enforce", () => {
    const DECIDE = [
      { path: (id: string) => `/api/decisions/${id}/decide`, body: { optionId: "yes" } },
      { path: (id: string) => `/api/decisions/${id}/dismiss`, body: { reason: "no" } },
      { path: (id: string) => `/api/decisions/${id}/cancel`, body: {} },
      { path: (id: string) => `/api/approvals/${id}/approve`, body: {} },
      { path: (id: string) => `/api/approvals/${id}/reject`, body: {} },
    ];
    const restricted = (res: Res) => res.status === 403 && res.body?.code === "MEMBER_RESTRICTED";

    it("R's session, R's run and R's key: 403 MEMBER_RESTRICTED; O reaches the handler", async () => {
      const w = await world("enforce");
      for (const call of DECIDE) {
        for (const headers of [asUser(R), asRun(w), asKey(w)]) {
          const res = await post(call.path(randomUUID()), headers, call.body);
          expect(restricted(res), `${call.path("x")} ${JSON.stringify(res.body)}`).toBe(true);
        }
        const owner = await post(call.path(randomUUID()), asUser(O), call.body);
        expect(restricted(owner), JSON.stringify(owner.body)).toBe(false);
      }
    });

    // A person restricted only here: `/decisions/:id` names no company, so a
    // person restricted under enforce anywhere is refused there (today).
    it.each(["off", "report"] as const)("%s: a flagged person reaches the handler (today)", async (mode) => {
      const only = `restricted-here-${randomUUID()}`;
      await db.insert(authUsers).values({ id: only, name: only, email: `${only}@example.test`, emailVerified: true,
        createdAt: new Date(), updatedAt: new Date() });
      await world(mode, { restricted: only });
      for (const call of DECIDE) {
        const res = await post(call.path(randomUUID()), asUser(only), call.body);
        expect(restricted(res), JSON.stringify(res.body)).toBe(false);
      }
    });
  });
});
