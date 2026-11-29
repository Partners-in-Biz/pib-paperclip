import path from "node:path";
import { and, desc, eq } from "drizzle-orm";
import { agents, agentTaskSessions, heartbeatRuns, type Db } from "@paperclipai/db";
import {
  createVoiceSessionHost,
  prewarmHermesVoiceCall,
  setVoiceSessionHost,
  voiceSessionHost,
  type VoiceHostStopReason,
  type VoicePrewarmResult,
} from "@paperclipai/hermes-paperclip-adapter/server";
import { resolveDefaultAgentWorkspaceDir } from "../../home-paths.js";
import { logger } from "../../middleware/logger.js";
import { plainEnvOnly, type VoicePreparationCache } from "./voice-preparation.js";
import { readVoiceRunProfileSetting } from "./voice-run-setting.js";

/**
 * The warm voice host on the server side (plan PAR-15073 rev 4, 5.4 "Call start", "Stop"; M4e, PAR-15339).
 *
 * - One host per server process, started at server start with a state directory of this instance alone;
 *   its sweep then removes what an earlier server left.
 * - The call-start route pre-warms a chat at "profile and warm" only ({@link prewarmVoiceCall}). Every input
 *   comes from server records: the agent, the chat's saved session, whether a run is active on the chat, the
 *   chat's last workspace, the voice instruction copy. After the process is up the switches are read again.
 * - Stops the host cannot see: the company setting below "profile and warm", the instance flag off, an agent
 *   pause ({@link stopVoiceWarm}). A config change is caught at the next turn (fingerprint), else by the idle stop.
 *
 * Nothing is persisted. The host and its records live in this process and its state directory.
 */

export async function startVoiceSessionHost(input: { instanceRoot: string; upstreamUrl: string }): Promise<void> {
  const host = createVoiceSessionHost({
    stateDir: path.join(input.instanceRoot, "voice-host"),
    upstreamUrl: input.upstreamUrl,
    log: (line) => logger.info({ voiceHost: true }, line),
  });
  setVoiceSessionHost(host);
  const swept = await host.sweep();
  if (swept.killed || swept.removed) logger.info(swept, "voice host: startup sweep removed leftovers");
}

/** Stop warm processes of a scope. Never throws: a stop fault must not fail the request that switched it off. */
export async function stopVoiceWarm(scope: { companyId: string; agentId?: string } | "all", reason: VoiceHostStopReason): Promise<void> {
  const host = voiceSessionHost();
  if (!host) return;
  try {
    if (scope === "all") await host.stopAll(reason);
    else await host.stopWhere(scope, reason);
  } catch (err) {
    logger.warn({ err, scope, reason }, "voice host: stop failed");
  }
}

const ACTIVE_RUN_STATUSES = ["queued", "running"];

export type VoicePrewarmDependencies = {
  readVoiceFlag: () => Promise<boolean>;
  cache: VoicePreparationCache;
};

/** Pre-warm one chat. Null when the agent cannot run warm (not a local Hermes agent, or paused). */
export async function prewarmVoiceCall(db: Db, deps: VoicePrewarmDependencies, input: {
  companyId: string; agentId: string; chatId: string; userId: string; callStartedAt?: number;
}): Promise<VoicePrewarmResult | null> {
  if (!voiceSessionHost()) return null;
  const readAgent = async () => (await db.select().from(agents)
    .where(and(eq(agents.companyId, input.companyId), eq(agents.id, input.agentId))))[0] ?? null;
  const agent = await readAgent();
  if (!agent || agent.adapterType !== "hermes_local" || agent.status === "paused" || agent.status === "terminated") return null;

  const [session] = await db.select({ params: agentTaskSessions.sessionParamsJson }).from(agentTaskSessions).where(and(
    eq(agentTaskSessions.companyId, input.companyId), eq(agentTaskSessions.agentId, input.agentId),
    eq(agentTaskSessions.adapterType, agent.adapterType), eq(agentTaskSessions.taskKey, input.chatId)));
  const savedSessionId = typeof session?.params?.sessionId === "string" && session.params.sessionId.trim()
    ? session.params.sessionId.trim() : null;
  const runs = await db.select({ status: heartbeatRuns.status, context: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.agentId, input.agentId), eq(heartbeatRuns.issueId, input.chatId)))
    .orderBy(desc(heartbeatRuns.createdAt)).limit(20);
  const runActive = runs.some((run) => ACTIVE_RUN_STATUSES.includes(run.status));
  // The cwd the chat's next run gets: its last run's workspace, else the agent's default workspace.
  const lastCwd = runs.map((run) => (run.context as { paperclipWorkspace?: { cwd?: unknown } } | null)?.paperclipWorkspace?.cwd)
    .find((cwd): cwd is string => typeof cwd === "string" && path.isAbsolute(cwd));

  const config = (agent.adapterConfig ?? {}) as Record<string, unknown>;
  const copy = deps.cache.instructions.get(`${agent.companyId}:${agent.id}`);
  const instructionsFilePath = copy
    ? path.join(copy.root, copy.entryFile)
    : typeof config.instructionsFilePath === "string" ? config.instructionsFilePath : null;

  return prewarmHermesVoiceCall({
    key: { companyId: input.companyId, agentId: input.agentId, chatId: input.chatId, personUserId: input.userId },
    config: { ...config, env: plainEnvOnly(config.env) },
    agent: { id: agent.id, companyId: agent.companyId, name: agent.name },
    instructionsFilePath,
    cwd: lastCwd ?? resolveDefaultAgentWorkspaceDir(agent.id),
    savedSessionId,
    runActive,
    callStartedAt: input.callStartedAt,
    // A pause or switch-off can land between the checks above and the process start.
    recheck: async () => {
      const current = await readAgent();
      if (!current || current.status === "paused" || current.status === "terminated") return "agent_paused";
      if (!(await deps.readVoiceFlag())) return "switched_off";
      return (await readVoiceRunProfileSetting(db, input.companyId)) === "profile_and_warm" ? null : "switched_off";
    },
  });
}
