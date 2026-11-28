import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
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
import { enrichWakeContextSnapshot } from "./run-preparation.js";
import { VOICE_TURN_NOTE_KEY, VOICE_TURN_SECRETS_NOTE } from "./voice-run-profile.js";
import { VOICE_PLUGIN_KEY } from "./voice-run-setting.js";
import { VOICE_TURN_CLAIM_KEY, readVoiceTurnClaim } from "./voice-turn.js";

/**
 * PAR-15302 (plan PAR-15073 rev 4, 5.2, 5.3, 5.5 and 7 "Stage 2"): the launch config a voice turn and a typed turn
 * reach the adapter with, through the assembled heartbeat: the real comment route, the real claim and the real seam.
 * The adapter only records what it was started with.
 */

type Launch = { config: Record<string, unknown>; context: Record<string, unknown>; resumedSessionId: string | null };
const hooks = vi.hoisted(() => ({
  wakes: [] as Array<{ agentId: string; options: Record<string, unknown> }>,
  launches: new Map<string, Launch>(),
}));

vi.mock("../../adapters/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../adapters/index.js")>();
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: async (ctx: { runId: string; config: Record<string, unknown>; context: Record<string, unknown>;
        runtime?: { sessionParams?: Record<string, unknown> | null } }) => {
        const resumed = typeof ctx.runtime?.sessionParams?.sessionId === "string" ? ctx.runtime.sessionParams.sessionId : null;
        hooks.launches.set(ctx.runId, structuredClone({ config: ctx.config, context: ctx.context, resumedSessionId: resumed }));
        // A Hermes-shaped session id: kept when resumed, new otherwise.
        const sessionId = resumed ?? `20261128_120000_${ctx.runId.replace(/-/g, "").slice(0, 12)}`;
        return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Voice profile test run.",
          provider: "test", model: "test-model", sessionParams: { sessionId }, sessionDisplayId: sessionId };
      },
    })),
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
        // The comment route's wake is captured and stored by the test as the queue stores it.
        wakeup: async (agentId: string, options: Record<string, unknown>) => {
          hooks.wakes.push({ agentId, options: structuredClone(options) });
          return null;
        },
      };
    },
  };
});

const support = await getEmbeddedPostgresTestSupport();
const VOICE = { version: 1, voice: { mode: "direct" }, sections: [] } as const;
/** Leo's stored config shape: Opus, reasoning and provider in extraArgs, no turn limit. */
const LEO_CONFIG = {
  model: "claude-opus-5-5",
  provider: "claude-subscription-directsdk-experimental",
  extraArgs: ["--provider", "claude-subscription-directsdk-experimental", "--reasoning", "high"],
  persistSession: true,
};

describe("voice run profile database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => expect(support.supported).toBe(true));
});

(support.supported ? describe : describe.skip)("voice run profile at launch", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let companyId: string;
  let leo: string;
  const OWNER = `owner-${randomUUID()}`;

  const app = () => {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      (req as unknown as { actor: unknown }).actor = { type: "board", source: "session", userId: OWNER, companyIds: [companyId] };
      next();
    });
    server.use("/api", issueRoutes(db, {} as never));
    server.use(errorHandler);
    return server;
  };
  async function openChat(): Promise<string> {
    const res = await request(app()).post(`/api/companies/${companyId}/chats/${leo}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.id as string;
  }
  async function say(chatId: string, kind: "voice" | "typed") {
    const res = await request(app()).post(`/api/issues/${chatId}/comments`).send({
      clientRequestId: randomUUID(), body: "What is on my list today?", ...(kind === "voice" ? { metadata: VOICE } : {}),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  }
  /** The captured wake of the last message, stored as a queued run the way the queue stores it. */
  async function queuedRun(extra: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const wake = hooks.wakes.at(-1)!;
    const contextSnapshot = enrichWakeContextSnapshot({
      contextSnapshot: { ...((wake.options.contextSnapshot as Record<string, unknown>) ?? {}) },
      reason: (wake.options.reason as string) ?? null,
      source: wake.options.source as never,
      triggerDetail: (wake.options.triggerDetail ?? null) as never,
      payload: (wake.options.payload as Record<string, unknown>) ?? null,
    }).contextSnapshot;
    const [row] = await db.insert(heartbeatRuns).values({
      companyId, agentId: wake.agentId, status: "queued", invocationSource: String(wake.options.source ?? "on_demand"),
      triggerDetail: (wake.options.triggerDetail as string) ?? null, scopeKind: "issue", issueId: String(contextSnapshot.issueId),
      contextSnapshot, ...extra,
    }).returning();
    return row!;
  }
  /** One turn in a fresh chat, run to the end; returns what the adapter was started with. */
  async function turn(kind: "voice" | "typed", extra: Partial<typeof heartbeatRuns.$inferInsert> = {}, inChat?: string) {
    const chatId = inChat ?? await openChat();
    await say(chatId, kind);
    const run = await queuedRun(extra);
    expect((await heartbeat.resumeQueuedRunsForAgent(companyId, leo)).map((row) => row.id)).toEqual([run.id]);
    await heartbeat.drainActiveRunExecutions();
    const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    const launch = hooks.launches.get(run.id);
    expect(launch, finished?.error ?? "adapter not started").toBeDefined();
    return { run: finished!, launch: launch!, chatId };
  }
  /** The launch-config keys the profile may touch, plus every key name (env values hold per-run ids). */
  const launchShape = (config: Record<string, unknown>) => ({
    keys: Object.keys(config).sort(),
    model: config.model, provider: config.provider, extraArgs: config.extraArgs, maxTurnsPerRun: config.maxTurnsPerRun,
    persistSession: config.persistSession,
  });
  const wakeOf = (launch: Launch) => launch.context.paperclipWake as Record<string, unknown> | undefined;

  async function setVoice(flag: boolean, setting = "profile") {
    await instanceSettingsService(db).updateExperimental({ enableAgentChat: true, enableVoiceRunProfile: flag });
    await db.delete(pluginCompanySettings).where(eq(pluginCompanySettings.companyId, companyId));
    const [plugin] = await db.select().from(plugins).where(eq(plugins.pluginKey, VOICE_PLUGIN_KEY));
    await db.insert(pluginCompanySettings).values({ pluginId: plugin!.id, companyId, enabled: true, settingsJson: { voiceRunProfile: setting } });
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-voice-profile-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
    await db.insert(plugins).values({
      pluginKey: VOICE_PLUGIN_KEY, packageName: "@partnersinbiz/plugin-voice", version: "1.0.0", status: "ready",
      manifestJson: { id: VOICE_PLUGIN_KEY, apiVersion: 1, version: "1.0.0", displayName: "Voice", description: "Voice",
        author: "test", categories: ["ui"], capabilities: [], entrypoints: { worker: "worker.js" } } as never,
    });
    const now = new Date();
    await db.insert(authUsers).values({ id: OWNER, name: OWNER, email: `${OWNER}@example.test`, emailVerified: true, createdAt: now, updatedAt: now });
  }, 90_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await tempDb?.cleanup();
  });
  beforeEach(async () => {
    hooks.wakes.length = 0;
    hooks.launches.clear();
    const [company] = await db.insert(companies).values({
      name: "Voice profile", issuePrefix: `V${randomUUID().slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false,
    }).returning();
    companyId = company!.id;
    const [agent] = await db.insert(agents).values({ companyId, name: "Leo", role: "engineer", status: "idle", adapterType: "hermes_local",
      adapterConfig: LEO_CONFIG, permissions: {},
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true, maxConcurrentRuns: 2 } } }).returning();
    leo = agent!.id;
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: OWNER, status: "active", membershipRole: "operator" });
    await ensureHumanRoleDefaultGrants(db, { companyId, principalId: OWNER, membershipRole: "operator", grantedByUserId: null });
    await setVoice(true);
  });
  afterEach(async () => {
    await heartbeat.drainActiveRunExecutions();
  }, 60_000);

  it("a voice turn gets the profile and a typed turn on the same agent does not", async () => {
    const voice = await turn("voice");
    expect(readVoiceTurnClaim(voice.run.runnerProfileJson)).not.toBeNull();
    expect(voice.launch.config).toMatchObject({
      model: "claude-sonnet-5-5",
      // The agent's own provider (D1).
      provider: "claude-subscription-directsdk-experimental",
      maxTurnsPerRun: 6,
      extraArgs: ["--provider", "claude-subscription-directsdk-experimental", "--reasoning", "none"],
    });
    expect(wakeOf(voice.launch)?.[VOICE_TURN_NOTE_KEY]).toBe(VOICE_TURN_SECRETS_NOTE);

    const typed = await turn("typed");
    expect(readVoiceTurnClaim(typed.run.runnerProfileJson)).toBeNull();
    expect(launchShape(typed.launch.config)).toMatchObject({
      model: "claude-opus-5-5", extraArgs: LEO_CONFIG.extraArgs, maxTurnsPerRun: undefined,
    });
    expect(wakeOf(typed.launch)).toBeDefined();
    expect(wakeOf(typed.launch)).not.toHaveProperty(VOICE_TURN_NOTE_KEY);
  });

  it("a typed and a spoken turn in one chat keep one session", async () => {
    const first = await turn("typed");
    expect(first.launch.resumedSessionId).toBeNull();
    const session = (await turn("typed", {}, first.chatId)).launch.resumedSessionId;
    expect(session).toMatch(/^20261128_120000_/);
    // The profile is no configuration change for the session: the spoken turn resumes it, and so does the next typed one.
    const spoken = await turn("voice", {}, first.chatId);
    expect(spoken.launch.config).toMatchObject({ model: "claude-sonnet-5-5", maxTurnsPerRun: 6 });
    expect(spoken.launch.resumedSessionId).toBe(session);
    const typedAgain = await turn("typed", {}, first.chatId);
    expect(typedAgain.launch.config).toMatchObject({ model: "claude-opus-5-5" });
    expect(typedAgain.launch.resumedSessionId).toBe(session);
  });

  it("\"profile and warm\" runs cold with the same profile in stage 2", async () => {
    await setVoice(true, "profile_and_warm");
    const voice = await turn("voice");
    expect(readVoiceTurnClaim(voice.run.runnerProfileJson)?.setting).toBe("profile_and_warm");
    expect(voice.launch.config).toMatchObject({ model: "claude-sonnet-5-5", maxTurnsPerRun: 6 });
  });

  it("with the switches off a spoken turn launches exactly as a typed turn does today", async () => {
    const typed = await turn("typed");
    for (const [flag, setting] of [[false, "profile"], [true, "off"]] as const) {
      await setVoice(flag, setting);
      const spoken = await turn("voice");
      expect(readVoiceTurnClaim(spoken.run.runnerProfileJson)).toBeNull();
      expect(launchShape(spoken.launch.config)).toEqual(launchShape(typed.launch.config));
      expect(wakeOf(spoken.launch)).not.toHaveProperty(VOICE_TURN_NOTE_KEY);
    }
  });

  it("a voice run queued by the previous release is judged at claim and runs with the profile", async () => {
    const voice = await turn("voice", { runnerProfileJson: null });
    expect(voice.launch.config).toMatchObject({ model: "claude-sonnet-5-5", maxTurnsPerRun: 6 });
  });

  it("a retry of a voice run, as recovery queues it, runs with today's config", async () => {
    const first = await turn("typed");
    const retry = await turn("voice", { retryOfRunId: first.run.id, scheduledRetryReason: "transient_failure",
      // A stale claim copied from an older row does not survive the normal claim.
      runnerProfileJson: { [VOICE_TURN_CLAIM_KEY]: { version: 1, setting: "profile", chatIssueId: first.chatId, userId: OWNER } } });
    expect(readVoiceTurnClaim(retry.run.runnerProfileJson)).toBeNull();
    expect(launchShape(retry.launch.config)).toEqual(launchShape(first.launch.config));
    expect(wakeOf(retry.launch)).not.toHaveProperty(VOICE_TURN_NOTE_KEY);
  });
});
