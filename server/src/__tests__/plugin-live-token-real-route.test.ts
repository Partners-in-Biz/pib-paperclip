import { createHash, randomUUID } from "node:crypto";
import express, { Router, type RequestHandler } from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { agentApiKeys, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, plugins } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { pluginRoutes } from "../routes/plugins.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import liveManifest from "../../../packages/plugins/plugin-live/src/manifest.js";
import { setupLive } from "../../../packages/plugins/plugin-live/src/worker/setup.js";
import { fakeGateway } from "../../../packages/plugins/plugin-live/tests/helpers.js";

/**
 * PAR-21276 (plan PAR-21208 rev 5, Approach 4, `live.token` authz). The real `/api/plugins/:id/actions/live.token`
 * route with the real auth middleware (a person's session, an agent API key, a run JWT), the real bridge company
 * scope (`assertPluginBridgeScope`) and the real member-restriction plugin gate (`assertPluginOpenForPerson`). The
 * worker is the real Live worker (its `setupLive`, access guard and handlers) in the SDK test harness, with an
 * in-memory gateway admin API. Stand-in: the worker manager's RPC hop, which hands the host-built action context
 * to the Live worker unchanged.
 *
 * - A session user who can read the issue gets a preview URL.
 * - An agent key and a run JWT are refused (they reach the worker as `type: "agent"`).
 * - A restricted member is refused: by core's plugin gate when Live is not on his list, and by the worker when it is.
 */

const support = await getEmbeddedPostgresTestSupport();

describe("plugin live token real route database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => expect(support.supported).toBe(true));
});

const LIVE = "partnersinbiz.live";

(support.supported ? describe : describe.skip)("Live live.token on the real action route (PAR-21276)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  let live: TestHarness;
  const gateway = fakeGateway();
  const O = `owner-${randomUUID()}`;
  const R = `restricted-${randomUUID()}`;
  const id: Record<string, string> = {};
  let sessionUser: string | null = null;

  const workerManager = {
    isRunning: vi.fn(() => true),
    call: vi.fn(async (_pluginId: string, method: string, input: { key: string; params: Record<string, unknown>; actorContext: Record<string, unknown> }) => {
      if (method !== "performAction") throw new Error(`unexpected ${method}`);
      return live.performAction(input.key, input.params, { companyId: input.actorContext.companyId, actor: input.actorContext } as never);
    }),
  };

  let app: express.Express;
  const bearer = (value: string) => ({ authorization: ["Bearer", value].join(" ") });
  const call = (headers: Record<string, string> = {}, companyId = id.co) => {
    const req = request(app).post(`/api/plugins/${id.plugin}/actions/live.token`).send({ companyId, params: { issueId: id.issue } });
    for (const [name, value] of Object.entries(headers)) req.set(name, value);
    return req;
  };
  const setRestrictedList = (keys: string[]) => db.update(companyMemberships).set({ restrictedPluginKeys: keys })
    .where(and(eq(companyMemberships.companyId, id.co!), eq(companyMemberships.principalId, R)));

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "plugin-live-token-real-route");
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-live-token-");
    db = createDb(tempDb.connectionString);
    const [company] = await db.insert(companies).values({ name: "Live", issuePrefix: `L${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" }).returning();
    id.co = company!.id;
    const [other] = await db.insert(companies).values({ name: "Other", issuePrefix: `X${randomUUID().slice(0, 6).toUpperCase()}` }).returning();
    id.other = other!.id;
    const now = new Date();
    await db.insert(authUsers).values([O, R].map((u) => ({ id: u, name: u, email: `${u}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([
      { companyId: id.co, principalType: "user", principalId: O, membershipRole: "owner", status: "active" },
      { companyId: id.co, principalType: "user", principalId: R, membershipRole: "operator", status: "active", restricted: true },
    ]);
    const [agent] = await db.insert(agents).values({ companyId: id.co, name: "Leo", status: "active" }).returning();
    id.agent = agent!.id;
    const [row] = await db.insert(plugins).values({
      pluginKey: LIVE, packageName: LIVE, version: "1.0.0", status: "ready",
      manifestJson: { ...liveManifest, capabilities: [...liveManifest.capabilities, "ui.action.register"] } as PaperclipPluginManifestV1,
    }).returning();
    id.plugin = row!.id;
    const keyValue = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({ companyId: id.co, agentId: id.agent, responsibleUserId: O, name: "key", keyHash: createHash("sha256").update(keyValue).digest("hex") });
    id.key = keyValue;
    const [run] = await db.insert(heartbeatRuns).values({ companyId: id.co, agentId: id.agent, status: "running", invocationSource: "on_demand", responsibleUserId: O }).returning();
    id.run = run!.id;
    id.issue = randomUUID();
    id.project = randomUUID();

    live = createTestHarness({
      manifest: liveManifest,
      config: { signingKey: { type: "secret_ref", secretId: randomUUID() }, projects: [{ projectId: id.project, profile: { name: "storybook", command: ["storybook", "dev", "-p", "$PORT"], workdir: "ui" } }] },
    });
    const at = now.toISOString();
    const member = (userId: string, role: string) => ({ id: `m-${userId}`, companyId: id.co, principalType: "user", principalId: userId, status: "active", membershipRole: role, grants: [], createdAt: at, updatedAt: at }) as never;
    live.seed({
      companies: [{ id: id.co, issuePrefix: "L", name: "Live" } as never],
      issues: [{ id: id.issue, companyId: id.co, projectId: id.project, executionWorkspaceId: "ws-1", status: "in_progress", title: "Build" } as never],
      executionWorkspaces: [{ id: "ws-1", companyId: id.co, projectId: id.project, projectWorkspaceId: null, path: "/srv/wt/L-1", cwd: "/srv/wt/L-1", repoUrl: null, baseRef: null, branchName: null, providerType: null, providerMetadata: null }],
      accessMembers: [member(O, "owner"), member(R, "operator")],
      agents: [{ id: id.agent, companyId: id.co, name: "Leo", status: "idle" } as never],
    });
    (live.ctx.secrets as { resolve: unknown }).resolve = async () => "real-route-key";
    setupLive(live.ctx as PluginContext, { fetchGateway: gateway.fetchGateway, schedule: () => undefined });
    await live.emit("agent.run.started", { runId: id.run, agentId: id.agent, status: "running", issueId: id.issue }, { companyId: id.co, entityId: id.run });

    app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, {
      deploymentMode: "authenticated",
      resolveSession: async () => sessionUser
        ? { session: { id: `session-${sessionUser}`, userId: sessionUser }, user: { id: sessionUser, name: sessionUser, email: null } } as never
        : null,
    }));
    const api = Router();
    api.use(memberRestrictionRouteGuard(db) as RequestHandler);
    api.use(pluginRoutes(db, {} as never, { scheduler: {}, jobStore: {} } as never, { workerManager } as never, undefined, { workerManager } as never));
    app.use("/api", api);
    app.use(errorHandler);
  }, 120_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    sessionUser = null;
    workerManager.call.mockClear();
    await setRestrictedList([]);
  });

  const lastActor = () => (workerManager.call.mock.calls.at(-1)?.[2] as { actorContext: Record<string, unknown> } | undefined)?.actorContext;
  const noToken = (res: { body: unknown }) => expect(JSON.stringify(res.body)).not.toMatch(/__live_token/);

  it("the session user who can read the issue gets a preview URL with a token", async () => {
    expect(gateway.calls.map((c) => c.path.replace(/pv\d+/, ":id"))).toEqual(["/previews", "/previews/:id/start"]);
    sessionUser = O;
    const res = await call();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(lastActor()).toMatchObject({ type: "user", userId: O, agentId: null, companyId: id.co, onBehalfOfUserId: O, onBehalfOfRestricted: false });
    expect(res.body.data).toMatchObject({ ok: true, url: expect.stringMatching(/^https:\/\/pv\d+\.live\.example\/\?__live_token=v1\./) });
  });

  it("an agent API key is refused: it reaches the worker as type agent and gets no token", async () => {
    const res = await call(bearer(id.key!));
    expect(lastActor()).toMatchObject({ type: "agent", userId: null, agentId: id.agent });
    expect(res.status === 200 ? res.body.data : res.body, JSON.stringify(res.body)).toMatchObject({ ok: false });
    noToken(res);
  });

  it("a run JWT is refused: it reaches the worker as type agent with the run id and gets no token", async () => {
    const token = createLocalAgentJwt(id.agent!, id.co!, "process", id.run!, O)!;
    const res = await call({ ...bearer(token), "x-paperclip-run-id": id.run! });
    expect(lastActor()).toMatchObject({ type: "agent", userId: null, agentId: id.agent, runId: id.run });
    expect(res.status === 200 ? res.body.data : res.body, JSON.stringify(res.body)).toMatchObject({ ok: false });
    noToken(res);
  });

  it("a restricted member without Live on his list is refused by core's plugin gate; the worker never runs", async () => {
    sessionUser = R;
    const res = await call();
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body).toMatchObject({ code: "MEMBER_RESTRICTED" });
    expect(workerManager.call).not.toHaveBeenCalled();
  });

  // In the worker the access guard answers first (PERMISSION_DENIED: no access settings for a restricted member yet);
  // with settings it would reach checkPersonForIssue, which answers MEMBER_RESTRICTED (plugin tests cover both).
  it("a restricted member with Live on his list passes core's gate and is refused by the worker", async () => {
    await setRestrictedList([LIVE]);
    sessionUser = R;
    const res = await call();
    expect(lastActor()).toMatchObject({ type: "user", userId: R, onBehalfOfUserId: R, onBehalfOfRestricted: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ ok: false, code: expect.stringMatching(/^(MEMBER_RESTRICTED|PERMISSION_DENIED)$/) });
    noToken(res);
  });

  it("a session user cannot scope the call to a company he is not in", async () => {
    sessionUser = O;
    const res = await call({}, id.other);
    expect(res.status).toBe(403);
    expect(workerManager.call).not.toHaveBeenCalled();
  });

  it("no credentials never reach the worker", async () => {
    const res = await call();
    expect(res.status).toBe(401);
    expect(workerManager.call).not.toHaveBeenCalled();
  });
});
