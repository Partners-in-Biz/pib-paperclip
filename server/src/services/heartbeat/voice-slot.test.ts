import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  budgetPolicies,
  companies,
  companyMemberships,
  costEvents,
  createDb,
  heartbeatRuns,
  pluginCompanySettings,
  plugins,
} from "@paperclipai/db";
import { issueRoutes } from "../../routes/issues.js";
import { errorHandler } from "../../middleware/index.js";
import { heartbeatService } from "../heartbeat.js";
import { instanceSettingsService } from "../instance-settings.js";
import { ensureHumanRoleDefaultGrants } from "../principal-access-compatibility.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { queuedCommentIdsFromWakePayload } from "../issue-queued-comment-queue.js";
import { enrichWakeContextSnapshot } from "./run-preparation.js";
import { VOICE_PLUGIN_KEY } from "./voice-run-setting.js";
import { VOICE_TURN_CLAIM_KEY, readVoiceTurnClaim, reservedVoiceSlotTaken } from "./voice-turn.js";

/**
 * PAR-15301 (plan PAR-15073 rev 3, 5.1, 5.5 and 7 "Stage 2"): the queue judges a run at slot selection, inside the
 * agent start lock, and again at claim. A voice turn runs in the reserved voice slot, outside maxConcurrentRuns,
 * with one voice turn per agent, chat and person. Budget stops and daily caps still apply.
 *
 * Spoken turns go through the real comment route. Where a test says so, the route's wake goes through the real
 * queue (`heartbeat.wakeup`); otherwise the wake is captured and stored as a queued run, as the queue stores it.
 * The adapter is held open, so a claimed run stays running until the test ends.
 */

const hooks = vi.hoisted(() => ({
  wakes: [] as Array<{ agentId: string; options: Record<string, unknown> }>,
  forward: false,
  store: null as null | ((agentId: string, options: Record<string, unknown>) => Promise<void>),
  release: [] as Array<() => void>,
  /** Once open, the adapter answers at once; until then a claimed run stays running. */
  open: false,
  /** Replaces one call of resolveVoiceTurn when set; `call` counts from 1 per run id. */
  judge: null as null | ((runId: string, call: number) => { voice: false; reason: "setting_off" } | undefined),
  judged: new Map<string, number>(),
}));

vi.mock("../../adapters/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../adapters/index.js")>();
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: () => new Promise((resolve) => {
        const answer = () => resolve({ exitCode: 0, signal: null, timedOut: false, errorMessage: null,
          summary: "Voice slot test run.", provider: "test", model: "test-model" });
        if (hooks.open) answer();
        else hooks.release.push(answer);
      }),
    })),
  };
});

vi.mock("./voice-turn.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./voice-turn.js")>();
  return {
    ...actual,
    resolveVoiceTurn: async (...args: Parameters<typeof actual.resolveVoiceTurn>) => {
      const call = (hooks.judged.get(args[1].id) ?? 0) + 1;
      hooks.judged.set(args[1].id, call);
      return hooks.judge?.(args[1].id, call) ?? actual.resolveVoiceTurn(...args);
    },
  };
});

vi.mock("../heartbeat.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../heartbeat.js")>();
  let shared: ReturnType<typeof actual.heartbeatService> | null = null;
  return {
    ...actual,
    heartbeatService: (...args: Parameters<typeof actual.heartbeatService>) => {
      shared ??= actual.heartbeatService(...args);
      const service = shared;
      return {
        ...service,
        wakeup: async (agentId: string, options: Record<string, unknown>) => {
          hooks.wakes.push({ agentId, options: structuredClone(options) });
          if (hooks.forward) return service.wakeup(agentId, options as never);
          await hooks.store?.(agentId, options);
          return null;
        },
      };
    },
  };
});

const support = await getEmbeddedPostgresTestSupport();
const VOICE = { version: 1, voice: { mode: "direct" }, sections: [] } as const;
type Run = typeof heartbeatRuns.$inferSelect;

describe("voice slot database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => expect(support.supported).toBe(true));
});

(support.supported ? describe : describe.skip)("reserved voice slot", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let companyId: string;
  let leo: string;
  let sam: string;
  const OWNER = `owner-${randomUUID()}`;
  const COLLEAGUE = `colleague-${randomUUID()}`;

  const board = (userId: string) => ({ type: "board", source: "session", userId, companyIds: [companyId] });
  const app = (userId: string) => {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      (req as unknown as { actor: unknown }).actor = board(userId);
      next();
    });
    server.use("/api", issueRoutes(db, {} as never));
    server.use(errorHandler);
    return server;
  };
  async function openChat(userId: string, agentId = leo): Promise<string> {
    const res = await request(app(userId)).post(`/api/companies/${companyId}/chats/${agentId}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.id as string;
  }
  /** One chat message through the real route; `typed` sends no metadata. */
  async function say(userId: string, chatId: string, kind: "voice" | "typed" = "voice") {
    const res = await request(app(userId)).post(`/api/issues/${chatId}/comments`).send({
      clientRequestId: randomUUID(), body: "What is on my list today?", ...(kind === "voice" ? { metadata: VOICE } : {}),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.id as string;
  }
  /** The captured wake of the last message, stored as a queued run the way the queue stores it. */
  async function queuedRun(extra: Partial<typeof heartbeatRuns.$inferInsert> = {}): Promise<Run> {
    const wake = hooks.wakes.at(-1)!;
    const contextSnapshot = enrichWakeContextSnapshot({
      contextSnapshot: { ...((wake.options.contextSnapshot as Record<string, unknown>) ?? {}) },
      reason: (wake.options.reason as string) ?? null,
      source: wake.options.source as never,
      triggerDetail: (wake.options.triggerDetail ?? null) as never,
      payload: (wake.options.payload as Record<string, unknown>) ?? null,
    }).contextSnapshot;
    const issueId = String(contextSnapshot.issueId);
    const [row] = await db.insert(heartbeatRuns).values({
      companyId, agentId: wake.agentId, status: "queued", invocationSource: String(wake.options.source ?? "on_demand"),
      triggerDetail: (wake.options.triggerDetail as string) ?? null, scopeKind: "issue", issueId, contextSnapshot, ...extra,
    }).returning();
    return row!;
  }
  /** A run of an earlier turn that is still running: in a normal slot, or in the reserved slot for a chat and person. */
  async function runningRun(agentId: string, voiceTurn?: { chatIssueId: string; userId: string }) {
    const [row] = await db.insert(heartbeatRuns).values({
      companyId, agentId, status: "running", invocationSource: "automation", startedAt: new Date(),
      runnerProfileJson: voiceTurn ? { [VOICE_TURN_CLAIM_KEY]: { version: 1, setting: "profile", ...voiceTurn } } : null,
    }).returning();
    return row!;
  }
  const read = async (runId: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]!;
  const start = (agentId = leo) => heartbeat.resumeQueuedRunsForAgent(companyId, agentId);

  async function setVoice(flag: boolean, setting = "profile") {
    await instanceSettingsService(db).updateExperimental({ enableAgentChat: true, enableVoiceRunProfile: flag });
    await db.delete(pluginCompanySettings).where(eq(pluginCompanySettings.companyId, companyId));
    const [plugin] = await db.select().from(plugins).where(eq(plugins.pluginKey, VOICE_PLUGIN_KEY));
    await db.insert(pluginCompanySettings).values({ pluginId: plugin!.id, companyId, enabled: true,
      settingsJson: { voiceRunProfile: setting } });
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-voice-slot-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
    await db.insert(plugins).values({
      pluginKey: VOICE_PLUGIN_KEY, packageName: "@partnersinbiz/plugin-voice", version: "1.0.0", status: "ready",
      manifestJson: { id: VOICE_PLUGIN_KEY, apiVersion: 1, version: "1.0.0", displayName: "Voice", description: "Voice",
        author: "test", categories: ["ui"], capabilities: [], entrypoints: { worker: "worker.js" } } as never,
    });
    const now = new Date();
    for (const userId of [OWNER, COLLEAGUE]) {
      await db.insert(authUsers).values({ id: userId, name: userId, email: `${userId}@example.test`, emailVerified: true,
        createdAt: now, updatedAt: now });
    }
  }, 90_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    hooks.wakes.length = 0;
    hooks.forward = false;
    hooks.open = false;
    hooks.judge = null;
    hooks.judged.clear();
    const [company] = await db.insert(companies).values({
      name: "Voice slot", issuePrefix: `S${randomUUID().slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false,
    }).returning();
    companyId = company!.id;
    const agent = (name: string) => ({ companyId, name, role: "engineer", status: "idle", adapterType: "codex_local",
      adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    const rows = await db.insert(agents).values([agent("Leo"), agent("Sam")]).returning();
    leo = rows[0]!.id;
    sam = rows[1]!.id;
    for (const userId of [OWNER, COLLEAGUE]) {
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId,
        status: "active", membershipRole: "operator" });
      await ensureHumanRoleDefaultGrants(db, { companyId, principalId: userId, membershipRole: "operator", grantedByUserId: null });
    }
    hooks.store = async (agentId, options) => {
      await db.insert(agentWakeupRequests).values({ companyId, agentId, source: String(options.source ?? "on_demand"),
        status: "queued", idempotencyKey: (options.idempotencyKey as string | undefined) ?? null,
        payload: (options.payload as Record<string, unknown> | undefined) ?? null });
    };
    await setVoice(true);
  });
  afterEach(async () => {
    hooks.forward = false;
    hooks.open = true;
    for (const release of hooks.release.splice(0)) release();
    await heartbeat.drainActiveRunExecutions();
  }, 60_000);

  it("a voice turn starts while the agent's normal slots are full, through the real queue", async () => {
    await runningRun(leo);
    const chatId = await openChat(OWNER);
    hooks.forward = true;
    await say(OWNER, chatId);
    const run = await vi.waitFor(async () => {
      const [row] = await db.select().from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.issueId, chatId)));
      if (!row || row.status === "queued") throw new Error("voice turn not claimed yet");
      return row;
    }, { timeout: 15_000 });
    expect(readVoiceTurnClaim(run.runnerProfileJson)).toEqual({ version: 1, setting: "profile", chatIssueId: chatId, userId: OWNER });
    // Judged at slot selection and again at claim.
    expect(hooks.judged.get(run.id)).toBe(2);
  });

  it("a typed turn on the same agent waits for a normal slot and carries no voice claim", async () => {
    await runningRun(leo);
    const chatId = await openChat(OWNER);
    await say(OWNER, chatId, "typed");
    const run = await queuedRun();
    expect(await start()).toEqual([]);
    expect((await read(run.id)).status).toBe("queued");
    // Judged normal at slot selection: no claim for the reserved slot, so no second judgement.
    expect(hooks.judged.get(run.id)).toBe(1);
  });

  it("a run judged voice at slot selection but normal at claim does not keep the reserved slot", async () => {
    const busy = await runningRun(leo);
    const chatId = await openChat(OWNER);
    await say(OWNER, chatId);
    const run = await queuedRun();
    hooks.judge = (runId, call) => (runId === run.id && call === 2 ? { voice: false, reason: "setting_off" } : undefined);
    expect(await start()).toEqual([]);
    expect((await read(run.id)).status).toBe("queued");
    // With a normal slot free it runs as a normal run, without the voice claim.
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, busy.id));
    hooks.judged.clear();
    hooks.judge = (runId, call) => (runId === run.id && call === 2 ? { voice: false, reason: "setting_off" } : undefined);
    const claimed = await start();
    expect(claimed.map((row) => row.id)).toEqual([run.id]);
    expect(readVoiceTurnClaim((await read(run.id)).runnerProfileJson)).toBeNull();
  });

  it("a second voice turn for the same agent waits, even with a normal slot free", async () => {
    const other = await openChat(COLLEAGUE);
    await runningRun(leo, { chatIssueId: other, userId: COLLEAGUE });
    const chatId = await openChat(OWNER);
    await say(OWNER, chatId);
    const run = await queuedRun();
    expect(await start()).toEqual([]);
    expect((await read(run.id)).status).toBe("queued");
  });

  it("a second voice turn of the same person waits, and starts once the first one ends", async () => {
    const leoChat = await openChat(OWNER, leo);
    const first = await runningRun(leo, { chatIssueId: leoChat, userId: OWNER });
    const samChat = await openChat(OWNER, sam);
    await say(OWNER, samChat);
    const run = await queuedRun();
    expect(run.agentId).toBe(sam);
    expect(await start(sam)).toEqual([]);
    expect((await read(run.id)).status).toBe("queued");
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, first.id));
    expect((await start(sam)).map((row) => row.id)).toEqual([run.id]);
    expect(readVoiceTurnClaim((await read(run.id)).runnerProfileJson)).toMatchObject({ chatIssueId: samChat, userId: OWNER });
  });

  it("the slot check holds the chat and the person apart from the agent", async () => {
    const chatId = await openChat(OWNER);
    const candidate = { id: randomUUID(), companyId, agentId: sam };
    const claim = { version: 1 as const, setting: "profile" as const, chatIssueId: chatId, userId: COLLEAGUE };
    const check = () => db.transaction((tx) => reservedVoiceSlotTaken(tx as unknown as typeof db, candidate, claim));
    expect(await check()).toBe(false);
    const sameChat = await runningRun(leo, { chatIssueId: chatId, userId: OWNER });
    expect(await check()).toBe(true);
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, sameChat.id));
    await runningRun(leo, { chatIssueId: randomUUID(), userId: COLLEAGUE });
    expect(await check()).toBe(true);
    // Another company's voice turns never count.
    expect(await db.transaction((tx) => reservedVoiceSlotTaken(tx as unknown as typeof db,
      { ...candidate, companyId: randomUUID() }, claim))).toBe(false);
  });

  it("later spoken turns in one chat wait and are delivered exactly as typed turns are today", async () => {
    /** Three turns in one chat while the agent's slot for them is taken; then the slot frees. */
    async function sequence(kind: "voice" | "typed", agentId: string) {
      const other = await openChat(COLLEAGUE, agentId);
      const busy = await runningRun(agentId, kind === "voice" ? { chatIssueId: other, userId: COLLEAGUE } : undefined);
      const chatId = await openChat(OWNER, agentId);
      hooks.forward = true;
      const ids = [await say(OWNER, chatId, kind), await say(OWNER, chatId, kind), await say(OWNER, chatId, kind)];
      await vi.waitFor(async () => {
        const deferred = await db.select().from(agentWakeupRequests).where(and(
          eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "deferred_issue_execution")));
        expect(deferred.flatMap((row) => queuedCommentIdsFromWakePayload(row.payload)).sort()).toEqual(ids.slice(1).sort());
      }, { timeout: 10_000 });
      const waiting = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.issueId, chatId));
      hooks.open = true;
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, busy.id));
      await start(agentId);
      const runs = await vi.waitFor(async () => {
        const rows = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.issueId, chatId));
        const delivered = rows.flatMap((row) => (row.contextSnapshot?.wakeCommentIds as string[] | undefined) ?? []);
        if (!ids.every((id) => delivered.includes(id)) || rows.some((row) => ["queued", "running"].includes(row.status))) {
          throw new Error(`${kind} turns not all delivered yet`);
        }
        return rows;
      }, { timeout: 15_000 });
      hooks.open = false;
      hooks.forward = false;
      return {
        waiting: waiting.map((row) => [row.status, row.contextSnapshot?.wakeCommentIds]),
        first: ids[0],
        runs: runs.map((row) => ({ comments: ((row.contextSnapshot?.wakeCommentIds as string[]) ?? []).map((id) => ids.indexOf(id)),
          voice: readVoiceTurnClaim(row.runnerProfileJson) !== null })),
      };
    }
    const typed = await sequence("typed", leo);
    const voice = await sequence("voice", sam);
    expect(typed.waiting).toEqual([["queued", [typed.first]]]);
    expect(voice.waiting).toEqual([["queued", [voice.first]]]);
    // The same comment groups per run; rows are read without an order, so compare them sorted.
    const groups = (runs: typeof typed.runs) => runs.map((run) => [...run.comments].sort().join(",")).sort();
    expect(groups(voice.runs)).toEqual(groups(typed.runs));
    expect(typed.runs.every((run) => !run.voice)).toBe(true);
    expect(voice.runs.every((run) => run.voice)).toBe(true);
  });

  it("a hard budget stop blocks a voice turn", async () => {
    await db.insert(budgetPolicies).values({ companyId, scopeType: "agent", scopeId: leo, metric: "billed_cents",
      windowKind: "calendar_month_utc", amount: 100, hardStopEnabled: true, notifyEnabled: false });
    await db.insert(costEvents).values({ companyId, agentId: leo, provider: "openai", biller: "openai",
      billingType: "metered_api", model: "test", inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, costCents: 500,
      occurredAt: new Date() });
    const chatId = await openChat(OWNER);
    hooks.forward = true;
    const res = await request(app(OWNER)).post(`/api/issues/${chatId}/comments`)
      .send({ clientRequestId: randomUUID(), body: "Spoken while over budget", metadata: VOICE });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error).toBe("Agent is paused because its budget hard-stop was reached.");
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.issueId, chatId))).toEqual([]);
  });

  it("daily run caps count voice turns", async () => {
    await db.update(agents).set({ runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true,
      maxConcurrentRuns: 1, maxDailyRuns: 1 } } }).where(eq(agents.id, leo));
    const earlier = await openChat(COLLEAGUE);
    const [done] = await db.insert(heartbeatRuns).values({ companyId, agentId: leo, status: "succeeded",
      invocationSource: "on_demand", startedAt: new Date(), finishedAt: new Date(),
      runnerProfileJson: { [VOICE_TURN_CLAIM_KEY]: { version: 1, setting: "profile", chatIssueId: earlier, userId: COLLEAGUE } } })
      .returning();
    expect(done).toBeDefined();
    const chatId = await openChat(OWNER);
    await say(OWNER, chatId);
    const run = await queuedRun();
    expect(await start()).toEqual([]);
    const settled = await read(run.id);
    expect(settled.status).toBe("cancelled");
    expect(settled.errorCode).toBe("heartbeat.daily_run_limit");
  });

  it("with the switches off nothing is judged and the queue behaves as today", async () => {
    for (const [flag, setting] of [[false, "profile"], [true, "off"]] as const) {
      hooks.judged.clear();
      await setVoice(flag, setting);
      const busy = await runningRun(leo);
      const chatId = await openChat(OWNER);
      await say(OWNER, chatId);
      const run = await queuedRun();
      expect(await start()).toEqual([]);
      expect((await read(run.id)).status).toBe("queued");
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, busy.id));
      expect((await start()).map((row) => row.id)).toEqual([run.id]);
      expect(readVoiceTurnClaim((await read(run.id)).runnerProfileJson)).toBeNull();
      // Flag off: no run is judged at all. Setting off: judged, and a normal run.
      if (!flag) expect(hooks.judged.size).toBe(0);
      hooks.open = true;
      for (const release of hooks.release.splice(0)) release();
      await heartbeat.drainActiveRunExecutions();
      hooks.open = false;
    }
  });

  it("a run queued by the previous release is claimed as a voice turn, and an old running run holds a normal slot", async () => {
    // The previous release's queued row: no runner profile at all.
    const chatId = await openChat(OWNER);
    await say(OWNER, chatId);
    const run = await queuedRun({ runnerProfileJson: null });
    // Its running row: an adapter dispatch record and no voice key, so it fills the one normal slot.
    await db.insert(heartbeatRuns).values({ companyId, agentId: leo, status: "running", invocationSource: "automation",
      startedAt: new Date(), runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } } });
    expect((await start()).map((row) => row.id)).toEqual([run.id]);
    const claimed = await read(run.id);
    expect(claimed.runnerProfileJson).toMatchObject({ adapterDispatch: { adapterType: "codex_local" } });
    expect(readVoiceTurnClaim(claimed.runnerProfileJson)).toEqual({ version: 1, setting: "profile", chatIssueId: chatId, userId: OWNER });
  });

  it("a normal claim drops a voice key left on a run sent back to the queue", async () => {
    await setVoice(false);
    const chatId = await openChat(OWNER);
    await say(OWNER, chatId);
    const run = await queuedRun({ runnerProfileJson: { keep: true,
      [VOICE_TURN_CLAIM_KEY]: { version: 1, setting: "profile", chatIssueId: chatId, userId: OWNER } } });
    expect((await start()).map((row) => row.id)).toEqual([run.id]);
    const claimed = await read(run.id);
    expect(claimed.runnerProfileJson).toMatchObject({ keep: true });
    expect(readVoiceTurnClaim(claimed.runnerProfileJson)).toBeNull();
  });
});
