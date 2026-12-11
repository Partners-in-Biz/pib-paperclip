import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import request from "supertest";
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authUsers, companies, companyMemberships, createDb, planningCanvases } from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { planningCanvasGuestRoutes } from "../routes/planning-canvas-guest.js";
import { planningCanvasSessionRoutes } from "../routes/planning-canvas-sessions.js";
import { planningCanvasRoutes } from "../routes/planning-canvases.js";
import { setupLiveEventsWebSocketServer } from "../realtime/live-events-ws.js";
import {
  createPlanningCanvasHub,
  parsePlanningCanvasGuestWsPath,
  type PlanningCanvasHub,
} from "../realtime/planning-canvas-ws.js";
import { getPlanningCanvasIceServers } from "../services/planning-canvas-sessions.js";
import { createStorageService } from "../storage/service.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("planning-canvas-sessions unit helpers", () => {
  it("matches the guest websocket path strictly", () => {
    expect(parsePlanningCanvasGuestWsPath("/api/canvas-guest/ws")).toBe(true);
    expect(parsePlanningCanvasGuestWsPath("/api/canvas-guest/ws/extra")).toBe(false);
    expect(parsePlanningCanvasGuestWsPath("/api/companies/123/planning-canvases/456/ws")).toBe(false);
  });

  it("builds ICE server list from defaults, TURN env vars, or JSON override", () => {
    const def = getPlanningCanvasIceServers({});
    expect(def.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(def)).toContain("stun:");

    const withTurn = getPlanningCanvasIceServers({
      PAPERCLIP_TURN_URL: "turn:turn.example.com:3478",
      PAPERCLIP_TURN_USERNAME: "u",
      PAPERCLIP_TURN_CREDENTIAL: "p",
    });
    expect(withTurn).toHaveLength(2);
    expect(withTurn[1]).toEqual({
      urls: "turn:turn.example.com:3478",
      username: "u",
      credential: "p",
    });

    const override = getPlanningCanvasIceServers({
      PAPERCLIP_WEBRTC_ICE_SERVERS_JSON: JSON.stringify([{ urls: "stun:custom.example.com:3478" }]),
    });
    expect(override).toEqual([{ urls: "stun:custom.example.com:3478" }]);
  });
});

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("planning-canvas live sessions integration", () => {
  let pg: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let storageDir: string;
  let server: Server;
  let hub: PlanningCanvasHub;
  let baseUrl: string;
  let wsBase: string;
  let companyId: string;
  let boardId: string;
  const ownerId = `owner-${randomUUID()}`;

  beforeAll(async () => {
    pg = await startEmbeddedPostgresTestDatabase("paperclip-canvas-sessions-");
    db = createDb(pg.connectionString);
    storageDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-canvas-rec-test-"));
    const storage = createStorageService(createLocalDiskStorageProvider(storageDir));

    companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Partners in Biz",
      issuePrefix: "PIB",
      budgetMonthlyCents: 0,
    });
    const now = new Date();
    await db.insert(authUsers).values({
      id: ownerId,
      name: "Peet Stander",
      email: `peet-${randomUUID()}@partnersinbiz.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: ownerId,
      membershipRole: "owner",
      status: "active",
    });
    const [board] = await db
      .insert(planningCanvases)
      .values({
        companyId,
        userId: ownerId,
        title: "Growth Partner Plan",
        description: "",
        scope: "company",
        memberAccess: "edit",
        data: { nodes: [], connectors: [], viewport: { x: 0, y: 0, zoom: 1 } },
      })
      .returning();
    boardId = board!.id;

    const app = express();
    app.use(express.json());
    app.use("/api/canvas-guest", planningCanvasGuestRoutes(db));
    app.use(
      actorMiddleware(db, {
        deploymentMode: "authenticated",
        resolveSession: async (req) => {
          const uid = req.header("x-test-user-id");
          if (!uid) return null;
          return {
            session: { id: `sess-${uid}`, userId: uid },
            user: { id: uid, email: `${uid}@partnersinbiz.test`, name: "Peet Stander" },
          };
        },
      }),
    );
    app.use("/api", planningCanvasRoutes(db));
    app.use("/api", planningCanvasSessionRoutes(db, storage));
    app.use(errorHandler);

    hub = createPlanningCanvasHub(db);
    server = createServer(app);
    setupLiveEventsWebSocketServer(server, db, {
      deploymentMode: "authenticated",
      planningCanvasHub: hub,
      resolveSessionFromHeaders: async (headers) => {
        const raw = headers.get("x-test-user-id");
        if (!raw) return null;
        return {
          session: { id: `sess-${raw}`, userId: raw },
          user: { id: raw, email: `${raw}@partnersinbiz.test`, name: "Peet Stander" },
        };
      },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsBase = `ws://127.0.0.1:${addr.port}`;
  }, 60_000);

  afterAll(async () => {
    hub?.close();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await pg?.cleanup();
    if (storageDir) await rm(storageDir, { recursive: true, force: true }).catch(() => undefined);
  });

  function openWs(url: string, headers: Record<string, string> = {}) {
    return new Promise<{ ws: WebSocket; messages: Array<Record<string, unknown>>; next: (type: string) => Promise<Record<string, unknown>> }>((resolve, reject) => {
      const ws = new WebSocket(url, { headers });
      const messages: Array<Record<string, unknown>> = [];
      const waiters: Array<{ type: string; done: (m: Record<string, unknown>) => void }> = [];
      ws.on("message", (buf) => {
        const msg = JSON.parse(buf.toString()) as Record<string, unknown>;
        messages.push(msg);
        const idx = waiters.findIndex((w) => w.type === msg.type);
        if (idx >= 0) {
          const [w] = waiters.splice(idx, 1);
          w!.done(msg);
        }
      });
      ws.on("open", () =>
        resolve({
          ws,
          messages,
          next: (type: string) => {
            const existing = messages.find((m) => m.type === type);
            if (existing) return Promise.resolve(existing);
            return new Promise((res, rej) => {
              const t = setTimeout(() => rej(new Error(`Timed out waiting for ${type}`)), 5000);
              waiters.push({
                type,
                done: (m) => {
                  clearTimeout(t);
                  res(m);
                },
              });
            });
          },
        }),
      );
      ws.on("error", reject);
    });
  }

  it("supports guest invite join, redaction, WebRTC voice signaling, recording upload, CRM linking, and instant revocation", async () => {
    // 1. Host seeds one public sticky and one internal issue card.
    const seedRes = await request(baseUrl)
      .post(`/api/companies/${companyId}/planning-canvases/${boardId}/ops`)
      .set("x-test-user-id", ownerId)
      .send({
        ops: [
          {
            op: "add",
            item: {
              key: "pub-sticky",
              itemType: "node",
              kind: "sticky",
              x: 10,
              y: 20,
              width: 200,
              height: 120,
              zIndex: 1,
              color: "amber",
              title: "Agenda",
              content: "Discuss Q2 plan",
            },
          },
          {
            op: "add",
            item: {
              key: "secret-issue",
              itemType: "node",
              kind: "issue",
              x: 300,
              y: 20,
              width: 240,
              height: 120,
              zIndex: 2,
              color: "slate",
              title: "INTERNAL SECRET",
              content: "Confidential margin numbers",
              ref: { id: randomUUID() },
            },
          },
        ],
      });
    expect(seedRes.status).toBe(200);

    // 2. Host creates a guest invite link.
    const linkRes = await request(baseUrl)
      .post(`/api/companies/${companyId}/planning-canvases/${boardId}/invite-links`)
      .set("x-test-user-id", ownerId)
      .send({ label: "Client Discovery", access: "edit", allowVoice: true, expiresInHours: 24 });
    expect(linkRes.status).toBe(201);
    const { id: linkId, token, joinPath } = linkRes.body as { id: string; token: string; joinPath: string };
    expect(joinPath).toBe(`/canvas/join/${token}`);

    // 3. Public preview works without auth.
    const previewRes = await request(baseUrl).get(`/api/canvas-guest/invites/${token}`);
    expect(previewRes.status).toBe(200);
    expect(previewRes.body).toMatchObject({
      valid: true,
      boardTitle: "Growth Partner Plan",
      companyName: "Partners in Biz",
      access: "edit",
      allowVoice: true,
    });

    // 4. External client joins with Name + Email.
    const joinRes = await request(baseUrl)
      .post(`/api/canvas-guest/invites/${token}/join`)
      .send({ name: "Sarah Chen", email: "Sarah@Acme.co.za" });
    expect(joinRes.status).toBe(201);
    const { guestToken, attendeeId, sessionId } = joinRes.body as {
      guestToken: string;
      attendeeId: string;
      sessionId: string;
    };
    expect(guestToken).toBeTruthy();

    // 5. Guest board read redacts internal issue card completely.
    const guestBoardRes = await request(baseUrl)
      .get("/api/canvas-guest/board")
      .set("Authorization", `Bearer ${guestToken}`);
    expect(guestBoardRes.status).toBe(200);
    const items = guestBoardRes.body.items as Array<{ key: string; data: Record<string, unknown> }>;
    const pub = items.find((i) => i.key === "pub-sticky");
    const priv = items.find((i) => i.key === "secret-issue");
    expect(pub?.data.title).toBe("Agenda");
    expect(priv?.data.title).toBe("");
    expect((priv?.data.data as Record<string, unknown>)?.redacted).toBe(true);

    // 6. Guest can add a sticky note, but is refused if trying to add an internal issue card.
    const guestAddOk = await request(baseUrl)
      .post("/api/canvas-guest/ops")
      .set("Authorization", `Bearer ${guestToken}`)
      .send({
        ops: [
          {
            op: "add",
            item: {
              key: "guest-note-1",
              itemType: "node",
              kind: "sticky",
              x: 40,
              y: 200,
              width: 200,
              height: 120,
              zIndex: 3,
              color: "blue",
              title: "Client Idea",
              content: "Launch in June",
            },
          },
        ],
      });
    expect(guestAddOk.status).toBe(200);

    const guestAddRefused = await request(baseUrl)
      .post("/api/canvas-guest/ops")
      .set("Authorization", `Bearer ${guestToken}`)
      .send({
        ops: [
          {
            op: "add",
            item: {
              key: "guest-bad",
              itemType: "node",
              kind: "issue",
              x: 0,
              y: 0,
              width: 200,
              height: 120,
              zIndex: 4,
              color: "slate",
              title: "Nope",
              content: "",
              ref: { id: randomUUID() },
            },
          },
        ],
      });
    expect(guestAddRefused.status).toBe(403);

    // 7. Host and Guest connect over WS and exchange targeted WebRTC voice signaling.
    const hostWs = await openWs(`${wsBase}/api/companies/${companyId}/planning-canvases/${boardId}/ws`, {
      "x-test-user-id": ownerId,
    });
    const hostSnap = await hostWs.next("presence.snapshot");
    const hostClientId = String(hostSnap.clientId);

    const guestWs = await openWs(`${wsBase}/api/canvas-guest/ws?token=${encodeURIComponent(guestToken)}`);
    const guestSnap = await guestWs.next("presence.snapshot");
    const guestClientId = String(guestSnap.clientId);
    expect(guestSnap.peers).toHaveLength(1);

    // Host sends a WebRTC offer targeted specifically to the guest.
    hostWs.ws.send(
      JSON.stringify({
        type: "voice.signal",
        toClientId: guestClientId,
        kind: "offer",
        payload: { type: "offer", sdp: "v=0-fake-sdp" },
      }),
    );
    const relayedOffer = await guestWs.next("voice.signal");
    expect(relayedOffer).toMatchObject({
      type: "voice.signal",
      fromClientId: hostClientId,
      kind: "offer",
      payload: { type: "offer", sdp: "v=0-fake-sdp" },
    });

    // 8. Host uploads a screen recording to the session.
    const recRes = await request(baseUrl)
      .post(`/api/companies/${companyId}/planning-canvases/${boardId}/sessions/${sessionId}/recordings`)
      .set("x-test-user-id", ownerId)
      .field("title", "Discovery Recording")
      .field("durationMs", "42000")
      .attach("file", Buffer.from("fake-webm-bytes"), { filename: "rec.webm", contentType: "video/webm" });
    expect(recRes.status).toBe(201);
    expect(recRes.body).toMatchObject({
      title: "Discovery Recording",
      mimeType: "video/webm",
      durationMs: 42000,
    });

    // 9. Host links the guest attendee to CRM Contact + Company.
    const linkCrmRes = await request(baseUrl)
      .patch(`/api/companies/${companyId}/planning-canvases/${boardId}/sessions/${sessionId}/attendees/${attendeeId}/crm-link`)
      .set("x-test-user-id", ownerId)
      .send({
        crmContactId: "contact-123",
        crmContactName: "Sarah Chen",
        crmCompanyId: "company-456",
        crmCompanyName: "Acme Corp",
        crmActivityId: "act-789",
      });
    expect(linkCrmRes.status).toBe(200);
    expect(linkCrmRes.body).toMatchObject({
      crmContactId: "contact-123",
      crmCompanyId: "company-456",
      crmActivityId: "act-789",
    });

    // 10. Sessions list returns attendee with CRM link and recording.
    const sessionsRes = await request(baseUrl)
      .get(`/api/companies/${companyId}/planning-canvases/${boardId}/sessions`)
      .set("x-test-user-id", ownerId);
    expect(sessionsRes.status).toBe(200);
    expect(sessionsRes.body.sessions).toHaveLength(1);
    expect(sessionsRes.body.sessions[0].recordings).toHaveLength(1);
    expect(sessionsRes.body.sessions[0].attendees.some((a: { crmContactId?: string }) => a.crmContactId === "contact-123")).toBe(true);

    // 11. Revoking the invite link immediately revokes & disconnects the live guest WebSocket.
    const revokedPromise = guestWs.next("access.revoked");
    const revokeRes = await request(baseUrl)
      .delete(`/api/companies/${companyId}/planning-canvases/${boardId}/invite-links/${linkId}`)
      .set("x-test-user-id", ownerId);
    expect(revokeRes.status).toBe(200);
    const revokedMsg = await revokedPromise;
    expect(revokedMsg).toMatchObject({ type: "access.revoked", boardId });

    hostWs.ws.close();
    guestWs.ws.close();
  }, 30_000);
});
