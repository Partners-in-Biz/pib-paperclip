import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  agentApiKeys,
  agents,
  assets,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
  planningCanvasAgentGrants,
  planningCanvases,
} from "@paperclipai/db";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { assetRoutes } from "../routes/assets.js";
import { planningCanvasFileRoutes } from "../routes/planning-canvas-files.js";
import { planningCanvasGuestRoutes } from "../routes/planning-canvas-guest.js";
import { planningCanvasSessionRoutes } from "../routes/planning-canvas-sessions.js";
import { planningCanvasRoutes } from "../routes/planning-canvases.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { PLANNING_CANVAS_AGENT_GRANTS_ENV } from "../services/planning-canvas-access.js";
import {
  PLANNING_CANVAS_BOARD_STORAGE_MAX_BYTES,
  PLANNING_CANVAS_FILE_MAX_BYTES,
  createPlanningCanvasFile,
  planningCanvasFileKeyPrefix,
  planningCanvasFileType,
} from "../services/planning-canvas-files.js";
import { createStorageService } from "../storage/service.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import type { StorageService } from "../storage/types.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-19767 (plan PAR-14257 D 13a, E, G.1/G.2/G.8; Quinn round PAR-19781).
 * Board files through the real `actorMiddleware`, the member-restriction route
 * guard, the real asset read route and real Postgres. Routes:
 *   /api/companies/:companyId/planning-canvases/:boardId/files
 *   /api/assets/:assetId/content
 *   /api/companies/:companyId/assets/images
 *   /api/canvas-guest/ops
 */

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const png = (size: number) => Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(size - 8, 7)]);
const PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
const EXE = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(200, 0x90)]);

describe("board file type check (unit)", () => {
  it("accepts allowed types only when the bytes match", () => {
    expect(planningCanvasFileType("image/png", PNG)).toBe("image/png");
    expect(planningCanvasFileType("image/jpg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe("image/jpeg");
    expect(planningCanvasFileType("image/gif", Buffer.from("GIF89a....."))).toBe("image/gif");
    expect(planningCanvasFileType("image/webp", Buffer.from("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(planningCanvasFileType("application/pdf", PDF)).toBe("application/pdf");
    expect(planningCanvasFileType("text/csv; charset=utf-8", Buffer.from("a,b\n1,2\n"))).toBe("text/csv");
    expect(planningCanvasFileType("application/vnd.openxmlformats-officedocument.wordprocessingml.document", Buffer.from("PK\x03\x04rest", "latin1")))
      .toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  });

  it("refuses HTML, SVG, a mislabelled exe, binary text and anything off the list", () => {
    expect(planningCanvasFileType("text/html", Buffer.from("<html></html>"))).toBeNull();
    expect(planningCanvasFileType("image/svg+xml", Buffer.from("<svg/>"))).toBeNull();
    expect(planningCanvasFileType("image/png", EXE)).toBeNull();
    expect(planningCanvasFileType("application/pdf", PNG)).toBeNull();
    expect(planningCanvasFileType("application/msword", EXE)).toBeNull();
    expect(planningCanvasFileType("text/plain", Buffer.from([0x41, 0x00, 0x42]))).toBeNull();
    expect(planningCanvasFileType("text/plain", Buffer.from("  <!DOCTYPE html><script>x</script>"))).toBeNull();
    expect(planningCanvasFileType("application/octet-stream", PNG)).toBeNull();
    expect(planningCanvasFileType("image/png", Buffer.alloc(0))).toBeNull();
  });
});

const support = await getEmbeddedPostgresTestSupport();
const JWT_SECRET = "planning-canvas-files-routes";

beforeEach(() => {
  vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", JWT_SECRET);
  vi.stubEnv(PLANNING_CANVAS_AGENT_GRANTS_ENV, "on");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

// Acceptance runs on real Postgres: where embedded Postgres is unsupported this suite fails, it never skips.
describe("planning canvas board files on real Postgres (PAR-19767)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  let storageDir = "";
  let storage: StorageService;

  const OWNER_A = `owner-a-${randomUUID()}`;
  const OWNER_B = `owner-b-${randomUUID()}`;
  const RESTRICTED = `restricted-${randomUUID()}`;
  const OTHER = `other-${randomUUID()}`;
  let Y = "", X = "", agentY = "", agentX = "";

  type Headers = Record<string, string>;
  const session = (userId: string): Headers => ({ "x-test-session": userId, origin: "http://localhost" });
  /** A run JWT for a stored run (activity rows reference the run). */
  async function runJwt(agentId: string, companyId: string, person: string | null): Promise<Headers> {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running", responsibleUserId: person });
    return { authorization: `Bearer ${createLocalAgentJwt(agentId, companyId, "process", runId, person)}` };
  }
  async function agentKey(person: string, runId?: string): Promise<Headers> {
    const token = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({
      companyId: Y, agentId: agentY, responsibleUserId: person, name: "test",
      keyHash: createHash("sha256").update(token).digest("hex"),
    });
    return { authorization: `Bearer ${token}`, ...(runId ? { "x-paperclip-run-id": runId } : {}) };
  }

  async function makeBoard(values: Partial<typeof planningCanvases.$inferInsert> = {}) {
    const [row] = await db.insert(planningCanvases)
      .values({ companyId: Y, userId: OWNER_A, title: `Board ${randomUUID().slice(0, 6)}`, ...values })
      .returning();
    return row!;
  }
  async function grant(board: { id: string; companyId: string }, grantedBy: string) {
    const [issue] = await db.insert(issues)
      .values({ companyId: board.companyId, title: "Grant", status: "todo", createdByUserId: grantedBy, responsibleUserId: grantedBy })
      .returning();
    await db.insert(planningCanvasAgentGrants).values({
      companyId: board.companyId, boardId: board.id, agentId: agentY, issueId: issue!.id, grantedByUserId: grantedBy, source: "handoff",
    });
  }
  function upload(board: { id: string; companyId: string }, headers: Headers, body: Buffer, type = "image/png", name = "pic.png", companyId = board.companyId) {
    return request(app)
      .post(`/api/companies/${companyId}/planning-canvases/${board.id}/files`)
      .set(headers)
      .attach("file", body, { filename: name, contentType: type });
  }
  const read = (assetId: string, headers: Headers) => request(app).get(`/api/assets/${assetId}/content`).set(headers);
  /** Objects on disk under the board's namespace. */
  function storedObjects(board: { id: string; companyId: string }): string[] {
    const dir = path.join(storageDir, planningCanvasFileKeyPrefix(board.companyId, board.id));
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
  }
  async function assetRows(board: { id: string; companyId: string }) {
    const rows = await db.select().from(assets).where(eq(assets.companyId, board.companyId));
    return rows.filter((row) => row.objectKey.startsWith(planningCanvasFileKeyPrefix(board.companyId, board.id)));
  }
  /** Fills the board's quota with a row that has no object (the sum reads rows only). */
  async function fill(board: { id: string; companyId: string }, bytes: number) {
    await db.insert(assets).values({
      companyId: board.companyId, provider: "local_disk", contentType: "image/png", byteSize: bytes, sha256: "0".repeat(64),
      objectKey: `${planningCanvasFileKeyPrefix(board.companyId, board.id)}filler-${randomUUID()}.png`,
    });
  }

  beforeAll(async () => {
    if (!support.supported) throw new Error(`Embedded Postgres is unsupported here: ${support.reason ?? "unknown"}`);
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-planning-canvas-files-");
    db = createDb(tempDb.connectionString);
    storageDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-canvas-files-test-"));
    storage = createStorageService(createLocalDiskStorageProvider(storageDir));

    app = express();
    app.use(express.json());
    app.use("/api/canvas-guest", planningCanvasGuestRoutes(db));
    app.use(actorMiddleware(db, {
      deploymentMode: "authenticated",
      resolveSession: async (req) => {
        const userId = req.header("x-test-session");
        return userId
          ? ({ session: { id: `session-${userId}`, userId }, user: { id: userId, name: userId, email: null } } as never)
          : null;
      },
    }));
    const api = express.Router();
    api.use(memberRestrictionRouteGuard(db));
    api.use(planningCanvasRoutes(db));
    api.use(planningCanvasSessionRoutes(db, storage));
    api.use(planningCanvasFileRoutes(db, storage));
    api.use(assetRoutes(db, storage));
    app.use("/api", api);
    app.use(errorHandler);

    const [y, x] = await db.insert(companies).values([
      { name: "Y", issuePrefix: `Y${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" },
      { name: "X", issuePrefix: `X${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" },
    ]).returning();
    Y = y!.id;
    X = x!.id;
    const now = new Date();
    await db.insert(authUsers).values([OWNER_A, OWNER_B, RESTRICTED, OTHER].map((id) => ({
      id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now,
    })));
    await db.insert(companyMemberships).values([
      { companyId: Y, principalType: "user", principalId: OWNER_A, status: "active", membershipRole: "operator" },
      { companyId: Y, principalType: "user", principalId: OWNER_B, status: "active", membershipRole: "operator" },
      { companyId: Y, principalType: "user", principalId: RESTRICTED, status: "active", membershipRole: "operator", restricted: true },
      { companyId: X, principalType: "user", principalId: OTHER, status: "active", membershipRole: "owner" },
    ]);
    const [a, b] = await db.insert(agents).values([
      { companyId: Y, name: "Agent Y", role: "engineer", adapterType: "process", status: "idle" },
      { companyId: X, name: "Agent X", role: "engineer", adapterType: "process", status: "idle" },
    ]).returning();
    agentY = a!.id;
    agentX = b!.id;
  }, 120_000);

  afterAll(async () => {
    await tempDb?.cleanup();
    if (storageDir) await rm(storageDir, { recursive: true, force: true }).catch(() => undefined);
  });

  describe("people (G.1, E 13)", () => {
    it("two boards, one person each: a file on A is 404 by id to B's person, and B cannot upload to A", async () => {
      const boardA = await makeBoard({ userId: OWNER_A });
      const boardB = await makeBoard({ userId: OWNER_B });
      const up = await upload(boardA, session(OWNER_A), PNG);
      expect(up.status).toBe(201);
      expect(up.body).toMatchObject({ name: "pic.png", mime: "image/png", size: PNG.length, contentPath: `/api/assets/${up.body.assetId}/content` });
      const own = await read(up.body.assetId, session(OWNER_A));
      expect(own.status).toBe(200);
      expect(Buffer.from(own.body as Buffer).equals(PNG)).toBe(true);
      const denied = await read(up.body.assetId, session(OWNER_B));
      expect(denied.status).toBe(404);
      expect((await upload(boardA, session(OWNER_B), PNG)).status).toBe(404);
      expect((await upload(boardB, session(OWNER_B), PNG)).status).toBe(201);
      expect(await assetRows(boardA)).toHaveLength(1);
    });

    it("a restricted member with edit uploads and reads; without access he gets 404 on upload and read", async () => {
      const own = await makeBoard({ userId: RESTRICTED });
      const up = await upload(own, session(RESTRICTED), PDF, "application/pdf", "notes.pdf");
      expect(up.status).toBe(201);
      expect((await read(up.body.assetId, session(RESTRICTED))).status).toBe(200);

      const other = await makeBoard({ scope: "company", memberAccess: "edit" });
      const before = storedObjects(other).length;
      const refused = await upload(other, session(RESTRICTED), PNG);
      expect(refused.status).toBe(404);
      expect(refused.body).toEqual({ error: "Planning canvas board not found" });
      expect(storedObjects(other)).toHaveLength(before);
      const file = await upload(other, session(OWNER_A), PNG);
      expect(file.status).toBe(201);
      expect((await read(file.body.assetId, session(RESTRICTED))).status).toBe(404);
    });

    it("view access cannot upload; another company's member and an unknown board get 404; nothing is stored", async () => {
      const viewOnly = await makeBoard({ scope: "company", memberAccess: "view" });
      expect((await upload(viewOnly, session(OWNER_B), PNG)).status).toBe(403);
      expect((await upload(viewOnly, session(OTHER), PNG, "image/png", "p.png", X)).status).toBe(404);
      expect((await upload({ id: randomUUID(), companyId: Y }, session(OWNER_A), PNG)).status).toBe(404);
      expect(storedObjects(viewOnly)).toEqual([]);
      const file = await upload(viewOnly, session(OWNER_A), PNG);
      expect(file.status).toBe(201);
      expect((await read(file.body.assetId, session(OWNER_B))).status).toBe(200);
      expect((await read(file.body.assetId, session(OTHER))).status).toBe(404);
    });

    it("an archived board answers 409 and stores nothing", async () => {
      const board = await makeBoard({ archivedAt: new Date() });
      expect((await upload(board, session(OWNER_A), PNG)).status).toBe(409);
      expect(storedObjects(board)).toEqual([]);
    });

    it("a file whose board is gone is unreadable (orphan, code check 5)", async () => {
      const board = await makeBoard({});
      const up = await upload(board, session(OWNER_A), PNG);
      expect(up.status).toBe(201);
      await db.delete(planningCanvases).where(eq(planningCanvases.id, board.id));
      expect((await read(up.body.assetId, session(OWNER_A))).status).toBe(404);
    });
  });

  describe("agents (G.1 cells, real middleware with a run JWT or an agent key)", () => {
    it("a run for the owner with a grant uploads and reads; no grant row gives 404", async () => {
      const board = await makeBoard({ userId: OWNER_A });
      expect((await upload(board, await runJwt(agentY, Y, OWNER_A), PNG)).status).toBe(404);
      expect(storedObjects(board)).toEqual([]);
      await grant(board, OWNER_A);
      const up = await upload(board, await runJwt(agentY, Y, OWNER_A), PNG);
      expect(up.status).toBe(201);
      expect((await read(up.body.assetId, await runJwt(agentY, Y, OWNER_A))).status).toBe(200);
      const [row] = await db.select().from(assets).where(eq(assets.id, up.body.assetId));
      expect(row).toMatchObject({ createdByAgentId: agentY, createdByUserId: OWNER_A });
    });

    it("a run with no person, a key with no run id for another person, and another company's agent get 404", async () => {
      const board = await makeBoard({ userId: OWNER_A });
      await grant(board, OWNER_A);
      const file = await upload(board, session(OWNER_A), PNG);
      expect(file.status).toBe(201);
      const callers: Array<[string, Headers, string]> = [
        ["run with no person", await runJwt(agentY, Y, null), Y],
        ["key with no run id, for another person", await agentKey(OWNER_B), Y],
        ["agent of another company, under the board's company", await runJwt(agentX, X, null), Y],
        ["agent of another company, under its own company", await runJwt(agentX, X, null), X],
      ];
      for (const [label, headers, companyId] of callers) {
        const res = await upload(board, headers, PNG, "image/png", "p.png", companyId);
        expect({ label, status: res.status }).toEqual({ label, status: 404 });
        expect({ label, status: (await read(file.body.assetId, headers)).status }).toEqual({ label, status: 404 });
      }
      expect(await assetRows(board)).toHaveLength(1);
    });

    it("a caller-chosen run id does not lend another person's reach", async () => {
      const board = await makeBoard({ userId: OWNER_A });
      await grant(board, OWNER_A);
      const ownersRun = randomUUID();
      await db.insert(heartbeatRuns).values({ id: ownersRun, companyId: Y, agentId: agentY, status: "running", responsibleUserId: OWNER_A });
      const res = await upload(board, await agentKey(OWNER_B, ownersRun), PNG);
      // The middleware refuses a key naming a run of another person (rule group H, 422).
      expect([401, 403, 404, 422]).toContain(res.status);
      expect(storedObjects(board)).toEqual([]);
      // Positive control: the owner's own key with no run header reaches the granted board.
      expect((await upload(board, await agentKey(OWNER_A), PNG)).status).toBe(201);
    });
  });

  describe("types and caps (E 12, G.8)", () => {
    it("422 for HTML, SVG and an exe labelled image/png; nothing is stored", async () => {
      const board = await makeBoard({});
      for (const [body, type, name] of [
        [Buffer.from("<html><script>alert(1)</script></html>"), "text/html", "x.html"],
        [Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"/>"), "image/svg+xml", "x.svg"],
        [EXE, "image/png", "x.png"],
      ] as const) {
        const res = await upload(board, session(OWNER_A), body, type, name);
        expect({ name, status: res.status }).toEqual({ name, status: 422 });
      }
      expect(storedObjects(board)).toEqual([]);
      expect(await assetRows(board)).toEqual([]);
    });

    it("10 MB passes, 10 MB + 1 byte is 413 canvas_file_too_large", async () => {
      const board = await makeBoard({});
      expect((await upload(board, session(OWNER_A), png(PLANNING_CANVAS_FILE_MAX_BYTES))).status).toBe(201);
      const over = await upload(board, session(OWNER_A), png(PLANNING_CANVAS_FILE_MAX_BYTES + 1));
      expect(over.status).toBe(413);
      expect(over.body.details).toMatchObject({ code: "canvas_file_too_large" });
      expect(await assetRows(board)).toHaveLength(1);
    }, 30_000);

    it("a full board is 413 canvas_board_storage_full and stores nothing", async () => {
      const board = await makeBoard({});
      await fill(board, PLANNING_CANVAS_BOARD_STORAGE_MAX_BYTES - 10);
      const res = await upload(board, session(OWNER_A), PNG);
      expect(res.status).toBe(413);
      expect(res.body.details).toMatchObject({ code: "canvas_board_storage_full" });
      expect(storedObjects(board)).toEqual([]);
    });

    it("of two parallel uploads at the edge, exactly one passes and one object is left", async () => {
      const board = await makeBoard({});
      await fill(board, PLANNING_CANVAS_BOARD_STORAGE_MAX_BYTES - PNG.length - 10);
      const results = await Promise.all([upload(board, session(OWNER_A), PNG), upload(board, session(OWNER_A), PNG)]);
      expect(results.map((res) => res.status).sort()).toEqual([201, 413]);
      expect(storedObjects(board)).toHaveLength(1);
      expect((await assetRows(board)).filter((row) => !row.objectKey.includes("filler-"))).toHaveLength(1);
    });

    it("a refusal under the board lock deletes the object it stored (Quinn 4)", async () => {
      const board = await makeBoard({});
      // A racing upload commits between the pre-check and the lock.
      const racing: StorageService = {
        ...storage,
        putFile: async (input) => {
          const stored = await storage.putFile(input);
          await fill(board, PLANNING_CANVAS_BOARD_STORAGE_MAX_BYTES);
          return stored;
        },
      };
      await expect(createPlanningCanvasFile(db, racing, {
        board, originalFilename: "p.png", contentType: "image/png", body: PNG, createdByAgentId: null, createdByUserId: OWNER_A,
      })).rejects.toMatchObject({ status: 413, details: { code: "canvas_board_storage_full" } });
      expect(storedObjects(board)).toEqual([]);
    });
  });

  describe("general asset route refuses board namespaces (Quinn 1)", () => {
    it("422 for planning-canvas and canvas-recordings namespaces, for every caller; other namespaces still work", async () => {
      const board = await makeBoard({});
      for (const namespace of [`planning-canvas/${board.id}`, "planning-canvas", `planning-canvas/${board.id}/nested`, `canvas-recordings/${board.id}`]) {
        const res = await request(app).post(`/api/companies/${Y}/assets/images`).set(session(OWNER_A))
          .field("namespace", namespace).attach("file", PNG, { filename: "p.png", contentType: "image/png" });
        expect({ namespace, status: res.status }).toEqual({ namespace, status: 422 });
      }
      expect(storedObjects(board)).toEqual([]);
      expect(existsSync(path.join(storageDir, Y, "assets", "canvas-recordings", board.id))).toBe(false);
      // The board chat composer's namespace is a different segment and stays open.
      const chat = await request(app).post(`/api/companies/${Y}/assets/images`).set(session(OWNER_A))
        .field("namespace", "planning-canvas-chat").attach("file", PNG, { filename: "p.png", contentType: "image/png" });
      expect(chat.status).toBe(201);
    });
  });

  describe("ops check file assetIds (Quinn 2) and guests (Quinn 6, 7)", () => {
    const fileNode = (key: string, assetId: string) => ({
      itemType: "node", key, kind: "file", x: 0, y: 0, width: 240, height: 160, zIndex: 1, color: "slate", title: "", content: "",
      data: { assetId, name: "pic.png", mime: "image/png", size: PNG.length },
    });
    const ops = (board: { id: string; companyId: string }, headers: Headers, body: unknown) =>
      request(app).post(`/api/companies/${board.companyId}/planning-canvases/${board.id}/ops`).set(headers).send(body as object);
    const reasons = (res: request.Response) => (res.body.results as Array<{ status: string; reason?: string }>).map((r) => r.reason ?? r.status);

    it("add and update refuse an assetId that is not a file of this board", async () => {
      const board = await makeBoard({ scope: "company", memberAccess: "edit" });
      const otherBoard = await makeBoard({});
      const own = (await upload(board, session(OWNER_A), PNG)).body.assetId as string;
      const foreign = (await upload(otherBoard, session(OWNER_A), PNG)).body.assetId as string;
      const general = (await request(app).post(`/api/companies/${Y}/assets/images`).set(session(OWNER_A))
        .attach("file", PNG, { filename: "p.png", contentType: "image/png" })).body.assetId as string;

      const added = await ops(board, session(OWNER_A), { ops: [
        { op: "add", item: fileNode("f-own", own) },
        { op: "add", item: fileNode("f-foreign", foreign) },
        { op: "add", item: fileNode("f-general", general) },
        { op: "add", item: fileNode("f-unknown", randomUUID()) },
        { op: "add", item: { itemType: "node", key: "t1", kind: "text", x: 0, y: 0, width: 200, height: 80, zIndex: 2, color: "slate", title: "", content: "hi" } },
      ] });
      expect(added.status).toBe(200);
      expect(reasons(added)).toEqual(["applied", "file_asset_not_allowed", "file_asset_not_allowed", "file_asset_not_allowed", "applied"]);

      const swapped = await ops(board, session(OWNER_A), { ops: [
        { op: "update", key: "f-own", baseVersion: 1, set: { data: { assetId: foreign, name: "x", mime: "image/png", size: 1 } } },
        { op: "update", key: "t1", baseVersion: 1, set: { kind: "file", content: "", data: { assetId: foreign, name: "x", mime: "image/png", size: 1 } } },
        { op: "update", key: "f-own", baseVersion: 1, set: { title: "Renamed" } },
      ] });
      expect(reasons(swapped)).toEqual(["file_asset_not_allowed", "file_asset_not_allowed", "applied"]);
    });

    it("a guest edit invite cannot add a file node or change its assetId, and reads it fully redacted", async () => {
      const board = await makeBoard({ scope: "company", memberAccess: "edit" });
      const own = (await upload(board, session(OWNER_A), PNG)).body.assetId as string;
      expect(reasons(await ops(board, session(OWNER_A), { ops: [{ op: "add", item: fileNode("f1", own) }] }))).toEqual(["applied"]);
      const link = await request(app).post(`/api/companies/${Y}/planning-canvases/${board.id}/invite-links`).set(session(OWNER_A))
        .send({ label: "Client", access: "edit", allowVoice: false, expiresInHours: 24 });
      expect(link.status).toBe(201);
      const joined = await request(app).post(`/api/canvas-guest/invites/${link.body.token}/join`).send({ name: "Guest", email: "guest@example.test" });
      expect(joined.status).toBe(201);
      const guest = { authorization: `Bearer ${joined.body.guestToken}` };

      const add = await request(app).post("/api/canvas-guest/ops").set(guest).send({ ops: [{ op: "add", item: fileNode("g1", own) }] });
      expect(add.status).toBe(403);
      expect(add.body.details).toMatchObject({ code: "PLANNING_CANVAS_PARTNER_OP_REFUSED" });
      const swap = await request(app).post("/api/canvas-guest/ops").set(guest)
        .send({ ops: [{ op: "update", key: "f1", baseVersion: 1, set: { data: { assetId: randomUUID(), name: "x", mime: "image/png", size: 1 } } }] });
      expect(swap.status).toBe(403);

      const boardRead = await request(app).get("/api/canvas-guest/board").set(guest);
      expect(boardRead.status).toBe(200);
      const node = (boardRead.body.items as Array<{ key: string; data: Record<string, unknown> }>).find((item) => item.key === "f1");
      expect(node?.data.data).toEqual({ redacted: true });
      expect(boardRead.text).not.toContain(own);
      expect(boardRead.text).not.toContain("pic.png");
    });
  });
});
