import { createHash, randomUUID } from "node:crypto";
import express, { Router, type RequestHandler } from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { agentApiKeys, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, plugins } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import type { PluginContext, PluginEvent, PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { pluginRoutes } from "../routes/plugins.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createAccessGuard } from "../../../packages/plugins/pib-plugin-kit/src/access/guard.js";
import { PERMISSION_DENIED } from "../../../packages/plugins/pib-plugin-kit/src/access/refusal.js";
import { BOOKS_ACCESS_TABLE } from "../../../packages/plugins/plugin-books/src/access-table.js";
import { registerStudioActions, STUDIO_GENERATE_OFF, STUDIO_PERSON_ONLY } from "../../../packages/plugins/plugin-books/src/studio.js";
import { registerStudioBridge, DEFAULT_BRIDGE_DEPS, type BridgeDeps } from "../../../packages/plugins/plugin-studio/src/bridge-route.js";
import type { AssetRow } from "../../../packages/plugins/plugin-studio/src/assets.js";
import { StudioError } from "../../../packages/plugins/plugin-studio/src/errors.js";

/**
 * PAR-20678 (plan PAR-20665 (b), Q10): Books' `studio.*` actions on the real `/api/plugins/:id/actions/:key` route,
 * through the real auth middleware and member-restriction gate, as a session user, a restricted member, the local
 * board, an agent key and a run token. The stand-in Books worker runs the real Books access guard and the real
 * `registerStudioActions`; its emits go over an in-process bus, stamped `plugin.<emitter>.<name>` as the host does, to
 * the real Studio bridge route. Only the database rows (Books' row client, Studio's asset table) are in memory.
 * PAR-20679 adds the spend actions: the `studioGenerateFromBooks` switch, one Studio generate per confirm, and the
 * same person-only and restriction refusals on `studio.estimate` and `studio.generate`.
 */

const failRead = vi.hoisted(() => ({ on: false }));
vi.mock("../services/member-restriction/resolver.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/member-restriction/resolver.js")>();
  return {
    ...actual,
    memberRestrictionResolver: (db: Db) => {
      const real = actual.memberRestrictionResolver(db);
      return (personId: string, companyId: string) => (failRead.on ? Promise.reject(new Error("restriction store down")) : real(personId, companyId));
    },
  };
});

const support = await getEmbeddedPostgresTestSupport();

describe("books studio bridge real route database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => expect(support.supported).toBe(true));
});

const BOOKS = "partnersinbiz.books";
const STUDIO = "partnersinbiz.studio";
const ACME = { kind: "company", ref: "acme" } as const;

function manifest(key: string): PaperclipPluginManifestV1 {
  return {
    id: key, apiVersion: 1, version: "1.0.0", displayName: key, description: "bridge fixture", author: "Paperclip",
    categories: ["ui"], capabilities: ["ui.action.register"], entrypoints: { worker: "dist/worker.js", ui: "dist/ui" },
    ui: { slots: [{ type: "page", id: "page", displayName: "Page", exportName: "Page", routePath: "books" }] },
  } as PaperclipPluginManifestV1;
}

const asset = (id: string, client: { kind: string; ref: string } | null): AssetRow => ({
  id, company_id: "", client_kind: client?.kind ?? null, client_ref: client?.ref ?? null, client_name: null, project_id: null, name: id, kind: "image",
  alt_text: null, status: "draft", source: "generated", generation_id: null, current_version: 1, created_at: null, r2_key: `k/${id}`, mime: "image/png", bytes: 1,
});

(support.supported ? describe : describe.skip)("Books studio.* on the real action route (PAR-20678)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  const O = `owner-${randomUUID()}`;
  const R = `restricted-${randomUUID()}`;
  const id: Record<string, string> = {};
  let sessionUser: string | null = null;
  /** Every plugin event on the bus, by its host-stamped type. */
  const events: string[] = [];
  const links: Array<{ assetId: string; type: string; targetId: string }> = [];
  const generated: Array<{ request: Record<string, unknown>; actor: Record<string, unknown> & { bridge?: { requestId: string } } }> = [];
  const seen = new Map<string, Record<string, unknown>>();
  /** The `studioGenerateFromBooks` switch. */
  let generateOn = false;
  /** An older host: the action arrives without the acting-person fields. */
  let olderHost = false;

  // ── The in-process bus: emits are stamped with the emitter's id; `.*` matches a trailing prefix. ──
  const subs: Array<{ pattern: string; handler: (e: PluginEvent) => Promise<void> }> = [];
  const busFor = (pluginId: string) => ({
    on: (pattern: string, handler: (e: PluginEvent) => Promise<void>) => void subs.push({ pattern, handler }),
    emit: async (name: string, companyId: string, payload: unknown) => {
      const eventType = `plugin.${pluginId}.${name}`;
      events.push(eventType);
      const event = { eventId: randomUUID(), eventType, occurredAt: new Date().toISOString(), companyId, payload } as PluginEvent;
      const hit = subs.filter((s) => s.pattern === eventType || (s.pattern.endsWith(".*") && eventType.startsWith(s.pattern.slice(0, -1))));
      await Promise.all(hit.map((s) => s.handler(event)));
    },
  });
  const logger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };
  const members = () => [
    { principalType: "user", principalId: O, status: "active", membershipRole: "owner" },
    { principalType: "user", principalId: R, status: "active", membershipRole: "admin" },
  ];

  // ── Studio: the real bridge route; its role check is the real memberRole over the host's member list. ──
  const studioAssets = new Map<string, AssetRow>([["own1", asset("own1", null)], ["acme1", asset("acme1", ACME)], ["globex1", asset("globex1", { kind: "company", ref: "globex" })]]);
  const studioCtx = { events: busFor(STUDIO), access: { members: { list: async () => members() } }, logger } as unknown as PluginContext;
  const studioDeps: BridgeDeps = {
    memberRole: DEFAULT_BRIDGE_DEPS.memberRole,
    listAssets: async (_c, _co, f) => [...studioAssets.values()].filter((a) => (f.scope ? a.client_ref === f.scope.id : a.client_ref === null)),
    getAssetRow: async (_c, _co, assetId) => {
      const a = studioAssets.get(assetId);
      if (!a) throw new StudioError("not found", "unknown_asset");
      return a;
    },
    signUrls: async (_c, _co, ids) => ({ urls: Object.fromEntries(ids.map((x) => [x, `https://r2.test/${x}`])), failed: [] }),
    linkedTargets: async () => [],
    addLink: async (_c, _co, assetId, type, targetId) => void links.push({ assetId, type, targetId }),
    imageModels: async () => [{ id: "soul", label: "Soul", ratios: [], resolutions: [], maxRefs: 0 }],
    // Spend (PAR-20679): the page path itself is covered by plugin-studio's bridge-generate.pg.spec; here, what reaches it.
    estimate: async (_c, _co, req) => ({ model: req.model, batchSize: 1, creditsEach: 0.5, creditsTotal: 0.5, monthlyCap: 100, usedThisMonth: 0, remaining: 100 }),
    generate: async (_c, _co, req, actor) => {
      generated.push({ request: req, actor });
      const out = { groupId: `g-${generated.length}`, generationIds: [`gen-${generated.length}`], model: req.model, batchSize: 1, status: "queued", creditsReserved: 0.5 };
      if (actor.bridge) seen.set(actor.bridge.requestId, out);
      return out;
    },
    replay: async (_c, _co, requestId) => (seen.has(requestId) ? { ...seen.get(requestId)!, replayed: true } : null),
  };

  // ── Books: the real guard over the real access table, and the real studio actions. ──
  const handlers = new Map<string, (params: Record<string, unknown>, context: PluginPerformActionContext) => Promise<unknown>>();
  const booksState = new Map<string, unknown>([["company", { mode: "enforce", rev: 1, userIds: [], receivedAt: new Date().toISOString() }]]);
  const booksCtx = {
    state: { get: async (scope: { stateKey: string }) => booksState.get(scope.stateKey) ?? null, set: async () => undefined },
    access: { members: { list: async () => members() } },
    db: { query: async () => [] },
    events: busFor(BOOKS),
    actions: { register: (name: string, h: (p: Record<string, unknown>, c: PluginPerformActionContext) => Promise<unknown>) => void handlers.set(name, h) },
    tools: { register: () => undefined },
    logger,
  } as unknown as PluginContext;
  const ROWS: Record<string, { kind: "company" | "contact"; ref: string } | null> = { "book:b-acme": ACME, "pen_name:pn-own": null };

  const workerManager = {
    isRunning: vi.fn(() => true),
    call: vi.fn(async (_pluginId: string, method: string, input: { key: string; params: Record<string, unknown>; actorContext: Record<string, unknown> }) => {
      const handler = handlers.get(input.key);
      if (!handler || method !== "performAction") throw new Error(`no stand-in handler for ${input.key} (${method})`);
      let actor = input.actorContext;
      if (olderHost) {
        const { onBehalfOfUserId: _u, onBehalfOfRestricted: _r, onBehalfOfKind: _k, onBehalfOfOrigin: _o, onBehalfOfPeople: _p, ...rest } = actor;
        actor = rest;
      }
      return handler(input.params, { actor, companyId: (actor.companyId as string | null) ?? null } as unknown as PluginPerformActionContext);
    }),
  };

  const mount = (mode: "authenticated" | "local_trusted") => {
    const app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, {
      deploymentMode: mode,
      ...(mode === "authenticated" ? { resolveSession: async () => sessionUser
        ? { session: { id: `session-${sessionUser}`, userId: sessionUser }, user: { id: sessionUser, name: sessionUser, email: null } } as never
        : null } : {}),
    }));
    const api = Router();
    api.use(memberRestrictionRouteGuard(db) as RequestHandler);
    api.use(pluginRoutes(db, {} as never, { scheduler: {}, jobStore: {} } as never, { workerManager } as never, undefined, { workerManager } as never));
    app.use("/api", api);
    app.use(errorHandler);
    return app;
  };
  let app: express.Express;
  let localApp: express.Express;

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "books-studio-bridge-real-route");
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-books-studio-bridge-");
    db = createDb(tempDb.connectionString);
    const [company] = await db.insert(companies).values({
      name: "Books", issuePrefix: `B${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce",
    }).returning();
    id.co = company!.id;
    const now = new Date();
    await db.insert(authUsers).values([O, R].map((u) => ({ id: u, name: u, email: `${u}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([
      { companyId: id.co, principalType: "user", principalId: O, membershipRole: "owner", status: "active" },
      { companyId: id.co, principalType: "user", principalId: R, membershipRole: "admin", status: "active", restricted: true, restrictedPluginKeys: [BOOKS] },
    ]);
    const [agent] = await db.insert(agents).values({ companyId: id.co, name: "Writer", status: "active" }).returning();
    id.agent = agent!.id;
    const [row] = await db.insert(plugins).values({ pluginKey: BOOKS, packageName: BOOKS, version: "1.0.0", manifestJson: manifest(BOOKS), status: "ready" }).returning();
    id.books = row!.id;
    const keyValue = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({ companyId: id.co, agentId: id.agent, responsibleUserId: O, name: "key", keyHash: createHash("sha256").update(keyValue).digest("hex") });
    id.key = keyValue;
    const [run] = await db.insert(heartbeatRuns).values({ companyId: id.co, agentId: id.agent, status: "running", invocationSource: "on_demand", responsibleUserId: O }).returning();
    id.run = run!.id;

    registerStudioBridge(studioCtx, studioDeps);
    const guard = createAccessGuard(booksCtx, { pluginKey: BOOKS, table: BOOKS_ACCESS_TABLE });
    registerStudioActions(booksCtx, (key, handler) => guard.action(key, handler), {
      clientOf: async (_c, _co, target) => (`${target.type}:${target.id}` in ROWS ? ROWS[`${target.type}:${target.id}`] : undefined),
      generateEnabled: async () => generateOn,
    });
    app = mount("authenticated");
    localApp = mount("local_trusted");
  }, 180_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  }, 60_000);

  beforeEach(() => {
    sessionUser = null;
    olderHost = false;
    failRead.on = false;
    events.length = 0;
    links.length = 0;
    generated.length = 0;
    seen.clear();
    generateOn = false;
    workerManager.call.mockClear();
  });

  const bearer = (value: string) => ({ authorization: ["Bearer", value].join(" ") });
  const call = (key: string, params: Record<string, unknown>, opts: { target?: express.Express; headers?: Record<string, string> } = {}) => {
    const req = request(opts.target ?? app).post(`/api/plugins/${id.books}/actions/${encodeURIComponent(key)}`).send({ companyId: id.co, params });
    for (const [name, value] of Object.entries(opts.headers ?? {})) req.set(name, value);
    return req;
  };
  const BOOK = { target: { type: "book", id: "b-acme" } };
  const PEN_OWN = { target: { type: "pen_name", id: "pn-own" } };
  const studioRequests = () => events.filter((e) => e.startsWith(`plugin.${BOOKS}.studio.`));
  const ALL_KEYS = ["studio.assets", "studio.asset-urls", "studio.link", "studio.models", "studio.estimate", "studio.generate"];
  const REQ = { model: "higgsfield-ai/soul/v2/standard", prompt: "A lighthouse cover" };
  const anyParams = { ...BOOK, assetIds: ["acme1"], assetId: "acme1", request: REQ, expectedCredits: 0.5, requestId: randomUUID() };

  it("switch off: studio.generate is refused before anything is emitted; the free estimate still answers", async () => {
    sessionUser = O;
    const off = await call("studio.generate", { ...BOOK, request: REQ, expectedCredits: 0.5, requestId: randomUUID() });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body.data).toMatchObject({ ok: false, refused: true, code: STUDIO_GENERATE_OFF });
    expect(studioRequests()).toEqual([]);
    expect(generated).toEqual([]);
    const est = await call("studio.estimate", { ...BOOK, request: REQ });
    expect(est.body.data).toMatchObject({ creditsTotal: 0.5, monthlyCap: 100 });
    expect(studioRequests()).toEqual([`plugin.${BOOKS}.studio.estimate-requested`]);
  });

  it("switch on: a confirm pressed twice reaches Studio's generate once; the retry replays; the client is the book's", async () => {
    sessionUser = O;
    generateOn = true;
    const requestId = randomUUID();
    const first = await call("studio.generate", { ...BOOK, request: REQ, expectedCredits: 0.5, requestId, client: "company:globex" });
    const again = await call("studio.generate", { ...BOOK, request: REQ, expectedCredits: 0.5, requestId });
    expect(first.body.data).toMatchObject({ groupId: "g-1", replayed: false });
    expect(again.body.data).toMatchObject({ groupId: "g-1", replayed: true });
    expect(generated).toHaveLength(1);
    expect(generated[0]!.request).toMatchObject({ model: REQ.model, client: "company:acme" });
    expect(generated[0]!.actor).toMatchObject({ userId: O, issueId: null, projectId: null, restriction: "unrestricted", expectedCredits: 0.5, bridge: { requestId: requestId.replace(/-/g, ""), linkTargetType: "book", linkTargetId: "b-acme" } });
  });

  it("switch on: a restricted member can't generate client work; a confirm without a request id is refused", async () => {
    generateOn = true;
    sessionUser = R;
    const res = await call("studio.generate", { ...BOOK, request: REQ, expectedCredits: 0.5, requestId: randomUUID() });
    expect(res.body.data).toMatchObject({ ok: false, refused: true, code: "restricted" });
    sessionUser = O;
    expect((await call("studio.generate", { ...BOOK, request: REQ, expectedCredits: 0.5 })).body.data).toMatchObject({ ok: false, refused: true, code: "bad_request" });
    expect(generated).toEqual([]);
  });

  it("session user (owner): assets of the book's client, with links; the request went out stamped as Books", async () => {
    sessionUser = O;
    const res = await call("studio.assets", BOOK);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toEqual({ assets: [{ id: "acme1", name: "acme1", kind: "image", mime: "image/png", thumbUrl: "https://r2.test/acme1", linked: [] }] });
    expect(studioRequests()).toEqual([`plugin.${BOOKS}.studio.assets-requested`]);
    expect(events).toContain(`plugin.${STUDIO}.studio.assets.answered`);
  });

  it("session user: models and link reach Studio; link writes after the scope check", async () => {
    sessionUser = O;
    expect((await call("studio.models", {})).body.data).toEqual({ models: [{ id: "soul", label: "Soul", ratios: [], resolutions: [], maxRefs: 0 }], generateEnabled: false });
    generateOn = true;
    expect((await call("studio.models", {})).body.data).toMatchObject({ generateEnabled: true });
    generateOn = false;
    const res = await call("studio.link", { ...BOOK, assetId: "acme1" });
    expect(res.body.data).toEqual({ assetId: "acme1", targetType: "book", targetId: "b-acme" });
    expect(links).toEqual([{ assetId: "acme1", type: "book", targetId: "b-acme" }]);
  });

  it("wrong client: another client's asset is refused on urls and on link, nothing linked", async () => {
    sessionUser = O;
    const urls = await call("studio.asset-urls", { ...BOOK, assetIds: ["acme1", "globex1", "own1"] });
    expect(urls.body.data).toMatchObject({ urls: { "acme1": "https://r2.test/acme1" }, refused: [{ id: "globex1", reason: "wrong_client" }, { id: "own1", reason: "wrong_client" }] });
    const link = await call("studio.link", { ...BOOK, assetId: "globex1" });
    expect(link.body.data).toMatchObject({ ok: false, refused: true, code: "wrong_client" });
    expect(links).toEqual([]);
  });

  it("an unknown Books row is refused before anything is emitted; a browser-sent client is ignored", async () => {
    sessionUser = O;
    const res = await call("studio.assets", { target: { type: "book", id: "b-other" } });
    expect(res.body.data).toMatchObject({ ok: false, refused: true, code: "not_found" });
    expect(studioRequests()).toEqual([]);
    const sneaky = await call("studio.assets", { ...PEN_OWN, client: "company:globex" });
    expect(sneaky.body.data.assets.map((a: { id: string }) => a.id)).toEqual(["own1"]);
  });

  it("restricted member: no client media, but his own work", async () => {
    sessionUser = R;
    const client = await call("studio.assets", BOOK);
    expect(client.status, JSON.stringify(client.body)).toBe(200);
    expect(workerManager.call.mock.calls[0]![2]).toMatchObject({ actorContext: { type: "user", userId: R, onBehalfOfRestricted: true } });
    expect(client.body.data).toMatchObject({ ok: false, refused: true, code: "restricted" });
    const own = await call("studio.assets", PEN_OWN);
    expect(own.body.data.assets.map((a: { id: string }) => a.id)).toEqual(["own1"]);
  });

  it("no restriction answer: core refuses with 503 when its read fails; Books refuses an older host's call before any emit", async () => {
    sessionUser = R;
    failRead.on = true;
    const down = await call("studio.assets", BOOK);
    expect(down.status, JSON.stringify(down.body)).toBe(503);
    expect(down.body).toMatchObject({ code: "MEMBER_RESTRICTION_UNAVAILABLE" });
    expect(workerManager.call).not.toHaveBeenCalled();

    failRead.on = false;
    sessionUser = O;
    olderHost = true;
    generateOn = true;
    for (const key of ALL_KEYS) {
      const res = await call(key, anyParams);
      expect(res.body.data, key).toMatchObject({ ok: false, refused: true, code: "MEMBER_RESTRICTION_UNAVAILABLE" });
    }
    expect(studioRequests()).toEqual([]);
  });

  it("local board: reads as an owner, as on Studio's page", async () => {
    const res = await call("studio.assets", BOOK, { target: localApp });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(workerManager.call.mock.calls[0]![2]).toMatchObject({ actorContext: { type: "user", userId: "local-board" } });
    expect(res.body.data.assets.map((a: { id: string }) => a.id)).toEqual(["acme1"]);
  });

  it("agent key: refused as person-only on every studio action, nothing emitted", async () => {
    generateOn = true;
    for (const key of ALL_KEYS) {
      const res = await call(key, anyParams, { headers: bearer(id.key!) });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data, key).toMatchObject({ ok: false, refused: true, code: STUDIO_PERSON_ONLY });
    }
    expect(studioRequests()).toEqual([]);
  });

  it("run JWT: refused, nothing emitted (the guard refuses a run it can't tie to one person first; else person-only)", async () => {
    const token = createLocalAgentJwt(id.agent!, id.co!, "process", id.run!, O)!;
    generateOn = true;
    for (const key of ALL_KEYS) {
      const res = await call(key, anyParams, { headers: { ...bearer(token), "x-paperclip-run-id": id.run! } });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data, key).toMatchObject({ ok: false, refused: true });
      expect([PERMISSION_DENIED, STUDIO_PERSON_ONLY], key).toContain(res.body.data.code);
    }
    expect(studioRequests()).toEqual([]);
  });

  it("no credentials never reach the worker", async () => {
    const res = await call("studio.assets", BOOK);
    expect(res.status).toBe(401);
    expect(workerManager.call).not.toHaveBeenCalled();
  });
});
