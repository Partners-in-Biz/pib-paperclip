import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import type { Db } from "@paperclipai/db";
import { agentApiKeys, agents, authUsers, boardApiKeys, companies, companyMemberships, createDb, plugins } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { setupPluginApiWebSocketServer } from "../realtime/plugin-api-ws.js";
import { pluginRoutes } from "../routes/plugins.js";
import { pluginLocalWsPublicKey, PLUGIN_LOCAL_WS_SIGNATURE_HEADER } from "../services/plugin-local-ws.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import cockpitManifest from "../../../packages/plugins/plugin-cockpit/src/manifest.js";
import cockpit from "../../../packages/plugins/plugin-cockpit/src/worker.js";

/**
 * PAR-14534 (PAR-14514 S3, Verification S3): Watch live through the real core action route, the real plugin
 * WebSocket route and the real auth middleware (no hand-set actor), with the real Cockpit worker handlers behind the
 * worker bridge. Three actors (signed-in person, agent key, run token) plus a board key and the local board, for
 * `browser.live.ticket`, `browser.live.status` and `GET /browser/live`. A fake pib-browser daemon listens on a temp
 * unix socket for `/status` and the signed stream.
 *
 * PAR-14537 (S4, Verification S4 Cockpit): the control ticket and stream, and `browser.takeover.done` / `.stop`
 * through the same route with the same actors: Done with the check ok wakes exactly the waiting tasks that pass the
 * checks, a failed check wakes nothing, another company's issue, one with open blockers, or `done` is untouched, a
 * double submit gives one comment and one wake, and `done` / `stop` work at `off`. The fake daemon also answers
 * `/release` and `/waiting/clear`.
 */

const support = await getEmbeddedPostgresTestSupport();

describe("cockpit watch-live database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

const ORIGIN = "http://localhost:3100";
const PLUGIN_KEY = cockpitManifest.id;

(support.supported ? describe : describe.skip)("Cockpit watch live through the real routes and auth middleware", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  let harness: TestHarness;
  const id: Record<string, string> = {};
  const owner = `owner-${randomUUID()}`;
  const admin = `admin-${randomUUID()}`;
  const member = `member-${randomUUID()}`;
  const otherOwner = `other-owner-${randomUUID()}`;
  const dir = mkdtempSync(path.join(tmpdir(), "cockpit-live-"));
  const socketPath = path.join(dir, "live.sock");
  const daemon = createServer();
  const daemonWs = new WebSocketServer({ noServer: true });
  const TASK_IDENTIFIER = "PAR-7001";
  const DAEMON_STATUS = {
    viewers: 0, agentSessions: ["pib:meta"], lease: null, waiting: [],
    // The agent working PAR-7001 (PAR-16238 T2); lastActiveAt is refreshed in beforeEach.
    sessions: [{ agentId: "", identity: "pib:meta", companyId: "", issue: TASK_IDENTIFIER, lastActiveAt: 0 }],
  };
  let streams: IncomingHttpHeaders[] = [];
  let statusCalls = 0;
  const takeover = {
    release: { ok: true, reason: "logged_in" },
    waiting: [] as Array<{ identity: string; issue: string; reason: string; at: string }>,
    calls: [] as string[],
  };
  const servers: Record<"authenticated" | "local_trusted", { server: Server; base: string }> = {} as never;

  /** The worker bridge: each RPC goes to the real Cockpit worker, set up on the sdk harness. */
  const workerManager = {
    isRunning: () => true,
    call: vi.fn(async (_pluginId: string, method: string, params: Record<string, unknown>) => {
      if (method === "performAction") {
        const { key, params: actionParams, actorContext } = params as { key: string; params: Record<string, unknown>; actorContext: { companyId: string | null } };
        return harness.performAction(key, actionParams, { actor: actorContext as never, companyId: actorContext.companyId });
      }
      if (method === "getData") {
        const { key, params: dataParams, companyId, actorContext } = params as { key: string; params: Record<string, unknown>; companyId?: string; actorContext: Record<string, unknown> };
        return harness.getData(key, { ...dataParams, ...(companyId ? { companyId } : {}) }, { actor: actorContext as never });
      }
      if (method === "handleApiRequest") return cockpit.definition.onApiRequest!(params as never);
      throw new Error(`unexpected worker method ${method}`);
    }),
  };

  function app(deploymentMode: "authenticated" | "local_trusted") {
    const server = express();
    server.use(express.json());
    // The session store is the only stand-in: a `session=<userId>` cookie is that user's Better Auth session.
    server.use(actorMiddleware(db, {
      deploymentMode,
      resolveSession: async (req) => {
        const userId = /(?:^|;\s*)session=([^;]+)/.exec(req.header("cookie") ?? "")?.[1];
        return userId ? { session: { id: `session-${userId}`, userId }, user: { id: userId, name: userId, email: null } } as never : null;
      },
    }));
    server.use("/api", pluginRoutes(db, {} as never, undefined, { workerManager } as never, undefined, { workerManager } as never));
    server.use(errorHandler);
    return server;
  }

  async function listen(server: Server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async function bearer(table: "board" | "agent", userId: string) {
    const token = `pcp_${randomUUID()}`;
    const keyHash = createHash("sha256").update(token).digest("hex");
    if (table === "board") await db.insert(boardApiKeys).values({ userId, name: "test", keyHash });
    else await db.insert(agentApiKeys).values({ companyId: id.owner!, agentId: id.agent!, responsibleUserId: userId, name: "test", keyHash });
    return `Bearer ${token}`;
  }

  type Auth = { headers?: Record<string, string>; mode?: "authenticated" | "local_trusted" };
  const session = (userId: string): Auth => ({ headers: { Cookie: `session=${userId}` } });

  /** POST /api/plugins/:id/actions/:key, as the board UI and agents call it. */
  async function action(key: string, auth: Auth, params: Record<string, unknown> = {}, companyId = id.owner!) {
    const res = await fetch(`${servers[auth.mode ?? "authenticated"].base}/api/plugins/${id.plugin}/actions/${key}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN, ...(auth.headers ?? {}) },
      body: JSON.stringify({ companyId, params }),
    });
    return { status: res.status, body: await res.json() as { data?: Record<string, unknown>; message?: string; error?: string } };
  }

  async function ticketFor(auth: Auth) {
    const res = await action("browser.live.ticket", auth, { mode: "view" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return String(res.body.data!.ticket);
  }

  /** One upgrade of GET /browser/live; resolves 101 or the refusal's status, content type and raw body. */
  function upgrade(input: Auth & { ticket?: string; companyId?: string }) {
    const { base } = servers[input.mode ?? "authenticated"];
    const query = new URLSearchParams({ companyId: input.companyId ?? id.owner! });
    if (input.ticket !== undefined) query.set("ticket", input.ticket);
    return new Promise<{ status: number; type?: string; text?: string }>((resolve, reject) => {
      const ws = new WebSocket(`${base.replace("http:", "ws:")}/api/plugins/${id.plugin}/api/browser/live?${query}`, { origin: ORIGIN, headers: input.headers ?? {} });
      ws.on("open", () => { ws.terminate(); resolve({ status: 101 }); });
      ws.on("unexpected-response", (_req, res) => {
        let text = "";
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode!, type: res.headers["content-type"], text }));
      });
      ws.on("error", reject);
    });
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-cockpit-browser-live-");
    db = createDb(tempDb.connectionString);
    const [ownerCo, otherCo] = await db.insert(companies).values([
      { name: "Partners in Biz", issuePrefix: "PAR" },
      { name: "Client", issuePrefix: `C${randomUUID().slice(0, 6).toUpperCase()}` },
    ]).returning();
    id.owner = ownerCo!.id; id.other = otherCo!.id;
    const now = new Date();
    await db.insert(authUsers).values([owner, admin, member, otherOwner].map((user) => ({
      id: user, name: user, email: `${user}@example.test`, emailVerified: true, createdAt: now, updatedAt: now,
    })));
    const memberships = [
      { companyId: id.owner, principalId: owner, membershipRole: "owner" },
      { companyId: id.owner, principalId: admin, membershipRole: "admin" },
      { companyId: id.owner, principalId: member, membershipRole: "member" },
      { companyId: id.other, principalId: otherOwner, membershipRole: "owner" },
    ];
    await db.insert(companyMemberships).values(memberships.map((m) => ({ ...m, principalType: "user", status: "active" })));
    const [agent] = await db.insert(agents).values({ companyId: id.owner, name: "Worker" }).returning();
    id.agent = agent!.id;
    const [plugin] = await db.insert(plugins).values({
      pluginKey: PLUGIN_KEY, packageName: "@partnersinbiz/plugin-cockpit", version: cockpitManifest.version,
      manifestJson: cockpitManifest as PaperclipPluginManifestV1, status: "ready",
    }).returning();
    id.plugin = plugin!.id;

    // The worker sees the same companies and members through its host client.
    harness = createTestHarness({ manifest: cockpitManifest, config: { browserLive: "view" } });
    harness.seed({
      companies: [{ id: id.owner, name: "Partners in Biz", issuePrefix: "PAR" } as never, { id: id.other, name: "Client", issuePrefix: "CLI" } as never],
      accessMembers: memberships.map((m) => ({
        id: `m-${m.principalId}`, companyId: m.companyId!, principalType: "user" as const, principalId: m.principalId, status: "active" as const,
        membershipRole: m.membershipRole, grants: [], createdAt: now, updatedAt: now,
      })),
    });
    await cockpit.definition.setup(harness.ctx);
    DAEMON_STATUS.sessions[0]!.agentId = id.agent!;
    DAEMON_STATUS.sessions[0]!.companyId = id.owner!;
    harness.seed({ issues: [{ id: randomUUID(), identifier: TASK_IDENTIFIER, companyId: id.owner!, title: "Task PAR-7001", status: "in_progress", assigneeAgentId: id.agent!, createdAt: now.toISOString(), updatedAt: now.toISOString() } as never] });

    // The fake pib-browser daemon: /status over HTTP, /stream over WebSocket.
    daemon.on("request", (req, res) => {
      if (req.method === "POST" && (req.url === "/release" || req.url === "/waiting/clear")) {
        let raw = "";
        req.on("data", (chunk) => { raw += chunk; });
        req.on("end", () => {
          const body = JSON.parse(raw) as { identity: string; issues?: string[] };
          takeover.calls.push(req.url!);
          res.writeHead(200, { "Content-Type": "application/json" });
          if (req.url === "/release") {
            // The check takes a moment, as the real one does: a double submit overlaps.
            setTimeout(() => res.end(JSON.stringify({ ...takeover.release, waiting: takeover.waiting.filter((w) => w.identity === body.identity) })), 30);
            return;
          }
          const before = takeover.waiting.length;
          takeover.waiting = takeover.waiting.filter((w) => !(w.identity === body.identity && body.issues!.includes(w.issue)));
          res.end(JSON.stringify({ ok: true, removed: before - takeover.waiting.length }));
        });
        return;
      }
      if (req.method === "GET" && req.url === "/status") {
        statusCalls += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(DAEMON_STATUS));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    daemon.on("upgrade", (req, socket, head) => {
      streams.push(req.headers);
      daemonWs.handleUpgrade(req, socket, head, () => undefined);
    });
    daemon.listen(socketPath);
    await once(daemon, "listening");
    for (const mode of ["authenticated", "local_trusted"] as const) {
      const handler = app(mode);
      const server = createServer(handler);
      setupPluginApiWebSocketServer(server, handler);
      servers[mode] = { server, base: await listen(server) };
    }
  }, 120_000);

  afterAll(async () => {
    for (const client of daemonWs.clients) client.terminate();
    daemonWs.close();
    for (const { server } of Object.values(servers)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    daemon.closeAllConnections();
    await new Promise((resolve) => daemon.close(resolve));
    rmSync(dir, { recursive: true, force: true });
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  beforeEach(() => {
    streams = [];
    statusCalls = 0;
    DAEMON_STATUS.sessions[0]!.lastActiveAt = Date.now();
    takeover.release = { ok: true, reason: "logged_in" };
    takeover.waiting = [];
    takeover.calls = [];
    harness.setConfig({ browserLive: "view" });
    vi.stubEnv("PAPERCLIP_PLUGIN_LOCAL_WS_TARGETS", `${PLUGIN_KEY}=${socketPath}`);
    vi.stubEnv("PIB_BROWSER_LIVE_SOCKET", socketPath);
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "cockpit-browser-live-routes");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  const runToken = () => `Bearer ${createLocalAgentJwt(id.agent!, id.owner!, "process", randomUUID(), owner)}`;

  describe("browser.live.ticket (POST /api/plugins/:id/actions/browser.live.ticket)", () => {
    it("issues a ticket to a signed-in owner and admin of the owner company, without contacting the daemon", async () => {
      for (const user of [owner, admin]) {
        const res = await action("browser.live.ticket", session(user), { mode: "view" });
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ mode: "view", ticket: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
      }
      expect(statusCalls).toBe(0);
      expect(streams).toHaveLength(0);
    });

    it("refuses a member, another company's owner, an agent key and a run token acting for the owner, and the local board", async () => {
      const cases: Array<[string, Auth, string?]> = [
        ["a member who is not admin", session(member)],
        ["another company's owner, in that company", session(otherOwner), id.other],
        ["an agent key acting for the owner", { headers: { Authorization: await bearer("agent", owner) } }],
        ["a run token acting for the owner", { headers: { Authorization: runToken() } }],
        ["the local board (no person)", { mode: "local_trusted" }],
      ];
      for (const [label, auth, companyId] of cases) {
        const res = await action("browser.live.ticket", auth, { mode: "view" }, companyId);
        expect(res.status, label).toBe(502);
        expect(res.body.data, label).toBeUndefined();
        expect(JSON.stringify(res.body), label).not.toMatch(/"ticket"/);
      }
    });

    it("another company's owner asking for the owner company is stopped by core before the worker", async () => {
      workerManager.call.mockClear();
      expect((await action("browser.live.ticket", session(otherOwner), { mode: "view" })).status).toBe(403);
      expect(workerManager.call).not.toHaveBeenCalled();
    });

    it("refuses at off and when the setting read throws", async () => {
      harness.setConfig({ browserLive: "off" });
      expect((await action("browser.live.ticket", session(owner), { mode: "view" })).status).toBe(502);
      harness.setConfig({ browserLive: "view" });
      vi.spyOn(harness.ctx.config, "get").mockRejectedValue(new Error("host down"));
      expect((await action("browser.live.ticket", session(owner), { mode: "view" })).status).toBe(502);
    });
  });

  describe("browser.live.status", () => {
    it("passes the daemon's /status through for a signed-in owner or admin, at every setting", async () => {
      for (const setting of ["off", "view", "takeover"]) {
        harness.setConfig({ browserLive: setting });
        for (const user of [owner, admin]) {
          const res = await action("browser.live.status", session(user));
          expect(res.status).toBe(200);
          expect(res.body.data).toEqual({ reachable: true, status: DAEMON_STATUS });
        }
      }
      expect(statusCalls).toBe(6);
    });

    it("refuses a member, another company's owner, an agent key, a run token and the local board, and never reads the daemon", async () => {
      const cases: Array<[string, Auth, string?]> = [
        ["a member who is not admin", session(member)],
        ["another company's owner, in that company", session(otherOwner), id.other],
        ["an agent key acting for the owner", { headers: { Authorization: await bearer("agent", owner) } }],
        ["a run token acting for the owner", { headers: { Authorization: runToken() } }],
        ["the local board (no person)", { mode: "local_trusted" }],
      ];
      for (const [label, auth, companyId] of cases) {
        expect((await action("browser.live.status", auth, {}, companyId)).status, label).toBe(502);
      }
      expect(statusCalls).toBe(0);
    });
  });

  describe("GET /browser/live (WebSocket)", () => {
    it("a signed-in owner redeems a ticket once: the daemon gets one signed view stream for that person", async () => {
      const ticket = await ticketFor(session(owner));
      expect(await upgrade({ ...session(owner), ticket })).toEqual({ status: 101 });
      expect(streams).toHaveLength(1);
      expect(streams[0]!.cookie).toBeUndefined();
      const [body, signature] = String(streams[0]![PLUGIN_LOCAL_WS_SIGNATURE_HEADER]).split(".");
      expect(verify(null, Buffer.from(body!), createPublicKey(pluginLocalWsPublicKey().publicKey), Buffer.from(signature!, "base64url"))).toBe(true);
      expect(JSON.parse(Buffer.from(body!, "base64url").toString())).toMatchObject({ pluginKey: PLUGIN_KEY, socket: socketPath, path: "/stream?mode=view", userId: owner });
      const activity = harness.dbExecutes.filter((q) => q.sql.includes(".activity") && JSON.stringify(q.params).includes("browser_live"));
      expect(activity.at(-1)!.params).toEqual(expect.arrayContaining([id.owner, "browser_live", `Watch live started by user ${owner}`]));
      expect(JSON.stringify(harness.dbExecutes)).not.toContain(ticket);
      // Used.
      const again = await upgrade({ ...session(owner), ticket });
      expect(again.status).toBe(403);
      expect(streams).toHaveLength(1);
    });

    it("every refusal that reaches the worker is byte-equal to the unknown-ticket answer, and opens no stream", async () => {
      const unknown = await upgrade({ ...session(owner), ticket: "x".repeat(43) });
      expect(unknown).toEqual({ status: 403, type: expect.stringContaining("application/json"), text: JSON.stringify({ error: "Plugin connection unavailable" }) });
      const cases: Array<[string, () => Promise<Parameters<typeof upgrade>[0]>]> = [
        ["no ticket", async () => session(owner)],
        ["a used ticket", async () => {
          const ticket = await ticketFor(session(owner));
          expect((await upgrade({ ...session(owner), ticket })).status).toBe(101);
          return { ...session(owner), ticket };
        }],
        ["another user's ticket", async () => ({ ...session(owner), ticket: await ticketFor(session(admin)) })],
        ["a member who is not admin, with the owner's ticket", async () => ({ ...session(member), ticket: await ticketFor(session(owner)) })],
        ["another company's owner, in that company", async () => ({ ...session(otherOwner), companyId: id.other, ticket: await ticketFor(session(owner)) })],
        ["the local board (no person)", async () => ({ mode: "local_trusted", ticket: await ticketFor(session(owner)) })],
        ["setting off", async () => {
          const ticket = await ticketFor(session(owner));
          harness.setConfig({ browserLive: "off" });
          return { ...session(owner), ticket };
        }],
        ["setting read throws", async () => {
          const ticket = await ticketFor(session(owner));
          vi.spyOn(harness.ctx.config, "get").mockRejectedValue(new Error("host down"));
          return { ...session(owner), ticket };
        }],
        ["an expired ticket", async () => {
          const ticket = await ticketFor(session(owner));
          vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31_000 });
          return { ...session(owner), ticket };
        }],
      ];
      for (const [label, make] of cases) {
        harness.setConfig({ browserLive: "view" });
        const input = await make();
        const before = streams.length;
        expect(await upgrade(input), label).toEqual(unknown);
        expect(streams.length, label).toBe(before);
        vi.restoreAllMocks();
        vi.useRealTimers();
      }
    });

    it("an agent key and a run token never reach the worker (core: board route)", async () => {
      const ticket = await ticketFor(session(owner));
      workerManager.call.mockClear();
      for (const [label, authorization] of [["agent key", await bearer("agent", owner)], ["run token", runToken()]] as const) {
        expect((await upgrade({ headers: { Authorization: authorization }, ticket })).status, label).toBe(403);
      }
      expect(workerManager.call).not.toHaveBeenCalled();
      expect(streams).toHaveLength(0);
    });

    it("a board key gets no stream: its ticket passes the worker but core refuses a local target without a session (S1)", async () => {
      const auth = { headers: { Authorization: await bearer("board", owner) } };
      const ticket = await ticketFor(auth);
      expect(await upgrade({ ...auth, ticket })).toEqual({ status: 502, type: expect.stringContaining("application/json"), text: JSON.stringify({ error: "Plugin connection unavailable" }) });
      expect(streams).toHaveLength(0);
    });
  });
  describe("take over (S4): control stream, Done and Stop", () => {
    const IDENTITY = "pib:meta";
    const at = new Date().toISOString();
    let n = 0;
    /** A task in the worker's view of the host, with a fresh identifier. */
    function task(over: Record<string, unknown> = {}) {
      n += 1;
      const row = { id: randomUUID(), identifier: `PAR-${9000 + n}`, companyId: id.owner!, title: `Task ${n}`, status: "blocked", assigneeAgentId: id.agent!, createdAt: at, updatedAt: at, ...over };
      harness.seed({ issues: [row as never] });
      return row as typeof row & { identifier: string };
    }
    const wait = (...identifiers: string[]) => identifiers.map((issue, i) => ({ identity: IDENTITY, issue, reason: "session_expired", at: `2026-11-26T10:0${i}:00.000Z` }));
    const spies = () => ({ comments: vi.spyOn(harness.ctx.issues, "createComment"), wakes: vi.spyOn(harness.ctx.issues, "requestWakeup") });

    it("a signed-in owner's control ticket at takeover opens one signed control stream for that identity", async () => {
      harness.setConfig({ browserLive: "takeover" });
      const res = await action("browser.live.ticket", session(owner), { mode: "control", identity: IDENTITY });
      expect(res.status).toBe(200);
      expect(await upgrade({ ...session(owner), ticket: String(res.body.data!.ticket) })).toEqual({ status: 101 });
      const [body] = String(streams[0]![PLUGIN_LOCAL_WS_SIGNATURE_HEADER]).split(".");
      expect(JSON.parse(Buffer.from(body!, "base64url").toString())).toMatchObject({ path: `/stream?mode=control&identity=${IDENTITY}`, userId: owner });
      // No lease call: the stream is the start.
      expect(takeover.calls).toEqual([]);
    });

    it("refuses a control ticket at view and at off", async () => {
      for (const setting of ["view", "off"]) {
        harness.setConfig({ browserLive: setting });
        expect((await action("browser.live.ticket", session(owner), { mode: "control", identity: IDENTITY })).status, setting).toBe(502);
      }
    });

    it("Done with the check ok wakes exactly the waiting tasks that pass; another company's, a blocked-by-open, a done task are untouched", async () => {
      const woken = [task(), task({ status: "in_progress" })];
      const blocker = task({ status: "todo", assigneeAgentId: null });
      const untouched = [task({ status: "done" }), task({ blockedBy: [{ id: blocker.id }] }), task({ companyId: id.other!, identifier: `CLI-${n}` })];
      takeover.waiting = wait(...[...woken, ...untouched].map((t) => t.identifier));
      const { comments, wakes } = spies();
      const res = await action("browser.takeover.done", session(admin), { identity: IDENTITY });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data).toMatchObject({ ok: true, woken: woken.map((t) => t.identifier) });
      expect(wakes.mock.calls.map((c) => c[0])).toEqual(woken.map((t) => t.id));
      expect(wakes.mock.calls.every((c) => c[2]?.reason === "browser_session_restored")).toBe(true);
      expect(comments.mock.calls.map((c) => [c[0], c[1]])).toEqual(woken.map((t) => [t.id, `Browser login for ${IDENTITY} works again.`]));
      expect(takeover.calls).toEqual(["/release", "/waiting/clear"]);
      expect(takeover.waiting).toEqual([]);
    });

    it("Done with the check failed wakes nothing", async () => {
      const t = task();
      takeover.waiting = wait(t.identifier);
      takeover.release = { ok: false, reason: "session_expired" };
      const { comments, wakes } = spies();
      const res = await action("browser.takeover.done", session(owner), { identity: IDENTITY });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ ok: false, woken: [] });
      expect(comments).not.toHaveBeenCalled();
      expect(wakes).not.toHaveBeenCalled();
      expect(takeover.waiting).toHaveLength(1);
    });

    it("a double submit (owner and admin at once) gives one comment and one wake per task", async () => {
      const tasks = [task(), task()];
      takeover.waiting = wait(...tasks.map((t) => t.identifier));
      const { comments, wakes } = spies();
      const [a, b] = await Promise.all([
        action("browser.takeover.done", session(owner), { identity: IDENTITY }),
        action("browser.takeover.done", session(admin), { identity: IDENTITY }),
      ]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(comments).toHaveBeenCalledTimes(2);
      expect(wakes.mock.calls.map((c) => c[0]).sort()).toEqual(tasks.map((t) => t.id).sort());
    });

    it("done and stop work at off; stop wakes nothing", async () => {
      harness.setConfig({ browserLive: "off" });
      const t = task();
      takeover.waiting = wait(t.identifier);
      const { wakes } = spies();
      const stop = await action("browser.takeover.stop", session(owner), { identity: IDENTITY });
      expect(stop.status).toBe(200);
      expect(wakes).not.toHaveBeenCalled();
      const done = await action("browser.takeover.done", session(owner), { identity: IDENTITY });
      expect(done.status).toBe(200);
      expect(done.body.data).toMatchObject({ ok: true, woken: [t.identifier] });
    });

    it("refuses a member, another company's owner, an agent key and a run token acting for the owner, and the local board; the daemon is never called", async () => {
      const t = task();
      takeover.waiting = wait(t.identifier);
      const { wakes } = spies();
      const cases: Array<[string, Auth, string?]> = [
        ["a member who is not admin", session(member)],
        ["another company's owner, in that company", session(otherOwner), id.other],
        ["an agent key acting for the owner", { headers: { Authorization: await bearer("agent", owner) } }],
        ["a run token acting for the owner", { headers: { Authorization: runToken() } }],
        ["the local board (no person)", { mode: "local_trusted" }],
      ];
      for (const key of ["browser.takeover.done", "browser.takeover.stop", "browser.takeover.waiting"]) {
        for (const [label, auth, companyId] of cases) {
          expect((await action(key, auth, { identity: IDENTITY }, companyId)).status, `${key}: ${label}`).toBe(502);
        }
      }
      expect(takeover.calls).toEqual([]);
      expect(wakes).not.toHaveBeenCalled();
    });
  });
  describe("browser.live.task and the browser.live.tab-visible data route (PAR-16238 T2)", () => {
    const issueId = () => harness.ctx.issues.list({ companyId: id.owner! }).then((rows) => rows.find((r) => r.identifier === TASK_IDENTIFIER)!.id);

    /** POST /api/plugins/:id/bridge/data, as the plugin UI's usePluginData calls it. */
    async function tabVisible(auth: Auth, params: Record<string, unknown>, companyId = id.owner!) {
      const res = await fetch(`${servers[auth.mode ?? "authenticated"].base}/api/plugins/${id.plugin}/bridge/data`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, ...(auth.headers ?? {}) },
        body: JSON.stringify({ key: "browser.live.tab-visible", companyId, params }),
      });
      return { status: res.status, body: await res.json() as { data?: unknown } };
    }

    it("browser.live.task: a signed-in owner or admin gets the state for the task; no user id, ticket or path in it", async () => {
      const params = { issueId: await issueId() };
      for (const user of [owner, admin]) {
        const res = await action("browser.live.task", session(user), params);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.data).toEqual({
          visible: true, setting: "view", waiting: [], lease: null,
          sessions: [{ agentId: id.agent, identity: "pib:meta" }],
        });
        expect(JSON.stringify(res.body)).not.toMatch(new RegExp(`${user}|ticket|\\.sock|/run/`));
      }
    });

    it("browser.live.task: a member, another company's owner, an agent key, a run token and the local board get a refusal and no data", async () => {
      const params = { issueId: await issueId() };
      const cases: Array<[string, Auth, string?]> = [
        ["a member who is not admin", session(member)],
        ["another company's owner, in that company", session(otherOwner), id.other],
        ["an agent key acting for the owner", { headers: { Authorization: await bearer("agent", owner) } }],
        ["a run token acting for the owner", { headers: { Authorization: runToken() } }],
        ["the local board (no person)", { mode: "local_trusted" }],
      ];
      for (const [label, auth, companyId] of cases) {
        const res = await action("browser.live.task", auth, params, companyId);
        expect(res.status, label).toBe(502);
        expect(res.body.data, label).toBeUndefined();
      }
    });

    it("browser.live.task at off answers hidden and empty", async () => {
      harness.setConfig({ browserLive: "off" });
      const res = await action("browser.live.task", session(owner), { issueId: await issueId() });
      expect(res.body.data).toEqual({ visible: false, setting: "off", sessions: [], waiting: [], lease: null });
    });

    it("the data route: a board admin sees the tab, a board member and the local board do not; the answer is {visible} only", async () => {
      const params = { issueId: await issueId() };
      const admin_ = await tabVisible(session(admin), params);
      expect(admin_, JSON.stringify(admin_)).toEqual({ status: 200, body: { data: { visible: true } } });
      expect(await tabVisible(session(owner), params)).toEqual({ status: 200, body: { data: { visible: true } } });
      expect(await tabVisible(session(member), params)).toEqual({ status: 200, body: { data: { visible: false } } });
      expect(await tabVisible({ mode: "local_trusted" }, params)).toEqual({ status: 200, body: { data: { visible: false } } });
    });

    it("the data route refuses an agent key (assertBoardOrgAccess) before the worker", async () => {
      workerManager.call.mockClear();
      const res = await tabVisible({ headers: { Authorization: await bearer("agent", owner) } }, { issueId: await issueId() });
      expect(res.status).toBe(403);
      expect(workerManager.call).not.toHaveBeenCalled();
    });
  });
});
