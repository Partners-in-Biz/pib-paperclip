import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentApiKeys,
  agents,
  assets,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueAttachments,
  issueComments,
  issues,
  plugins,
  toolGatewaySessions,
  toolPolicies,
} from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { createHostClientHandlers, type WorkerHostCallContext } from "@paperclipai/plugin-sdk";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { pluginRoutes } from "../routes/plugins.js";
import { toolGatewayRoutes } from "../routes/tool-gateway.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { pluginToolGate } from "../services/member-restriction/tool-gate.js";
import { createPluginToolDispatcher } from "../services/plugin-tool-dispatcher.js";
import { createPluginWorkerHandle, type PluginWorkerHandle, type PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import * as storageModule from "../storage/index.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-15533 (plan PAR-14910 rev 3, T1): plugin `issues.get` returns a private
 * issue only to an opted-in plugin's tool call that the host proved is the run
 * the issue is bound to, for the run's own person, and only when that agent may
 * read it for that person. Part 1 drives the host service with each refusal;
 * part 2 drives the real routes through the auth middleware for each caller
 * shape, with a real worker process answering the tool call.
 *
 * PAR-22444: `issues.listAttachments` and `issues.getAttachmentContent` follow
 * the same rule, so every refusal below is asserted on all three reads.
 */

const support = await getEmbeddedPostgresTestSupport();

describe("plugin run-bound private issue database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => expect(support.supported).toBe(true));
});

const CAPABILITY = "issues.read.run-bound-private";
const JWT_SECRET = "plugin-run-bound-private-issue";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.join(HERE, "fixtures", "plugin-worker-invocation-scope.cjs");
const MIGRATION = path.join(HERE, "..", "..", "..", "packages", "db", "src", "migrations", "0460_tool_gateway_session_run_proven.sql");

function manifest(key: string, capabilities: string[]): PaperclipPluginManifestV1 {
  return {
    id: key, apiVersion: 1, version: "1.0.0", displayName: "Studio fixture", description: "fixture", author: "Paperclip",
    categories: ["automation"], capabilities: capabilities as PaperclipPluginManifestV1["capabilities"],
    entrypoints: { worker: "dist/worker.js" },
    tools: [{ name: "probe", displayName: "Probe", description: "Reads one issue.", parametersSchema: { type: "object" } }],
  } as PaperclipPluginManifestV1;
}

const eventBus = { forPlugin: () => ({ emit: async () => {}, subscribe: () => {} }) } as never;

(support.supported ? describe : describe.skip)("plugin issues.get: run-bound private issue (PAR-15533)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  const id: Record<string, string> = {};
  /** The one attachment of each fixture issue, by issue id. */
  const attachmentOf: Record<string, string> = {};
  const stored = new Map<string, Buffer>();
  const O = `o-${randomUUID()}`;
  const U = `u-${randomUUID()}`;
  const STUDIO = `fixture.studio-${randomUUID().slice(0, 8)}`;
  const STUDIO_MANIFEST = manifest(STUDIO, ["issues.read", "issue.attachments.read", "agent.tools.register", CAPABILITY]);
  const PLAIN_MANIFEST = manifest("fixture.plain", ["issues.read", "agent.tools.register"]);

  async function insertIssue(values: Partial<typeof issues.$inferInsert> & { title: string }) {
    const [row] = await db.insert(issues).values({ companyId: id.company!, status: "todo", priority: "medium", ...values }).returning();
    return row!.id;
  }
  async function insertAttachment(issueId: string) {
    const objectKey = `fixture/${randomUUID()}`;
    const bytes = Buffer.from(`file of ${issueId}`);
    stored.set(objectKey, bytes);
    const [asset] = await db.insert(assets).values({
      companyId: id.company!, provider: "local_disk", objectKey, contentType: "image/png", byteSize: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"), originalFilename: "slide.png",
    }).returning();
    const [row] = await db.insert(issueAttachments).values({ companyId: id.company!, issueId, assetId: asset!.id }).returning();
    attachmentOf[issueId] = row!.id;
  }
  async function insertRun(values: { agentId?: string; companyId?: string; status?: string; person?: string | null; issueId: string }) {
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: values.companyId ?? id.company!, agentId: values.agentId ?? id.agentA!, status: values.status ?? "running",
      invocationSource: "on_demand", responsibleUserId: values.person === undefined ? O : values.person,
      contextSnapshot: { issueId: values.issueId },
    }).returning();
    return run!.id;
  }
  async function insertPlugin(key: string, pluginManifest: PaperclipPluginManifestV1, status: "ready" | "upgrade_pending" = "ready") {
    const [row] = await db.insert(plugins).values({
      pluginKey: key, packageName: key, version: "1.0.0", manifestJson: pluginManifest, status,
    }).returning();
    return row!.id;
  }

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", JWT_SECRET);
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-run-bound-private-issue-");
    db = createDb(tempDb.connectionString);
    const [company] = await db.insert(companies).values({ name: "Run bound", issuePrefix: `R${randomUUID().slice(0, 6).toUpperCase()}` }).returning();
    const [other] = await db.insert(companies).values({ name: "Other", issuePrefix: `S${randomUUID().slice(0, 6).toUpperCase()}` }).returning();
    id.company = company!.id;
    id.otherCompany = other!.id;
    const now = new Date();
    for (const user of [O, U]) {
      await db.insert(authUsers).values({ id: user, name: user, email: `${user}@fixture.invalid`, emailVerified: true, createdAt: now, updatedAt: now });
    }
    await db.insert(companyMemberships).values([
      { companyId: id.company, principalType: "user", principalId: O, status: "active", membershipRole: "owner" },
      { companyId: id.company, principalType: "user", principalId: U, status: "active", membershipRole: "owner" },
      { companyId: id.otherCompany, principalType: "user", principalId: O, status: "active", membershipRole: "owner" },
    ]);
    const [agentA] = await db.insert(agents).values({ companyId: id.company, name: "Cleo", status: "active" }).returning();
    const [agentB] = await db.insert(agents).values({ companyId: id.company, name: "Ben", status: "active" }).returning();
    const [agentX] = await db.insert(agents).values({ companyId: id.otherCompany, name: "Xan", status: "active" }).returning();
    id.agentA = agentA!.id;
    id.agentB = agentB!.id;
    id.agentX = agentX!.id;

    // P: O's private board-chat thread with A. Its parent and child are private work A may read for O.
    id.parent = await insertIssue({ title: "Parent", visibility: "private", assigneeAgentId: id.agentA, responsibleUserId: O });
    id.P = await insertIssue({
      title: "Board chat", visibility: "private", parentId: id.parent, assigneeAgentId: id.agentA, responsibleUserId: O,
      createdByUserId: O, conversationAgentId: id.agentA, conversationUserId: O, conversationState: "active",
    });
    id.child = await insertIssue({ title: "Child", visibility: "private", parentId: id.P, assigneeAgentId: id.agentA, responsibleUserId: O });
    // H: private work of A for O, not a chat (the person half of the intersection).
    id.H = await insertIssue({ title: "Private work", visibility: "private", assigneeAgentId: id.agentA, responsibleUserId: O });
    // BW: private work of B for O (the agent half of the intersection).
    id.BW = await insertIssue({ title: "B's work", visibility: "private", assigneeAgentId: id.agentB, responsibleUserId: O });
    // BC: O's private chat with B.
    id.BC = await insertIssue({
      title: "Chat with B", visibility: "private", assigneeAgentId: id.agentB, responsibleUserId: O,
      conversationAgentId: id.agentB, conversationUserId: O, conversationState: "active",
    });
    id.open = await insertIssue({ title: "Public", visibility: "open" });
    for (const issueId of [id.parent, id.P, id.child, id.H, id.BW, id.BC, id.open]) await insertAttachment(issueId);
    await db.insert(issueComments).values({ id: randomUUID(), companyId: id.company, issueId: id.P, body: "secret thread note" });

    id.R = await insertRun({ issueId: id.P });
    id.studio = await insertPlugin(STUDIO, STUDIO_MANIFEST);
    id.plain = await insertPlugin(`fixture.plain-${randomUUID().slice(0, 8)}`, PLAIN_MANIFEST);
    id.pending = await insertPlugin(`fixture.pending-${randomUUID().slice(0, 8)}`, manifest("fixture.pending", ["issues.read", CAPABILITY]), "upgrade_pending");
  }, 120_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", JWT_SECRET);
    vi.stubEnv("PAPERCLIP_ISSUE_PRIVACY_MODE", "enforce");
    vi.spyOn(storageModule, "getStorageService").mockReturnValue({
      getObject: async (_companyId: string, objectKey: string) => ({ stream: Readable.from([stored.get(objectKey)!]) }),
    } as unknown as ReturnType<typeof storageModule.getStorageService>);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  // -------------------------------------------------------------------------
  // Part 1: the host service, one refusal per guard.
  // -------------------------------------------------------------------------
  describe("host guards of issues.get, listAttachments and getAttachmentContent", () => {
    const studio = (startManifest: PaperclipPluginManifestV1 = STUDIO_MANIFEST) =>
      buildHostServices(db, id.studio!, STUDIO, eventBus, undefined, { manifest: startManifest });
    const proven = (runId: string, overrides: { agentId?: string; person?: string | null; companyId?: string } = {}): WorkerHostCallContext => ({
      invocationScope: {
        companyId: overrides.companyId ?? id.company!,
        ...(overrides.person === null ? {} : { actingPersonId: overrides.person ?? O }),
        toolRun: { agentId: overrides.agentId ?? id.agentA!, runId },
      },
    });
    const get = (issueId: string, context?: WorkerHostCallContext, services = studio()) =>
      services.issues.get({ issueId, companyId: id.company! }, context);
    const list = (issueId: string, context?: WorkerHostCallContext, services = studio()) =>
      services.issues.listAttachments({ issueId, companyId: id.company! }, context);
    const content = (issueId: string, context?: WorkerHostCallContext, services = studio(), maxBytes?: number) =>
      services.issues.getAttachmentContent({ attachmentId: attachmentOf[issueId]!, companyId: id.company!, maxBytes }, context);
    const text = (issueId: string) => Buffer.from(`file of ${issueId}`).toString("base64");
    /** The issue and its file are readable through all three calls. */
    const allowed = async (issueId: string, context?: WorkerHostCallContext, services = studio()) => {
      await expect(get(issueId, context, services), "issues.get").resolves.toMatchObject({ id: issueId });
      await expect(list(issueId, context, services), "issues.listAttachments").resolves.toMatchObject([{ id: attachmentOf[issueId], issueId }]);
      await expect(content(issueId, context, services), "issues.getAttachmentContent").resolves.toMatchObject({
        attachmentId: attachmentOf[issueId], contentBase64: text(issueId),
      });
    };
    /** Each call gives the answer a missing issue or attachment gives. */
    const refused = async (issueId: string, context?: WorkerHostCallContext, services = studio(), label = "") => {
      await expect(get(issueId, context, services), `issues.get ${label}`).resolves.toBeNull();
      await expect(list(issueId, context, services), `issues.listAttachments ${label}`).resolves.toEqual([]);
      await expect(content(issueId, context, services), `issues.getAttachmentContent ${label}`).resolves.toBeNull();
    };

    it("AC1: returns P to a proven call of the run bound to P, for its person", async () => {
      await allowed(id.P!, proven(id.R!));
    });

    it("AC3: without a proven run, P stays null and a public issue is still returned", async () => {
      await refused(id.P!);
      await refused(id.P!, { invocationScope: { companyId: id.company!, actingPersonId: O } });
      await allowed(id.open!);
    });

    it("AC3: issues.list and listComments do not change for a proven call", async () => {
      const services = studio();
      const listed = await services.issues.list({ companyId: id.company! });
      expect(listed.map((issue) => issue.id)).toContain(id.open);
      expect(listed.map((issue) => issue.id)).not.toContain(id.P);
      await expect(services.issues.listComments({ issueId: id.P!, companyId: id.company! })).resolves.toEqual([]);
    });

    it("(d) another private issue A can read but R is not bound to: parent, child or other work", async () => {
      for (const issueId of [id.parent!, id.child!, id.H!]) {
        await refused(issueId, proven(id.R!), undefined, issueId);
      }
    });

    it("(d) naming the bound issue does not open another private issue's attachment", async () => {
      const mixed = { attachmentId: attachmentOf[id.H!], issueId: id.P, companyId: id.company };
      await expect(studio().issues.getAttachmentContent(mixed as never, proven(id.R!))).resolves.toBeNull();
    });

    it("an unreadable attachment over the size cap is null, not a cap error that shows it exists", async () => {
      await expect(content(id.H!, proven(id.R!), studio(), 1)).resolves.toBeNull();
      await expect(content(id.P!, proven(id.R!), studio(), 1)).rejects.toThrow("over the 1-byte cap");
    });

    it("(e) R is queued, succeeded, failed or cancelled", async () => {
      for (const status of ["queued", "succeeded", "failed", "cancelled"]) {
        const runId = await insertRun({ issueId: id.P!, status });
        await refused(id.P!, proven(runId), undefined, status);
      }
    });

    it("(f) R belongs to agent B, or to another company", async () => {
      const runOfB = await insertRun({ issueId: id.P!, agentId: id.agentB! });
      await refused(id.P!, proven(runOfB));
      await refused(id.P!, proven(runOfB, { agentId: id.agentB! }));
      const otherCompanyRun = await insertRun({ issueId: id.P!, agentId: id.agentX!, companyId: id.otherCompany! });
      await refused(id.P!, proven(otherCompanyRun, { agentId: id.agentX! }));
      // A scope of another company than the call's.
      await refused(id.P!, proven(id.R!, { companyId: id.otherCompany! }));
    });

    it("(g) R has no person, or the acting person differs from it", async () => {
      const personless = await insertRun({ issueId: id.P!, person: null });
      await refused(id.P!, proven(personless));
      await refused(id.P!, proven(personless, { person: null }));
      await refused(id.P!, proven(id.R!, { person: U }));
      await refused(id.P!, proven(id.R!, { person: null }));
    });

    it("(h) the run's person cannot read the issue, or its agent cannot (intersection)", async () => {
      // Positive control: A for O reads its private work H.
      const runForO = await insertRun({ issueId: id.H! });
      await allowed(id.H!, proven(runForO));
      // A for U: U cannot read H.
      const runForU = await insertRun({ issueId: id.H!, person: U });
      await refused(id.H!, proven(runForU, { person: U }));
      // A for O on B's private work: O can, A cannot.
      const runOnB = await insertRun({ issueId: id.BW! });
      await refused(id.BW!, proven(runOnB));
    });

    it("(i) P is a chat that A may not read", async () => {
      const runOnChat = await insertRun({ issueId: id.BC! });
      await refused(id.BC!, proven(runOnChat));
    });

    it("(j) a scope with no toolRun (performAction, onEvent) gets null", async () => {
      await refused(id.P!, { invocationScope: { companyId: id.company!, actingPersonId: O } });
    });

    it("(k) a toolRun in the worker's own params is ignored", async () => {
      const forged = { issueId: id.P!, companyId: id.company!, toolRun: { agentId: id.agentA!, runId: id.R! } };
      await expect(studio().issues.get(forged as never)).resolves.toBeNull();
      await expect(studio().issues.get(forged as never, { invocationScope: { companyId: id.company!, actingPersonId: O } })).resolves.toBeNull();
      await expect(studio().issues.listAttachments(forged as never)).resolves.toEqual([]);
      await expect(studio().issues.getAttachmentContent({ ...forged, attachmentId: attachmentOf[id.P!] } as never)).resolves.toBeNull();
    });

    it("(l) a plugin without the approved capability: not declared, upgrade pending, or a stale start manifest", async () => {
      const plain = buildHostServices(db, id.plain!, "fixture.plain", eventBus, undefined, { manifest: PLAIN_MANIFEST });
      await allowed(id.open!, proven(id.R!), plain);
      await refused(id.P!, proven(id.R!), plain);
      const pendingManifest = manifest("fixture.pending", ["issues.read", CAPABILITY]);
      const pending = buildHostServices(db, id.pending!, "fixture.pending", eventBus, undefined, { manifest: pendingManifest });
      await refused(id.P!, proven(id.R!), pending);
      // The worker was started with a manifest that lacks the capability.
      await refused(id.P!, proven(id.R!), studio(manifest(STUDIO, ["issues.read", "agent.tools.register"])));
      // No start manifest at all.
      await refused(id.P!, proven(id.R!), buildHostServices(db, id.studio!, STUDIO, eventBus));
    });

    it("(m) an invalid echoed invocation id gets null", async () => {
      await refused(id.P!, { ...proven(id.R!), invalidInvocationScope: true });
      await refused(id.P!, { invalidInvocationScope: true });
    });
  });

  // -------------------------------------------------------------------------
  // Part 2: the real routes, through the auth middleware, per caller shape.
  // -------------------------------------------------------------------------
  describe("real routes per caller shape", () => {
    const TOOL = `${STUDIO}:probe`;
    let handle: PluginWorkerHandle;
    let app: express.Express;
    let agentKey: string;
    let sessionUser: string | null = null;
    const seen: unknown[] = [];

    const toolInput = (hostMethod = "issues.get") => ({
      mode: "echo", hostMethod, asToolResult: true, requestedCompanyId: id.company,
      nestedParams: hostMethod === "issues.getAttachmentContent"
        ? { companyId: id.company, attachmentId: attachmentOf[id.P!] }
        : { companyId: id.company, issueId: id.P },
    });
    const runJwt = () => `Bearer ${createLocalAgentJwt(id.agentA!, id.company!, "process", id.R!, O)!}`;
    const lastSeen = () => {
      expect(seen).toHaveLength(1);
      return seen[0] as { id?: string } | null;
    };
    const execute = (auth: Record<string, string>, hostMethod?: string) => {
      const req = request(app).post("/api/plugins/tools/execute").send({
        tool: TOOL, parameters: toolInput(hostMethod), runContext: { agentId: id.agentA, runId: id.R, companyId: id.company },
      });
      for (const [name, value] of Object.entries(auth)) req.set(name, value);
      return req;
    };
    const createSession = (auth: Record<string, string>, body: Record<string, unknown> = {}) => {
      const req = request(app).post("/api/tool-gateway/sessions").send(body);
      for (const [name, value] of Object.entries(auth)) req.set(name, value);
      return req;
    };
    const callWithSession = (token: string) => request(app).post("/api/tool-gateway/tools/call")
      .set("x-paperclip-tool-gateway-token", token).send({ tool: TOOL, parameters: toolInput() });
    const sessionRunProven = async (sessionId: string) => {
      const [row] = await db.select({ runProven: toolGatewaySessions.runProven }).from(toolGatewaySessions)
        .where(eq(toolGatewaySessions.id, sessionId));
      return row?.runProven;
    };
    const boardBody = () => ({ companyId: id.company, agentId: id.agentA, runId: id.R });

    beforeAll(async () => {
      const services = buildHostServices(db, id.studio!, STUDIO, eventBus, undefined, { manifest: STUDIO_MANIFEST });
      const handlers = createHostClientHandlers({ pluginId: STUDIO, capabilities: STUDIO_MANIFEST.capabilities, services });
      handle = createPluginWorkerHandle(STUDIO, {
        entrypointPath: WORKER,
        manifest: STUDIO_MANIFEST,
        config: {},
        instanceInfo: { instanceId: "instance-1", hostVersion: "1.0.0" },
        apiVersion: 1,
        hostHandlers: Object.fromEntries((["issues.get", "issues.listAttachments", "issues.getAttachmentContent"] as const).map((method) => [
          method,
          async (params: never, context?: WorkerHostCallContext) => {
            const result = await handlers[method](params, context);
            seen.push(result);
            return result;
          },
        ])) as never,
      });
      await handle.start();
      const workerManager = {
        isRunning: (dbId: string) => dbId === id.studio,
        call: (_dbId: string, method: string, params: unknown, timeoutMs?: number, ...rest: unknown[]) =>
          (handle.call as (...args: unknown[]) => Promise<unknown>)(method, params, timeoutMs, ...rest),
      } as unknown as PluginWorkerManager;
      const toolDispatcher = createPluginToolDispatcher({ workerManager, db, toolGate: pluginToolGate(db) });
      toolDispatcher.registerPluginTools(STUDIO, STUDIO_MANIFEST, id.studio!);
      const toolGateway = createToolGatewayService(db, {
        pluginToolDispatcher: toolDispatcher,
        toolActionSigningSecret: "plugin-run-bound-private-issue",
      });
      await db.insert(toolPolicies).values({
        companyId: id.company!, name: "Allow probe", policyType: "allow", selectors: { toolName: TOOL },
      });
      const keyValue = `pcp_${randomUUID()}`;
      await db.insert(agentApiKeys).values({ companyId: id.company!, agentId: id.agentA!, responsibleUserId: O, name: "key",
        keyHash: createHash("sha256").update(keyValue).digest("hex") });
      agentKey = `Bearer ${keyValue}`;

      app = express();
      app.use(express.json());
      app.use(actorMiddleware(db, {
        deploymentMode: "authenticated",
        resolveSession: async () => sessionUser
          ? { session: { id: `session-${sessionUser}`, userId: sessionUser }, user: { id: sessionUser, name: sessionUser, email: null } } as never
          : null,
      }));
      app.use("/api", pluginRoutes(db, {} as never, undefined, undefined, { toolDispatcher }, undefined, { toolGateway }));
      app.use("/api", toolGatewayRoutes(db, toolGateway));
      app.use(errorHandler);
    }, 60_000);

    afterAll(async () => {
      await handle?.stop().catch(() => undefined);
    });

    beforeEach(() => {
      seen.length = 0;
      sessionUser = null;
    });

    it("AC1: a run JWT session (run_proven) and a run JWT on /plugins/tools/execute both get P", async () => {
      const created = await createSession({ authorization: runJwt() });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      await expect(sessionRunProven(created.body.sessionId)).resolves.toBe(true);
      const called = await callWithSession(created.body.token);
      expect(called.status, JSON.stringify(called.body)).toBe(200);
      expect(lastSeen()).toMatchObject({ id: id.P });

      seen.length = 0;
      const direct = await execute({ authorization: runJwt(), "x-paperclip-run-id": id.R! });
      expect(direct.status, JSON.stringify(direct.body)).toBe(200);
      expect(lastSeen()).toMatchObject({ id: id.P });
    });

    it("PAR-22444: a run JWT reads P's attachments; a long-lived key and a board user of the same run do not", async () => {
      const callers: Array<{ auth: Record<string, string>; user: string | null; reads: boolean }> = [
        { auth: { authorization: runJwt(), "x-paperclip-run-id": id.R! }, user: null, reads: true },
        { auth: { authorization: agentKey, "x-paperclip-run-id": id.R! }, user: null, reads: false },
        { auth: {}, user: O, reads: false },
      ];
      for (const caller of callers) {
        sessionUser = caller.user;
        seen.length = 0;
        const listed = await execute(caller.auth, "issues.listAttachments");
        expect(listed.status, JSON.stringify(listed.body)).toBe(200);
        const read = await execute(caller.auth, "issues.getAttachmentContent");
        expect(read.status, JSON.stringify(read.body)).toBe(200);
        expect(seen).toHaveLength(2);
        if (caller.reads) {
          expect(seen[0]).toMatchObject([{ id: attachmentOf[id.P!] }]);
          expect(seen[1]).toMatchObject({ attachmentId: attachmentOf[id.P!] });
        } else {
          expect(seen).toEqual([[], null]);
        }
      }
    });

    it("(a) a board session user naming R in runContext gets null", async () => {
      sessionUser = O;
      const res = await execute({});
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(lastSeen()).toBeNull();
    });

    it("(b) a long-lived agent key of A, with and without X-Paperclip-Run-Id: R, gets null", async () => {
      for (const headers of <Record<string, string>[]>[{ authorization: agentKey }, { authorization: agentKey, "x-paperclip-run-id": id.R! }]) {
        seen.length = 0;
        const res = await execute(headers);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(lastSeen()).toBeNull();
      }
    });

    it("(c) a session a board user or a long-lived key created for R is not run_proven and gets null", async () => {
      sessionUser = O;
      const byBoard = await createSession({}, boardBody());
      sessionUser = null;
      const byKey = await createSession({ authorization: agentKey }, { runId: id.R });
      const byKeyHeader = await createSession({ authorization: agentKey, "x-paperclip-run-id": id.R! });
      for (const created of [byBoard, byKey, byKeyHeader]) {
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        await expect(sessionRunProven(created.body.sessionId)).resolves.toBe(false);
        seen.length = 0;
        const called = await callWithSession(created.body.token);
        expect(called.status, JSON.stringify(called.body)).toBe(200);
        expect(lastSeen()).toBeNull();
      }
    });
  });

  // AC4: migration 0460 is additive, old rows read false, and its undo reverts cleanly.
  describe("migration 0460_tool_gateway_session_run_proven", () => {
    it("reads false for a row written without the column, and reverts and re-applies cleanly", async () => {
      const sessionId = randomUUID();
      await db.$client.unsafe(`insert into tool_gateway_sessions (id, company_id, agent_id, run_id, token_hash, expires_at)
        values ('${sessionId}', '${id.company}', '${id.agentA}', '${id.R}', 'legacy-${sessionId}', now() + interval '1 hour')`);
      const read = async () => (await db.select({ runProven: toolGatewaySessions.runProven }).from(toolGatewaySessions)
        .where(eq(toolGatewaySessions.id, sessionId)))[0]?.runProven;
      await expect(read()).resolves.toBe(false);
      const sql = readFileSync(MIGRATION, "utf8");
      const undo = /-- Undo: (.+);/.exec(sql)?.[1];
      expect(undo).toBe("ALTER TABLE tool_gateway_sessions DROP COLUMN run_proven");
      await db.$client.unsafe(undo!);
      const columns = async () => (await db.$client.unsafe(`select column_name from information_schema.columns
        where table_name = 'tool_gateway_sessions' and column_name = 'run_proven'`)).length;
      await expect(columns()).resolves.toBe(0);
      await db.$client.unsafe(sql);
      await expect(columns()).resolves.toBe(1);
      await expect(read()).resolves.toBe(false);
    });
  });
});
