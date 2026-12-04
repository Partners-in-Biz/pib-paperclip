import path from "node:path";
import { and, desc, eq } from "drizzle-orm";
import { agents, agentTaskSessions, heartbeatRuns, type Db } from "@paperclipai/db";
import {
  createVoiceSessionHost,
  prewarmHermesVoiceCall,
  setVoiceSessionHost,
  stopVoiceWarmChats,
  voiceSessionHost,
  type VoiceHostStopReason,
  type VoicePrewarmResult,
} from "@paperclipai/hermes-paperclip-adapter/server";
import { resolveDefaultAgentWorkspaceDir } from "../../home-paths.js";
import { logger } from "../../middleware/logger.js";
import { plainEnvOnly, type VoicePreparationCache } from "./voice-preparation.js";
import { resolveVoiceRunProfile, voiceRunAdapterConfig } from "./voice-run-profile.js";
import { readVoiceRunProfileSetting } from "./voice-run-setting.js";
import { companyMayUseHostAiLogin } from "../host-ai-login-policy.js";

/**
 * The warm voice host on the server side (plan PAR-15073 rev 4, 5.4 "Call start", "Stop"; M4e, PAR-15339).
 *
 * - One host per server process, started at server start with a state directory of this instance alone;
 *   its sweep then removes what an earlier server left.
 * - The call-start route pre-warms a chat at "profile and warm" only ({@link prewarmVoiceCall}). Every input
 *   comes from server records: the agent, the chat's saved session, whether a run is active on the chat, the
 *   chat's last workspace, the voice instruction copy. After the process is up the switches and "run active"
 *   are read again (PAR-15806).
 * - Stops the host cannot see: the company setting below "profile and warm", the instance flag off, the board's
 *   agent pause ({@link stopVoiceWarm}). Other pauses (plugin, managed agent, import, the budget hard-stop of the
 *   company) start no run, so no turn reaches the process and the host's idle stop ends it. A changed config part,
 *   Hermes command or home is caught at the next turn (the adapter compares every start input), else by the idle stop.
 * - Server stop closes the host ({@link closeVoiceSessionHost}); the next start's sweep covers a crash.
 *
 * Nothing is persisted. The host and its records live in this process and its state directory.
 */

/**
 * Server start. Never throws, so startup goes on without voice: a host that cannot be made leaves no host
 * (every voice turn runs cold); a failed sweep keeps the host and logs it (the next start sweeps again).
 */
export async function startVoiceSessionHost(input: { instanceRoot: string; upstreamUrl: string }): Promise<void> {
  let host: ReturnType<typeof createVoiceSessionHost>;
  try {
    host = createVoiceSessionHost({
      stateDir: path.join(input.instanceRoot, "voice-host"),
      upstreamUrl: input.upstreamUrl,
      log: (line) => logger.info({ voiceHost: true }, line),
    });
  } catch (err) {
    logger.warn({ err }, "voice host: could not start; voice turns run cold");
    return;
  }
  setVoiceSessionHost(host);
  try {
    const swept = await host.sweep();
    if (swept.killed || swept.removed) logger.info(swept, "voice host: startup sweep removed leftovers");
  } catch (err) {
    logger.warn({ err }, "voice host: startup sweep failed");
  }
}

/** Server stop: every warm process ends with the server. Never throws. */
export async function closeVoiceSessionHost(): Promise<void> {
  const host = voiceSessionHost();
  if (!host) return;
  setVoiceSessionHost(null);
  try {
    await host.close();
  } catch (err) {
    logger.warn({ err }, "voice host: close failed");
  }
}

/**
 * Stop warm processes of a scope, and forget its chats, released ones too, so no reload starts a process
 * after it (M4g). Never throws: a stop fault must not fail the request that switched it off.
 */
export async function stopVoiceWarm(scope: { companyId: string; agentId?: string } | "all", reason: VoiceHostStopReason): Promise<void> {
  if (!voiceSessionHost()) return;
  try {
    await stopVoiceWarmChats(scope, reason);
  } catch (err) {
    logger.warn({ err, scope, reason }, "voice host: stop failed");
  }
}

const ACTIVE_RUN_STATUSES = ["queued", "running"];

/**
 * The agent's env as a turn gets it, without a secret: plain strings, and the values of `plain` bindings
 * (the stored form, e.g. `HERMES_HOME: {type: "plain", value}`). Secret references are left out. Without
 * the bindings the call start would read another Hermes home than the turn, and the turn would stop the
 * process as `config_changed` (PAR-15552).
 */
export function plainEnvValues(env: unknown): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [key, binding] of Object.entries(typeof env === "object" && env !== null ? env : {})) {
    if (typeof binding === "string") values[key] = binding;
    else if (typeof binding === "object" && binding !== null && (binding as { type?: unknown }).type === "plain"
      && typeof (binding as { value?: unknown }).value === "string") values[key] = (binding as { value: string }).value;
  }
  return values;
}

/**
 * The config a voice turn of this agent runs with, for the call start: plain env values only, and the
 * voice run profile on top (model, reasoning, turn limit), as the heartbeat applies it to the turn. The
 * adapter opens the warm session with the route this config gives (PAR-15552), so the turn finds it.
 */
export function voicePrewarmConfig(adapterType: string, config: Record<string, unknown>): Record<string, unknown> {
  const plain = { ...config, env: plainEnvValues(config.env) };
  const profile = resolveVoiceRunProfile({ voiceRunProfile: "profile_and_warm" });
  return profile ? { ...plain, ...voiceRunAdapterConfig(profile, { adapterType, config: plain }) } : plain;
}

export type VoicePrewarmDependencies = {
  readVoiceFlag: () => Promise<boolean>;
  cache: VoicePreparationCache;
};

/** Pre-warm one chat. Null when the agent cannot run warm (not a local Hermes agent, or paused). */
export async function prewarmVoiceCall(db: Db, deps: VoicePrewarmDependencies, input: {
  companyId: string; agentId: string; chatId: string; userId: string; callStartedAt?: number;
}): Promise<VoicePrewarmResult | null> {
  if (!voiceSessionHost()) return null;
  try {
    if (!(await companyMayUseHostAiLogin(db, input.companyId))) {
      logger.warn({ companyId: input.companyId, agentId: input.agentId, reason: "host_ai_login_not_allowed" }, "voice host: prewarm refused by company host AI login policy");
      return null;
    }
  } catch (err) {
    logger.warn({ err, companyId: input.companyId, agentId: input.agentId, reason: "host_ai_login_policy_unavailable" }, "voice host: prewarm refused because host AI login policy could not be read");
    return null;
  }
  const readAgent = async () => (await db.select().from(agents)
    .where(and(eq(agents.companyId, input.companyId), eq(agents.id, input.agentId))))[0] ?? null;
  const agent = await readAgent();
  if (!agent || agent.adapterType !== "hermes_local" || agent.status === "paused" || agent.status === "terminated") return null;

  const [session] = await db.select({ params: agentTaskSessions.sessionParamsJson }).from(agentTaskSessions).where(and(
    eq(agentTaskSessions.companyId, input.companyId), eq(agentTaskSessions.agentId, input.agentId),
    eq(agentTaskSessions.adapterType, agent.adapterType), eq(agentTaskSessions.taskKey, input.chatId)));
  const savedSessionId = typeof session?.params?.sessionId === "string" && session.params.sessionId.trim()
    ? session.params.sessionId.trim() : null;
  const readRuns = () => db.select({ status: heartbeatRuns.status, context: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.agentId, input.agentId), eq(heartbeatRuns.issueId, input.chatId)))
    .orderBy(desc(heartbeatRuns.createdAt)).limit(20);
  const anyActive = (rows: Array<{ status: string }>) => rows.some((run) => ACTIVE_RUN_STATUSES.includes(run.status));
  const runs = await readRuns();
  const runActive = anyActive(runs);
  // The cwd the chat's next run gets: its last run's workspace, else the agent's default workspace.
  const lastCwd = runs.map((run) => (run.context as { paperclipWorkspace?: { cwd?: unknown } } | null)?.paperclipWorkspace?.cwd)
    .find((cwd): cwd is string => typeof cwd === "string" && path.isAbsolute(cwd));

  const config = (agent.adapterConfig ?? {}) as Record<string, unknown>;
  // The cache is person-bound: another person's copy is never used for this person's session.
  const cached = deps.cache.instructions.get(`${agent.companyId}:${agent.id}`);
  const copy = cached && cached.userId === input.userId ? cached : undefined;
  const instructionsFilePath = copy
    ? path.join(copy.root, copy.entryFile)
    : typeof config.instructionsFilePath === "string" ? config.instructionsFilePath : null;

  return prewarmHermesVoiceCall({
    key: { companyId: input.companyId, agentId: input.agentId, chatId: input.chatId, personUserId: input.userId },
    config: voicePrewarmConfig(agent.adapterType, config),
    agent: { id: agent.id, companyId: agent.companyId, name: agent.name },
    instructionsFilePath,
    cwd: lastCwd ?? resolveDefaultAgentWorkspaceDir(agent.id),
    savedSessionId,
    runActive,
    // PAR-15806: a run that started during the reads and the process start must not find the session
    // loaded beside it, so "run active" is read again just before the session opens.
    readRunActive: async () => anyActive(await readRuns()),
    callStartedAt: input.callStartedAt,
    // A pause or switch-off can land between the checks above and the process start.
    recheck: async () => {
      try {
        if (!(await companyMayUseHostAiLogin(db, input.companyId))) return "switched_off";
      } catch {
        return "switched_off";
      }
      const current = await readAgent();
      if (!current || current.status === "paused" || current.status === "terminated") return "agent_paused";
      if (!(await deps.readVoiceFlag())) return "switched_off";
      return (await readVoiceRunProfileSetting(db, input.companyId)) === "profile_and_warm" ? null : "switched_off";
    },
  });
}
