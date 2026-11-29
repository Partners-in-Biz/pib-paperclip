import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents, authUsers, issues, projects, companies, companyMemberships, companySecretBindings, createDb, heartbeatRuns, pluginCompanySettings, plugins,
} from "@paperclipai/db";
import { issueRoutes } from "../../routes/issues.js";
import { errorHandler } from "../../middleware/index.js";
import { heartbeatService } from "../heartbeat.js";
import { instanceSettingsService } from "../instance-settings.js";
import { agentInstructionsService, resolveManagedInstructionsRoot } from "../agent-instructions.js";
import { companySkillService } from "../company-skills.js";
import { secretService } from "../secrets.js";
import { ensureHumanRoleDefaultGrants } from "../principal-access-compatibility.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { enrichWakeContextSnapshot } from "./run-preparation.js";
import { VOICE_PLUGIN_KEY } from "./voice-run-setting.js";
import { readVoiceTurnClaim } from "./voice-turn.js";
import { sharedVoicePreparationCache, VOICE_INSTRUCTION_COPY_GUIDANCE } from "./voice-preparation.js";

/**
 * PAR-15303 (plan PAR-15073 rev 4, 5.4 "Light preparation", D5, 7 "Stage 2, preparation"): what a voice turn and a
 * typed turn prepare, through the assembled heartbeat: the real comment route, the real claim and the real phases.
 * The adapter only records what it was started with. Two phase boundaries are counted: the full skill reconcile
 * (`withRuntimeSkillEntries`) and the locked read of the agent's canonical files (`agentFileStore().locked`).
 */

type Launch = { config: Record<string, unknown>; context: Record<string, unknown> };
const hooks = vi.hoisted(() => ({
  wakes: [] as Array<{ agentId: string; options: Record<string, unknown> }>,
  launches: new Map<string, { config: Record<string, unknown>; context: Record<string, unknown> }>(),
  reconciles: 0,
  lockedReads: 0,
}));

vi.mock("../../adapters/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../adapters/index.js")>();
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      supportsInstructionsBundle: true,
      execute: async (ctx: { runId: string; config: Record<string, unknown>; context: Record<string, unknown> }) => {
        const instructions = typeof ctx.config.instructionsFilePath === "string"
          ? await fs.readFile(ctx.config.instructionsFilePath, "utf8").catch(() => null) : null;
        hooks.launches.set(ctx.runId, structuredClone({ config: { ...ctx.config, instructionsText: instructions }, context: ctx.context }));
        return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Light preparation test run.",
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
const SECRET_VALUE = `voice-secret-${randomUUID()}`;

describe("voice light preparation database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => expect(support.supported).toBe(true));
});

(support.supported ? describe : describe.skip)("voice light preparation", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let companyId: string;
  let leo: string;
  let skillDir: string;
  let home: string;
  const previousHome = process.env.PAPERCLIP_HOME;
  const previousInstance = process.env.PAPERCLIP_INSTANCE_ID;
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
  async function queuedRun() {
    const wake = hooks.wakes.at(-1)!;
    const contextSnapshot = enrichWakeContextSnapshot({
      contextSnapshot: { ...((wake.options.contextSnapshot as Record<string, unknown>) ?? {}) },
      reason: (wake.options.reason as string) ?? null, source: wake.options.source as never,
      triggerDetail: (wake.options.triggerDetail ?? null) as never, payload: (wake.options.payload as Record<string, unknown>) ?? null,
    }).contextSnapshot;
    const [row] = await db.insert(heartbeatRuns).values({
      companyId, agentId: wake.agentId, status: "queued", invocationSource: String(wake.options.source ?? "on_demand"),
      triggerDetail: (wake.options.triggerDetail as string) ?? null, scopeKind: "issue", issueId: String(contextSnapshot.issueId),
      contextSnapshot, responsibleUserId: OWNER,
    }).returning();
    return row!;
  }
  /** One turn in the chat, run to the end; returns the run, the launch and the phase counters it added. */
  async function turn(kind: "voice" | "typed", chatId: string) {
    const before = { reconciles: hooks.reconciles, lockedReads: hooks.lockedReads };
    const res = await request(app()).post(`/api/issues/${chatId}/comments`).send({
      clientRequestId: randomUUID(), body: "What is on my list today?", ...(kind === "voice" ? { metadata: VOICE } : {}),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const run = await queuedRun();
    expect((await heartbeat.resumeQueuedRunsForAgent(companyId, leo)).map((row) => row.id)).toEqual([run.id]);
    await heartbeat.drainActiveRunExecutions();
    const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    const launch = hooks.launches.get(run.id) as Launch | undefined;
    expect(launch, finished?.error ?? "adapter not started").toBeDefined();
    return { run: finished!, launch: launch!, reconciled: hooks.reconciles - before.reconciles,
      lockedReads: hooks.lockedReads - before.lockedReads };
  }
  const env = (launch: Launch) => (launch.config.env ?? {}) as Record<string, string>;

  async function setVoice(flag: boolean, setting = "profile") {
    await instanceSettingsService(db).updateExperimental({ enableAgentChat: true, enableVoiceRunProfile: flag });
    await db.delete(pluginCompanySettings).where(eq(pluginCompanySettings.companyId, companyId));
    const [plugin] = await db.select().from(plugins).where(eq(plugins.pluginKey, VOICE_PLUGIN_KEY));
    await db.insert(pluginCompanySettings).values({ pluginId: plugin!.id, companyId, enabled: true, settingsJson: { voiceRunProfile: setting } });
  }

  beforeAll(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-voice-prep-home-"));
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "voice-light-preparation-test";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-voice-prep-");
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
    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = previousHome;
    if (previousInstance === undefined) delete process.env.PAPERCLIP_INSTANCE_ID; else process.env.PAPERCLIP_INSTANCE_ID = previousInstance;
    await fs.rm(home, { recursive: true, force: true });
  });
  beforeEach(async () => {
    hooks.wakes.length = 0;
    hooks.launches.clear();
    const [company] = await db.insert(companies).values({
      name: "Voice light preparation", issuePrefix: `L${randomUUID().slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false,
    }).returning();
    companyId = company!.id;
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: OWNER, status: "active", membershipRole: "operator" });
    await ensureHumanRoleDefaultGrants(db, { companyId, principalId: OWNER, membershipRole: "operator", grantedByUserId: null });
    const secret = await secretService(db).create(companyId, { name: `Voice secret ${randomUUID()}`, provider: "local_encrypted", value: SECRET_VALUE });
    // Local skill imports must come from the company's managed skills root.
    skillDir = path.join(home, "instances", "voice-light-preparation-test", "skills", companyId, "voice-notes");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(skillDir, "SKILL.md"), "---\nname: voice-notes\ndescription: Notes for voice turns.\n---\n\n# Voice notes\n\nVersion one.\n");
    const imported = await companySkillService(db).importFromSource(companyId, skillDir);
    const skillKey = (imported as { imported: Array<{ key: string }> }).imported[0]!.key;
    const [agent] = await db.insert(agents).values({ companyId, name: "Leo", role: "engineer", status: "idle", adapterType: "hermes_local",
      adapterConfig: {
        model: "claude-opus-5-5", persistSession: true,
        env: { PLAIN_MARKER: { type: "plain", value: "plain-ok" }, VOICE_SECRET: { type: "secret_ref", secretId: secret.id } },
        paperclipSkillSync: { desiredSkills: [skillKey] },
      }, permissions: {},
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true, maxConcurrentRuns: 2 } } }).returning();
    leo = agent!.id;
    await db.insert(companySecretBindings).values({ companyId, secretId: secret.id, targetType: "agent", targetId: leo, configPath: "env.VOICE_SECRET" });
    const bundle = await agentInstructionsService(db).materializeManagedBundle(agent!, {
      "AGENTS.md": "You are Leo. Version one.", "refs/notes.md": "Reference notes.",
    }, { entryFile: "AGENTS.md" });
    await db.update(agents).set({ adapterConfig: bundle.adapterConfig }).where(eq(agents.id, leo));
    await setVoice(true);
  });
  afterEach(async () => {
    await heartbeat.drainActiveRunExecutions();
  }, 60_000);

  it("a voice turn's process has no secret env value while a typed turn on the same agent has them all", async () => {
    const chat = await openChat();
    // A second secret site: the project's own env, resolved through `projectEnv`.
    const [secretRow] = await db.select().from(companySecretBindings).where(and(eq(companySecretBindings.companyId, companyId), eq(companySecretBindings.targetId, leo)));
    const [project] = await db.insert(projects).values({ companyId, name: "Voice project",
      env: { PROJECT_SECRET: { type: "secret_ref", secretId: secretRow!.secretId }, PROJECT_PLAIN: { type: "plain", value: "project-ok" } } }).returning();
    await db.insert(companySecretBindings).values({ companyId, secretId: secretRow!.secretId, targetType: "project", targetId: project!.id, configPath: "env.PROJECT_SECRET" });
    await db.update(issues).set({ projectId: project!.id }).where(eq(issues.id, chat));
    const voice = await turn("voice", chat);
    expect(readVoiceTurnClaim(voice.run.runnerProfileJson)).not.toBeNull();
    expect(env(voice.launch).PLAIN_MARKER).toBe("plain-ok");
    expect(env(voice.launch)).not.toHaveProperty("VOICE_SECRET");
    expect(env(voice.launch)).not.toHaveProperty("PROJECT_SECRET");
    expect(env(voice.launch).PROJECT_PLAIN).toBe("project-ok");
    expect(JSON.stringify(voice.launch)).not.toContain(SECRET_VALUE);
    expect(voice.run.contextSnapshot).not.toHaveProperty("paperclipSecrets");
    // GitHub environment and launchers are skipped.
    expect(env(voice.launch)).not.toHaveProperty("PAPERCLIP_GITHUB_AUTH_MODE");
    expect(voice.launch.context).not.toHaveProperty("githubAuthenticationMode");

    const typed = await turn("typed", chat);
    expect(readVoiceTurnClaim(typed.run.runnerProfileJson)).toBeNull();
    expect(env(typed.launch).VOICE_SECRET).toBe(SECRET_VALUE);
    expect(env(typed.launch).PROJECT_SECRET).toBe(SECRET_VALUE);
    expect(env(typed.launch).PLAIN_MARKER).toBe("plain-ok");
    expect(env(typed.launch).PAPERCLIP_GITHUB_AUTH_MODE).toBeDefined();
    // Nothing decrypted is held between runs.
    expect(JSON.stringify(sharedVoicePreparationCache.snapshot())).not.toContain(SECRET_VALUE);
  });

  it("a second voice turn with unchanged skills and instructions skips the reused phases", async () => {
    const chat = await openChat();
    const first = await turn("voice", chat);
    expect(first.reconciled).toBe(1);
    expect(first.lockedReads).toBe(1);
    const second = await turn("voice", chat);
    expect(second.reconciled).toBe(0);
    expect(second.lockedReads).toBe(0);
    expect(second.launch.config.instructionsFilePath).toBe(first.launch.config.instructionsFilePath);
    expect(second.launch.config.instructionsText).toBe("You are Leo. Version one.");
    expect(second.run.contextSnapshot?.skillVersions).toEqual(first.run.contextSnapshot?.skillVersions);
    expect(String(second.launch.config.paperclipTaskMarkdown ?? second.launch.context.paperclipTaskMarkdown ?? ""))
      .toContain(VOICE_INSTRUCTION_COPY_GUIDANCE);
    // The chat's workspace: the same bound execution workspace on both turns.
    expect(second.run.contextSnapshot?.executionWorkspaceId ?? null).toBe(first.run.contextSnapshot?.executionWorkspaceId ?? null);
  });

  it("a changed instruction file or skill version is picked up on the next voice turn", async () => {
    const chat = await openChat();
    const first = await turn("voice", chat);
    // The canonical files change on disk, as a saved edit leaves them.
    const [agent] = await db.select().from(agents).where(eq(agents.id, leo));
    await fs.writeFile(path.join(resolveManagedInstructionsRoot(agent!), "AGENTS.md"), "You are Leo. Version two.");
    await fs.writeFile(path.join(skillDir, "SKILL.md"), "---\nname: voice-notes\ndescription: Notes for voice turns.\n---\n\n# Voice notes\n\nVersion two.\n");
    const next = await turn("voice", chat);
    expect(next.reconciled).toBe(1);
    expect(next.lockedReads).toBe(1);
    expect(next.launch.config.instructionsText).toBe("You are Leo. Version two.");
    expect(next.launch.config.instructionsFilePath).not.toBe(first.launch.config.instructionsFilePath);
    expect(next.run.contextSnapshot?.skillVersions).not.toEqual(first.run.contextSnapshot?.skillVersions);
  });

  it("a typed turn's preparation is unchanged: full reconcile and its own working copy every turn", async () => {
    const chat = await openChat();
    const first = await turn("typed", chat);
    const second = await turn("typed", chat);
    for (const typed of [first, second]) {
      expect(typed.reconciled).toBe(1);
      expect(String(typed.launch.config.instructionsFilePath)).toContain(path.join("file-sync", "runs"));
      expect(env(typed.launch).VOICE_SECRET).toBe(SECRET_VALUE);
    }
  });

  it("with the switches off a spoken turn prepares exactly as a typed turn does today", async () => {
    const chat = await openChat();
    for (const [flag, setting] of [[false, "profile"], [true, "off"]] as const) {
      await setVoice(flag, setting);
      const spoken = await turn("voice", chat);
      expect(readVoiceTurnClaim(spoken.run.runnerProfileJson)).toBeNull();
      expect(spoken.reconciled).toBe(1);
      expect(env(spoken.launch).VOICE_SECRET).toBe(SECRET_VALUE);
      expect(env(spoken.launch).PAPERCLIP_GITHUB_AUTH_MODE).toBeDefined();
      expect(String(spoken.launch.config.instructionsFilePath)).toContain(path.join("file-sync", "runs"));
    }
  });

  it("the call-start entry point fills the reuse for a chat without a run", async () => {
    expect(await heartbeat.prefillVoicePreparation({ companyId, agentId: leo, userId: OWNER }))
      .toEqual({ skills: "filled", instructions: "filled" });
    expect(await heartbeat.prefillVoicePreparation({ companyId, agentId: leo, userId: OWNER }))
      .toEqual({ skills: "reused", instructions: "reused" });
    const voice = await turn("voice", await openChat());
    expect(voice.reconciled).toBe(0);
    expect(voice.lockedReads).toBe(0);
    expect(voice.launch.config.instructionsText).toBe("You are Leo. Version one.");
    expect(JSON.stringify(sharedVoicePreparationCache.snapshot())).not.toContain(SECRET_VALUE);
  });

  /**
   * Opt-in measurement (`VOICE_PREP_MEASURE=1`): the preparation spans of turn 2, typed and voice, idle and under a
   * synthetic main-thread load of about 70 %. Prints a table; asserts nothing about the numbers.
   */
  it.runIf(process.env.VOICE_PREP_MEASURE === "1")("measure: preparation spans of the second turn, typed and voice", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:1";
    const exporter = new InMemorySpanExporter();
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }));
    const rows: Array<Record<string, number | string>> = [];
    const load = (busyMs: number) => {
      const timer = setInterval(() => { const end = Date.now() + busyMs; while (Date.now() < end) { /* busy */ } }, 100);
      return () => clearInterval(timer);
    };
    for (const [label, busyMs] of [["idle", 0], ["load70", 70]] as const) {
      for (const kind of ["typed", "voice"] as const) {
        const chat = await openChat();
        await turn(kind, chat);
        exporter.reset();
        const stop = busyMs ? load(busyMs) : () => undefined;
        const started = Date.now();
        await turn(kind, chat);
        const wall = Date.now() - started;
        stop();
        const spans = exporter.getFinishedSpans().filter((span) => span.name.startsWith("heartbeat.prepare."));
        const ms = (names: string[]) => Math.round(spans.filter((span) => names.includes(span.name.slice("heartbeat.prepare.".length)))
          .reduce((sum, span) => sum + (span.endTime[0] - span.startTime[0]) * 1e3 + (span.endTime[1] - span.startTime[1]) / 1e6, 0));
        rows.push({ load: label, turn: kind, wallMs: wall, workspace: ms(["workspace", "workspace_validation"]),
          skills: ms(["configuration_skills"]), instructions: ms(["instructions"]), secrets: ms(["configuration_secrets"]),
          github: ms(["github_environment", "github_launchers"]) });
        if (process.env.VOICE_PREP_MEASURE_DETAIL === "1") await fs.appendFile(process.env.VOICE_PREP_MEASURE_OUT!, `${label} ${kind} ` + spans.map((span) => `${span.name.slice(18)}=${Math.round((span.endTime[0] - span.startTime[0]) * 1e3 + (span.endTime[1] - span.startTime[1]) / 1e6)}`).join(" ") + "\n");
      }
    }
    await fs.appendFile(process.env.VOICE_PREP_MEASURE_OUT!, `${JSON.stringify(rows)}\n`);
  }, 240_000);
});
