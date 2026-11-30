import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { and, count, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueComments, issues,
  pluginCompanySettings, plugins,
} from "@paperclipai/db";
import { issueRoutes } from "../../routes/issues.js";
import { errorHandler } from "../../middleware/index.js";
import { heartbeatService } from "../heartbeat.js";
import { instanceSettingsService } from "../instance-settings.js";
import { agentInstructionsService } from "../agent-instructions.js";
import { companySkillService } from "../company-skills.js";
import { ensureHumanRoleDefaultGrants } from "../principal-access-compatibility.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { enrichWakeContextSnapshot } from "./run-preparation.js";
import { createVoiceCallStarts } from "./voice-call-start.js";
import { hashInstructionDirectory, placeInstructionCopy, sharedVoicePreparationCache } from "./voice-preparation.js";
import { VOICE_PLUGIN_KEY } from "./voice-run-setting.js";
import { readVoiceTurnClaim } from "./voice-turn.js";
import {
  setVoiceSessionHost,
  type VoiceHostStopReason,
  type VoiceSessionHost,
  type VoiceTurnBridge,
  type VoiceWarmProcess,
} from "@paperclipai/hermes-paperclip-adapter/server";

/**
 * In-memory host for the call-start warm tests: records acquire, session and stop calls.
 * Kept here because the server's typecheck may only import the adapter through its package entry.
 */
function createFakeVoiceHost(credentialFile: string) {
  const calls: Array<{ op: string; args: unknown[] }> = [];
  const acquires: Array<Parameters<VoiceSessionHost["acquire"]>[0]> = [];
  let stopped = false;
  let stopReason: VoiceHostStopReason | null = null;
  const bridge: VoiceTurnBridge = {
    url: "http://127.0.0.1:1",
    token: "bridge-token",
    bind: () => ({ runId: "", generation: 1 }),
    unbind: () => true,
    current: () => null,
    close: async () => {},
  };
  const process: VoiceWarmProcess = {
    key: { companyId: "", agentId: "", chatId: "", personUserId: "" },
    pid: 4242,
    bridge,
    initializeResult: {},
    credentialFile,
    get stopped() {
      return stopped;
    },
    newSession: async (cwd, systemPrompt) => {
      calls.push({ op: "newSession", args: [cwd, systemPrompt] });
      return "sess-new";
    },
    loadSession: async (sessionId, cwd, systemPrompt) => {
      calls.push({ op: "loadSession", args: [sessionId, cwd, systemPrompt] });
    },
    prompt: async (input) => {
      calls.push({ op: "prompt", args: [input.sessionId, input.text] });
      return { stopReason: "end_turn" };
    },
    cancel: async () => ({ outcome: "no_prompt" }),
    stop: async (reason) => {
      calls.push({ op: "stop", args: [reason] });
      stopped = true;
      stopReason = reason;
    },
  };
  const host: VoiceSessionHost = {
    acquire: async (input) => {
      acquires.push(input);
      if (stopped) return { kind: "cold", reason: "start_failed" };
      return { kind: "warm", process };
    },
    stopWhere: async () => 0,
    stopChat: async () => ({ stopped: 0, confirmed: true }),
    stopStaleConfig: async () => 0,
    stopAll: async () => 0,
    sweep: async () => ({ killed: 0, removed: 0 }),
    size: () => (stopped ? 0 : 1),
    close: async () => {},
  };
  return { host, calls, acquires, stopReason: () => stopReason, ops: () => calls.map((c) => c.op) };
}

/**
 * PAR-15332 (Voice M3f; plan PAR-15073 rev 4, 5.4 "Call start", 7 "Stage 2, call-start route"):
 * `POST /api/companies/:companyId/chats/:agentRef/voice-call` on the real route, one case per actor, and the first
 * voice turn after it. Also the route-table test of that row (restricted person: agent off his list is "not found").
 * Two phase boundaries are counted, as in `voice-preparation.test.ts`: the full skill reconcile and the locked read
 * of the agent's canonical files. The adapter only records what it was started with.
 */

const hooks = vi.hoisted(() => ({
  wakes: [] as Array<{ agentId: string; options: Record<string, unknown> }>,
  launches: new Map<string, { config: Record<string, unknown>; voiceWarm: unknown }>(),
  reconciles: 0,
  lockedReads: 0,
  /** Every member restriction read fails (PAR-12608 AC-X1). */
  restrictionReadFails: false,
}));

vi.mock("../member-restriction/resolver.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../member-restriction/resolver.js")>();
  return {
    ...actual,
    memberRestrictionResolver: (db: Parameters<typeof actual.memberRestrictionResolver>[0]) =>
      (personId: string, companyId: string) => hooks.restrictionReadFails
        ? Promise.reject(new actual.MemberRestrictionReadError("fixture: restriction unreadable"))
        : actual.memberRestrictionFor(db, personId, companyId),
  };
});

vi.mock("../../adapters/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../adapters/index.js")>();
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      supportsInstructionsBundle: true,
      execute: async (ctx: { runId: string; config: Record<string, unknown>; context?: Record<string, unknown> }) => {
        const instructions = typeof ctx.config.instructionsFilePath === "string"
          ? await fs.readFile(ctx.config.instructionsFilePath, "utf8").catch(() => null) : null;
        hooks.launches.set(ctx.runId, structuredClone({ config: { ...ctx.config, instructionsText: instructions },
          voiceWarm: ctx.context?.paperclipVoiceWarm ?? null }));
        return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Call start test run.",
          provider: "test", model: "test-model" };
      },
    })),
  };
});

vi.mock("../company-skills.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../company-skills.js")>();
  return {
    ...actual,
    companySkillService: (...args: Parameters<typeof actual.companySkillService>) => {
      const service = actual.companySkillService(...args);
      return { ...service, withRuntimeSkillEntries: ((...call: Parameters<typeof service.withRuntimeSkillEntries>) => {
        hooks.reconciles += 1;
        return service.withRuntimeSkillEntries(...call);
      }) as typeof service.withRuntimeSkillEntries };
    },
  };
});

vi.mock("../agent-file-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agent-file-store.js")>();
  return {
    ...actual,
    agentFileStore: (...args: Parameters<typeof actual.agentFileStore>) => {
      const store = actual.agentFileStore(...args);
      return { ...store, locked: ((...call: Parameters<typeof store.locked>) => {
        hooks.lockedReads += 1;
        return store.locked(...call);
      }) as typeof store.locked };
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
      return { ...service, wakeup: async (agentId: string, options: Record<string, unknown>) => {
        hooks.wakes.push({ agentId, options: structuredClone(options) });
        return null;
      } };
    },
  };
});

const support = await getEmbeddedPostgresTestSupport();
const VOICE = { version: 1, voice: { mode: "direct" }, sections: [] } as const;

describe("voice call start window", () => {
  it("lets one start per chat through in 30 s, and the next after the window", async () => {
    let now = 1_000;
    const starts = createVoiceCallStarts({ now: () => now });
    const prefill = vi.fn(async () => ({ skills: "filled" as const, instructions: "filled" as const }));
    const deps = { readVoiceFlag: async () => true, prefill };
    const db = { select: () => ({ from: () => ({ leftJoin: () => ({ where: async () => [
      { status: "ready", enabled: true, settingsJson: { voiceRunProfile: "profile" } }] }) }) }) } as never;
    const input = { companyId: "c1", agentId: "a1", chatId: "chat-1", userId: "u1" };
    expect(await starts.start(db, deps, input)).not.toBeNull();
    now += 29_999;
    expect(await starts.start(db, deps, input)).toBeNull();
    // Another chat is its own window.
    expect(await starts.start(db, deps, { ...input, chatId: "chat-2" })).not.toBeNull();
    now += 1;
    expect(await starts.start(db, deps, input)).not.toBeNull();
    expect(prefill).toHaveBeenCalledTimes(3);
  });

  it("pre-warms only at \"profile and warm\", after the fill, without waiting for it (M4e)", async () => {
    const starts = createVoiceCallStarts();
    const prefill = vi.fn(async () => ({ skills: "filled" as const, instructions: "filled" as const }));
    let release: () => void = () => {};
    const prewarm = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const dbWith = (setting: string) => ({ select: () => ({ from: () => ({ leftJoin: () => ({ where: async () => [
      { status: "ready", enabled: true, settingsJson: { voiceRunProfile: setting } }] }) }) }) }) as never;
    const input = { companyId: "c1", agentId: "a1", chatId: "chat-1", userId: "u1" };
    expect(await starts.start(dbWith("profile"), { readVoiceFlag: async () => true, prefill, prewarm }, input)).not.toBeNull();
    expect(prewarm).not.toHaveBeenCalled();
    // The warm start runs on after the answer (the pending promise does not hold the start).
    expect(await starts.start(dbWith("profile_and_warm"), { readVoiceFlag: async () => true, prefill, prewarm },
      { ...input, chatId: "chat-2" })).not.toBeNull();
    expect(prewarm).toHaveBeenCalledWith(expect.objectContaining({ companyId: "c1", agentId: "a1", chatId: "chat-2", userId: "u1" }));
    release();
  });

  it("a switch that is off does not use the window, and a failed fill answers nothing", async () => {
    const starts = createVoiceCallStarts();
    let flag = false;
    const prefill = vi.fn(async () => { throw new Error("fill failed"); });
    const db = { select: () => ({ from: () => ({ leftJoin: () => ({ where: async () => [
      { status: "ready", enabled: true, settingsJson: { voiceRunProfile: "profile" } }] }) }) }) } as never;
    const input = { companyId: "c1", agentId: "a1", chatId: "chat-1", userId: "u1" };
    expect(await starts.start(db, { readVoiceFlag: async () => flag, prefill }, input)).toBeNull();
    expect(prefill).not.toHaveBeenCalled();
    flag = true;
    expect(await starts.start(db, { readVoiceFlag: async () => flag, prefill }, input)).toBeNull();
    expect(prefill).toHaveBeenCalledTimes(1);
  });
});

describe("placing an instruction copy while another call places the same one", () => {
  async function staged(base: string, name: string, text: string) {
    const dir = path.join(base, name);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "AGENTS.md"), text);
    return dir;
  }

  it("keeps a folder that already holds the same hash, also when it appears between the check and the rename", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-voice-copy-"));
    try {
      const staging = await staged(base, ".staging-a", "You are Leo.");
      const hash = (await hashInstructionDirectory(staging))!;
      const root = path.join(base, hash);
      // The other call's rename lands just before this one's: rename meets a full folder.
      const rename = vi.spyOn(fs, "rename").mockImplementationOnce(async () => {
        await fs.cp(staging, root, { recursive: true });
        throw Object.assign(new Error("ENOTEMPTY: directory not empty"), { code: "ENOTEMPTY" });
      });
      const before = await fs.stat(root).catch(() => null);
      expect(before).toBeNull();
      await placeInstructionCopy(staging, root, hash);
      expect(rename).toHaveBeenCalledTimes(1);
      const inode = (await fs.stat(root)).ino;
      // A second placement of the same bundle leaves the folder a run may be reading in place.
      const again = await staged(base, ".staging-b", "You are Leo.");
      await placeInstructionCopy(again, root, hash);
      expect((await fs.stat(root)).ino).toBe(inode);
      expect(await fs.readFile(path.join(root, "AGENTS.md"), "utf8")).toBe("You are Leo.");
    } finally {
      vi.restoreAllMocks();
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it("replaces a folder with other content", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-voice-copy-"));
    try {
      const staging = await staged(base, ".staging-a", "You are Leo.");
      const hash = (await hashInstructionDirectory(staging))!;
      const root = await staged(base, hash, "Tampered.");
      await placeInstructionCopy(staging, root, hash);
      expect(await fs.readFile(path.join(root, "AGENTS.md"), "utf8")).toBe("You are Leo.");
      expect(await hashInstructionDirectory(root)).toBe(hash);
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });
});

describe("voice call start database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => expect(support.supported).toBe(true));
});

(support.supported ? describe : describe.skip)("POST /api/companies/:companyId/chats/:agentRef/voice-call", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let companyId: string;
  let otherCompanyId: string;
  let leo: string;
  let sam: string;
  let home: string;
  const previousHome = process.env.PAPERCLIP_HOME;
  const previousInstance = process.env.PAPERCLIP_INSTANCE_ID;
  const OWNER = `owner-${randomUUID()}`;
  const COLLEAGUE = `colleague-${randomUUID()}`;
  const RESTRICTED = `restricted-${randomUUID()}`;
  const OUTSIDER = `outsider-${randomUUID()}`;

  type Actor = Record<string, unknown>;
  const board = (userId: string | undefined, companyIds = [companyId]): Actor =>
    ({ type: "board", source: "session", userId, companyIds });
  const appFor = (actor: Actor) => {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      (req as unknown as { actor: unknown }).actor = actor;
      next();
    });
    server.use("/api", issueRoutes(db, {} as never));
    server.use(errorHandler);
    return server;
  };
  const callStart = (actor: Actor, agent = leo, company = companyId) =>
    request(appFor(actor)).post(`/api/companies/${company}/chats/${agent}/voice-call`).send({});
  async function openChat(userId = OWNER, agent = leo): Promise<string> {
    const res = await request(appFor(board(userId))).post(`/api/companies/${companyId}/chats/${agent}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.id as string;
  }

  /** Rows the route must never write, and the reuse it fills. */
  async function footprint() {
    const rows = async (table: typeof activityLog | typeof heartbeatRuns | typeof issues | typeof issueComments) =>
      Number((await db.select({ n: count() }).from(table).where(eq(table.companyId, companyId)))[0]!.n);
    return {
      activity: await rows(activityLog), runs: await rows(heartbeatRuns), issues: await rows(issues),
      comments: await rows(issueComments), reconciles: hooks.reconciles, lockedReads: hooks.lockedReads,
      cached: sharedVoicePreparationCache.instructions.get(`${companyId}:${leo}`),
    };
  }
  async function expectNothingPrepared(send: () => Promise<{ status: number }>, status: number) {
    const before = await footprint();
    expect((await send()).status).toBe(status);
    expect(await footprint()).toEqual(before);
  }

  async function setVoice(state: { flag: boolean; setting?: string; enabled?: boolean }) {
    await instanceSettingsService(db).updateExperimental({ enableAgentChat: true, enableVoiceRunProfile: state.flag });
    await db.delete(pluginCompanySettings).where(eq(pluginCompanySettings.companyId, companyId));
    const [plugin] = await db.select().from(plugins).where(eq(plugins.pluginKey, VOICE_PLUGIN_KEY));
    await db.insert(pluginCompanySettings).values({ pluginId: plugin!.id, companyId, enabled: state.enabled ?? true,
      settingsJson: { voiceRunProfile: state.setting ?? "profile" } });
  }

  /** One voice turn in the chat, run to the end, with the phase counters it added. */
  async function voiceTurn(chatId: string) {
    const before = { reconciles: hooks.reconciles, lockedReads: hooks.lockedReads };
    const res = await request(appFor(board(OWNER))).post(`/api/issues/${chatId}/comments`).send({
      clientRequestId: randomUUID(), body: "What is on my list today?", metadata: VOICE,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const wake = hooks.wakes.at(-1)!;
    const contextSnapshot = enrichWakeContextSnapshot({
      contextSnapshot: { ...((wake.options.contextSnapshot as Record<string, unknown>) ?? {}) },
      reason: (wake.options.reason as string) ?? null, source: wake.options.source as never,
      triggerDetail: (wake.options.triggerDetail ?? null) as never, payload: (wake.options.payload as Record<string, unknown>) ?? null,
    }).contextSnapshot;
    const [queued] = await db.insert(heartbeatRuns).values({
      companyId, agentId: wake.agentId, status: "queued", invocationSource: String(wake.options.source ?? "on_demand"),
      triggerDetail: (wake.options.triggerDetail as string) ?? null, scopeKind: "issue", issueId: String(contextSnapshot.issueId),
      contextSnapshot, responsibleUserId: OWNER,
    }).returning();
    expect((await heartbeat.resumeQueuedRunsForAgent(companyId, leo)).map((row) => row.id)).toEqual([queued!.id]);
    await heartbeat.drainActiveRunExecutions();
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queued!.id));
    const launch = hooks.launches.get(queued!.id);
    expect(launch, run?.error ?? "adapter not started").toBeDefined();
    return { run: run!, launch: launch!, reconciled: hooks.reconciles - before.reconciles,
      lockedReads: hooks.lockedReads - before.lockedReads };
  }

  async function member(userId: string, company: string, extra: Partial<typeof companyMemberships.$inferInsert> = {}) {
    await db.insert(companyMemberships).values({ companyId: company, principalType: "user", principalId: userId,
      status: "active", membershipRole: "operator", ...extra });
    await ensureHumanRoleDefaultGrants(db, { companyId: company, principalId: userId, membershipRole: "operator", grantedByUserId: null });
  }

  beforeAll(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-voice-call-home-"));
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "voice-call-start-test";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-voice-call-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
    await db.insert(plugins).values({
      pluginKey: VOICE_PLUGIN_KEY, packageName: "@partnersinbiz/plugin-voice", version: "1.0.0", status: "ready",
      manifestJson: { id: VOICE_PLUGIN_KEY, apiVersion: 1, version: "1.0.0", displayName: "Voice", description: "Voice",
        author: "test", categories: ["ui"], capabilities: [], entrypoints: { worker: "worker.js" } } as never,
    });
    const now = new Date();
    for (const id of [OWNER, COLLEAGUE, RESTRICTED, OUTSIDER]) {
      await db.insert(authUsers).values({ id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now });
    }
  }, 90_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await tempDb?.cleanup();
    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = previousHome;
    if (previousInstance === undefined) delete process.env.PAPERCLIP_INSTANCE_ID; else process.env.PAPERCLIP_INSTANCE_ID = previousInstance;
    await fs.rm(home, { recursive: true, force: true });
  });
  beforeEach(async () => {
    hooks.wakes.length = 0;
    hooks.launches.clear();
    const [company] = await db.insert(companies).values({
      name: "Voice call start", issuePrefix: `C${randomUUID().slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, memberRestrictionMode: "enforce",
    }).returning();
    companyId = company!.id;
    const [other] = await db.insert(companies).values({
      name: "Other company", issuePrefix: `O${randomUUID().slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false,
    }).returning();
    otherCompanyId = other!.id;
    await member(OWNER, companyId);
    await member(COLLEAGUE, companyId);
    const skillDir = path.join(home, "instances", "voice-call-start-test", "skills", companyId, "voice-notes");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(skillDir, "SKILL.md"), "---\nname: voice-notes\ndescription: Notes for voice turns.\n---\n\n# Voice notes\n");
    const imported = await companySkillService(db).importFromSource(companyId, skillDir);
    const skillKey = (imported as { imported: Array<{ key: string }> }).imported[0]!.key;
    const [agent] = await db.insert(agents).values({ companyId, name: "Leo", role: "engineer", status: "idle", adapterType: "hermes_local",
      adapterConfig: { model: "claude-opus-5-5", persistSession: true, paperclipSkillSync: { desiredSkills: [skillKey] } }, permissions: {},
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true, maxConcurrentRuns: 2 } } }).returning();
    leo = agent!.id;
    const [second] = await db.insert(agents).values({ companyId, name: "Sam", role: "engineer", status: "idle", adapterType: "hermes_local",
      adapterConfig: {}, permissions: {} }).returning();
    sam = second!.id;
    await member(RESTRICTED, companyId, { restricted: true, restrictedAgentIds: [leo] });
    await member(OUTSIDER, otherCompanyId);
    const bundle = await agentInstructionsService(db).materializeManagedBundle(agent!, { "AGENTS.md": "You are Leo." }, { entryFile: "AGENTS.md" });
    await db.update(agents).set({ adapterConfig: bundle.adapterConfig }).where(eq(agents.id, leo));
    await setVoice({ flag: true });
  });
  afterEach(async () => {
    hooks.restrictionReadFails = false;
    await heartbeat.drainActiveRunExecutions();
  }, 60_000);

  it("fills the reuse, so the first voice turn skips the skill reconcile and the instruction copy", async () => {
    const chat = await openChat();
    const before = await footprint();
    const res = await callStart(board(OWNER));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ prepared: { skills: "filled", instructions: "filled" } });
    // It stores nothing and writes no activity.
    const after = await footprint();
    expect({ ...after, reconciles: 0, lockedReads: 0, cached: null }).toEqual({ ...before, reconciles: 0, lockedReads: 0, cached: null });
    expect(after.cached?.userId).toBe(OWNER);

    const first = await voiceTurn(chat);
    expect(readVoiceTurnClaim(first.run.runnerProfileJson)).not.toBeNull();
    expect(first.reconciled).toBe(0);
    expect(first.lockedReads).toBe(0);
    expect(first.launch.config.instructionsText).toBe("You are Leo.");
    // The chat's workspace is the one bound when the chat opened: the turn runs in the chat's own issue scope.
    expect(first.run.issueId).toBe(chat);
  });

  it("a second call for the same chat within 30 s does nothing", async () => {
    await openChat();
    expect((await callStart(board(OWNER))).status).toBe(200);
    sharedVoicePreparationCache.instructions.delete(`${companyId}:${leo}`);
    await expectNothingPrepared(() => callStart(board(OWNER)), 204);
  });

  it("an agent key is refused", async () => {
    await openChat();
    await expectNothingPrepared(() => callStart({ type: "agent", source: "agent_jwt", agentId: leo, companyId, runId: randomUUID() }), 403);
    await expectNothingPrepared(() => callStart({ type: "agent", source: "agent_key", agentId: leo, companyId }), 403);
  });

  it("a board actor without a user id is refused", async () => {
    await openChat();
    await expectNothingPrepared(() => callStart(board(undefined)), 403);
  });

  it("a person of another company is refused", async () => {
    await openChat();
    await expectNothingPrepared(() => callStart(board(OUTSIDER, [otherCompanyId])), 403);
  });

  it("a restricted person gets 404 for an agent off his list, and starts his own chat with a listed one", async () => {
    await openChat(OWNER, sam);
    await expectNothingPrepared(() => callStart(board(RESTRICTED), sam), 404);
    await openChat(RESTRICTED);
    const res = await callStart(board(RESTRICTED));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(sharedVoicePreparationCache.instructions.get(`${companyId}:${leo}`)?.userId).toBe(RESTRICTED);
  });

  it("a restriction that cannot be read answers 503 and prepares nothing (fail closed)", async () => {
    await openChat(RESTRICTED);
    hooks.restrictionReadFails = true;
    await expectNothingPrepared(() => callStart(board(RESTRICTED)), 503);
  });

  it("never starts another person's chat: his own chat is looked up by his user id", async () => {
    await openChat(OWNER);
    // The colleague has no chat with Leo; the owner's chat is not his.
    await expectNothingPrepared(() => callStart(board(COLLEAGUE)), 404);
    const ownerChats = await db.select({ id: issues.id }).from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.conversationUserId, OWNER)));
    expect(ownerChats).toHaveLength(1);
    // With his own chat it prepares with his authority, never the owner's.
    await openChat(COLLEAGUE);
    expect((await callStart(board(COLLEAGUE))).status).toBe(200);
    expect(sharedVoicePreparationCache.instructions.get(`${companyId}:${leo}`)?.userId).toBe(COLLEAGUE);
  });

  it.each([
    { name: "flag off", state: { flag: false } },
    { name: "company setting off", state: { flag: true, setting: "off" } },
    { name: "plugin disabled for the company", state: { flag: true, enabled: false } },
  ])("$name: 204 with nothing prepared", async ({ state }) => {
    await openChat();
    await setVoice(state);
    await expectNothingPrepared(() => callStart(board(OWNER)), 204);
    // The window was not used: once switched on, the same chat starts.
    await setVoice({ flag: true });
    expect((await callStart(board(OWNER))).status).toBe(200);
  });

  describe("warm start (M4e)", () => {
    let fake: ReturnType<typeof createFakeVoiceHost>;
    beforeEach(() => {
      fake = createFakeVoiceHost(path.join(home, "cred-test.env"));
      setVoiceSessionHost(fake.host);
    });
    afterEach(() => setVoiceSessionHost(null));
    const settle = async (check: () => boolean) => {
      for (let i = 0; i < 100 && !check(); i += 1) await new Promise((r) => setTimeout(r, 20));
    };

    it("at \"profile and warm\" starts the chat's process and session from server records; the voice turn carries the warm key", async () => {
      await setVoice({ flag: true, setting: "profile_and_warm" });
      const chat = await openChat();
      expect((await callStart(board(OWNER))).status).toBe(200);
      await settle(() => fake.ops().includes("newSession"));
      expect(fake.acquires).toHaveLength(1);
      expect(fake.acquires[0]!.key).toEqual({ companyId, agentId: leo, chatId: chat, personUserId: OWNER });
      const [newSession] = fake.calls.filter((c) => c.op === "newSession");
      expect(String(newSession!.args[1])).toContain("You are Leo.");
      const turn = await voiceTurn(chat);
      expect(turn.launch.voiceWarm).toEqual({ chatId: chat, personUserId: OWNER });
    });

    it("at \"profile\" starts nothing warm, and the voice turn has no warm key", async () => {
      await setVoice({ flag: true, setting: "profile" });
      const chat = await openChat();
      expect((await callStart(board(OWNER))).status).toBe(200);
      await new Promise((r) => setTimeout(r, 100));
      expect(fake.acquires).toEqual([]);
      const turn = await voiceTurn(chat);
      expect(readVoiceTurnClaim(turn.run.runnerProfileJson)).not.toBeNull();
      expect(turn.launch.voiceWarm).toBeNull();
    });

    it("a run active on the chat: the process starts and is kept, the session is not opened", async () => {
      await setVoice({ flag: true, setting: "profile_and_warm" });
      const chat = await openChat();
      await db.insert(heartbeatRuns).values({ companyId, agentId: leo, status: "running", invocationSource: "on_demand",
        scopeKind: "issue", issueId: chat, contextSnapshot: { issueId: chat } });
      expect((await callStart(board(OWNER))).status).toBe(200);
      await settle(() => fake.acquires.length > 0);
      await new Promise((r) => setTimeout(r, 50));
      expect(fake.acquires).toHaveLength(1);
      expect(fake.ops()).toEqual([]);
      await db.delete(heartbeatRuns).where(eq(heartbeatRuns.issueId, chat));
    });

    it("a run that starts on the chat during the process start: the second read keeps the process, the session is not opened (PAR-15806)", async () => {
      await setVoice({ flag: true, setting: "profile_and_warm" });
      const chat = await openChat();
      const acquire = fake.host.acquire;
      fake.host.acquire = async (input) => {
        await db.insert(heartbeatRuns).values({ companyId, agentId: leo, status: "running", invocationSource: "on_demand",
          scopeKind: "issue", issueId: chat, contextSnapshot: { issueId: chat } });
        return acquire(input);
      };
      expect((await callStart(board(OWNER))).status).toBe(200);
      await settle(() => fake.acquires.length > 0);
      await new Promise((r) => setTimeout(r, 100));
      expect(fake.acquires).toHaveLength(1);
      expect(fake.ops()).toEqual([]);
      await db.delete(heartbeatRuns).where(eq(heartbeatRuns.issueId, chat));
    });

    it("an agent paused after the checks: the re-check stops the new process", async () => {
      await setVoice({ flag: true, setting: "profile_and_warm" });
      await openChat();
      const acquire = fake.host.acquire;
      fake.host.acquire = async (input) => {
        await db.update(agents).set({ status: "paused" }).where(eq(agents.id, leo));
        return acquire(input);
      };
      expect((await callStart(board(OWNER))).status).toBe(200);
      await settle(() => fake.ops().includes("stop"));
      expect(fake.stopReason()).toBe("agent_paused");
      expect(fake.ops()).not.toContain("newSession");
      await db.update(agents).set({ status: "idle" }).where(eq(agents.id, leo));
    });
  });

  it("three fills of the same agent at once all succeed and leave one readable copy", async () => {
    const results = await Promise.all([0, 1, 2].map(() => heartbeat.prefillVoicePreparation({ companyId, agentId: leo, userId: OWNER })));
    for (const result of results) expect(result.instructions).not.toBe("skipped");
    const root = sharedVoicePreparationCache.instructions.get(`${companyId}:${leo}`)!.root;
    expect(await fs.readFile(path.join(root, "AGENTS.md"), "utf8")).toBe("You are Leo.");
  });
});
