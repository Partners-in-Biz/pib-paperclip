import { and, desc, eq } from "drizzle-orm";
import { agentConfigRevisions, type Db, type agents, type agentTaskSessions, type heartbeatRuns, type issues, type projects } from "@paperclipai/db";
import type { AiConnectionBinding, AiRuntimeConnectionBinding } from "@paperclipai/shared";
import type { AdapterWarmSessionReleaseResult } from "@paperclipai/adapter-utils";
import { getServerAdapter } from "../../adapters/index.js";
import { logger } from "../../middleware/logger.js";
import type { prepareManagedAiRuntime } from "../ai-connection-runtime.js";
import { aiConnectionSessionCompatibilityInputs, managedAiSessionIdentityCompatible } from "../ai-connection-session.js";
import { createNativeSessionHandoffLoader, currentRequestHistoryCommentIds } from "../native-runtime/native-session-handoff.js";
import { agentInstructionsService } from "../agent-instructions.js";
import {
  describeSessionResetReason, shouldResetTaskSessionForWake, isCanonicalSessionIdForAdapter,
  normalizeResumeParamsForAdapter, normalizeSessionParams, requiresCanonicalSessionIds,
  truncateDisplayId, type createHeartbeatRunState, type getAdapterSessionCodec,
} from "./run-state.js";
import { sessionCheckpointResumeEnabled } from "@paperclipai/adapter-utils/server-utils";
import {
  attachPaperclipSessionMetadataToSessionParams,
  buildEffectiveRunSessionConfigMetadata, readConfigFingerprintFromSessionParams,
  readConfiguredModelFromAdapterConfig, resolveTaskSessionConfigFreshness,
  stripPaperclipSessionMetadataFromSessionParams, type EffectiveRunSessionConfigMetadata,
} from "./workspaces.js";
import type { HeartbeatWorkspacePreparationInput, prepareHeartbeatWorkspace } from "./workspace-preparation.js";
import type { prepareHeartbeatTaskContext } from "./task-context.js";
import { isVoiceWarmRun } from "./voice-run-profile.js";

type RunState = ReturnType<typeof createHeartbeatRunState>;
type WorkspaceInput = HeartbeatWorkspacePreparationInput;
type PreparedWorkspace = Awaited<ReturnType<typeof prepareHeartbeatWorkspace>>;
type TaskContext = Awaited<ReturnType<typeof prepareHeartbeatTaskContext>>;
type SessionMetadataInput = Parameters<typeof buildEffectiveRunSessionConfigMetadata>[0];
type ManagedAiRuntime = Awaited<ReturnType<typeof prepareManagedAiRuntime>>;
type TaskSession = typeof agentTaskSessions.$inferSelect | null;
type SessionCodec = ReturnType<typeof getAdapterSessionCodec>;

export interface HeartbeatSessionPreparationInput {
  run: Pick<typeof heartbeatRuns.$inferSelect, "createdAt"> & { id?: string };
  agent: typeof agents.$inferSelect;
  task: {
    context: Record<string, unknown>;
    issueRef: Pick<typeof issues.$inferSelect, "id"> | null;
    issueContext: Pick<typeof issues.$inferSelect, "updatedAt"> | null;
    taskProjectContext: Pick<typeof projects.$inferSelect, "env"> | null;
    workspaceProjectContext: Pick<typeof projects.$inferSelect, "updatedAt"> | null;
    wakeCommentId: string | null;
    acceptedPlanContinuationWake: boolean;
    acceptedPlanWakeRoutingDecision: unknown;
  };
  session: {
    taskSession: TaskSession;
    taskSessionDecodedParams: Record<string, unknown> | null;
    explicitResumeSessionParams: Record<string, unknown> | null;
    explicitResumeSessionDisplayId: string | null;
    sessionCodec: SessionCodec;
  };
  config: {
    runtimeConfig: Record<string, unknown>;
    /**
     * The config the session is judged and saved by, when it differs from the run's (a voice turn's
     * profile, Voice M3b). Defaults to `runtimeConfig`.
     */
    sessionAdapterConfig?: Record<string, unknown>;
    agentIdentity: { keyId: string } | undefined;
    issueAssigneeOverrides: unknown;
    originalAiIssueOverrides: unknown;
    managedAiRuntime: ManagedAiRuntime | undefined;
    aiBinding: AiConnectionBinding | undefined;
    requestedAiBinding: AiRuntimeConnectionBinding | undefined;
    secretManifest: SessionMetadataInput["secretManifest"];
    runtimeSkillEntries: SessionMetadataInput["runtimeSkills"];
    routineEnvContext: { env: unknown };
  };
  workspace: Pick<WorkspaceInput["policy"], "requestedExecutionWorkspaceMode" | "effectiveExecutionWorkspaceMode" | "projectExecutionWorkspacePolicy" | "issueExecutionWorkspaceSettings" | "executionPolicy"> & {
    requestedReusableExecutionWorkspaceConfig: NonNullable<WorkspaceInput["reuse"]["reusableExistingExecutionWorkspace"]>["config"] | null;
    reusableExistingExecutionWorkspace: WorkspaceInput["reuse"]["reusableExistingExecutionWorkspace"];
  };
  environment: Pick<WorkspaceInput["environment"], "environmentResolution" | "selectedEnvironmentId" | "selectedEnvironmentForConfig">;
  getLatestAgentConfigRevision: RunState["getLatestAgentConfigRevision"];
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

// PAR-6227: harness checkpoint resume. A same-issue re-wake keeps its task
// session (and a mid-run checkpoint survives a kill) so the agent continues
// from where it was instead of rerunning the whole task. Off with
// PAPERCLIP_SESSION_CHECKPOINT=0.

/**
 * issue_assigned resets the session so a brand-new pickup does not inherit
 * another ticket. A same-issue re-wake already has a task session; discarding
 * it starts the whole task over. forceFreshSession still wins.
 */
export function shouldKeepTaskSessionCheckpoint(
  contextSnapshot: Record<string, unknown> | null | undefined,
  hasExistingTaskSession: boolean,
) {
  if (!hasExistingTaskSession) return false;
  if (contextSnapshot?.forceFreshSession === true) return false;
  return readNonEmptyString(contextSnapshot?.wakeReason) === "issue_assigned";
}

/**
 * Adapters key only on paperclipCheckpointResume. Set it when the flag is on and
 * the wake rotates with a handoff or keeps a task session; with the flag off the
 * key is removed so every adapter takes the old full-brief path.
 */
export function applyCheckpointResumeContext(
  context: Record<string, unknown>,
  input: { enabled: boolean; rotated: boolean; keptCheckpoint: boolean },
) {
  if (input.enabled && (input.rotated || input.keptCheckpoint)) {
    context.paperclipCheckpointResume = true;
  } else {
    delete context.paperclipCheckpointResume;
  }
}

export type EarlySessionCheckpoint = {
  params: Record<string, unknown>;
  displayId: string;
};

/** Params for the task-session row written when an adapter reports its session id mid-run. */
export function buildEarlySessionCheckpoint(input: {
  enabled: boolean;
  adapterType: string;
  sessionId: string;
  cwd: string | null;
  configuredModel: Parameters<typeof attachPaperclipSessionMetadataToSessionParams>[1];
  sessionConfigMetadata: Parameters<typeof attachPaperclipSessionMetadataToSessionParams>[2];
}): EarlySessionCheckpoint | null {
  if (!input.enabled) return null;
  if (!isCanonicalSessionIdForAdapter(input.adapterType, input.sessionId)) return null;
  const displayId = truncateDisplayId(input.sessionId);
  if (!displayId) return null;
  const params = attachPaperclipSessionMetadataToSessionParams(
    { sessionId: input.sessionId, ...(input.cwd ? { cwd: input.cwd } : {}) },
    input.configuredModel,
    input.sessionConfigMetadata,
  );
  if (!params) return null;
  return { params, displayId };
}

/** A failed run that returned no session id keeps the checkpoint written mid-run. */
export function selectPersistedEarlyCheckpoint(
  early: EarlySessionCheckpoint | null,
  nextSessionState: { params: unknown; displayId: unknown },
): EarlySessionCheckpoint | null {
  return early && !nextSessionState.params && !nextSessionState.displayId ? early : null;
}

/** A mid-run checkpoint must survive a kill that never returns a new session id. */
export function shouldClearTaskSessionAfterRun(input: {
  clearSession: boolean;
  hasNextSession: boolean;
  hasEarlyCheckpoint: boolean;
}) {
  if (input.clearSession) return true;
  return !input.hasNextSession && !input.hasEarlyCheckpoint;
}

/**
 * Voice M4g, one session owner at a time (plan PAR-15073 5.4 "Session ownership"): before a run resumes
 * a task's session, a warm process that holds that session gives it up. Every run on the task does this
 * (typed, cold voice, retry, recovery) except a claimed warm voice turn, whose adapter owns the warm path;
 * a session reset always does. Never throws: the run then goes on the normal way. An exit the adapter
 * could not confirm is logged and returned, never reported as released.
 */
export async function releaseWarmSessionForRun(input: {
  runId: string | null;
  agent: Pick<typeof agents.$inferSelect, "id" | "companyId" | "adapterType">;
  taskKey: string | null;
  warmVoiceTurn: boolean;
  sessionReset: boolean;
}): Promise<AdapterWarmSessionReleaseResult | null> {
  if (!input.taskKey || (input.warmVoiceTurn && !input.sessionReset)) return null;
  const release = getServerAdapter(input.agent.adapterType).releaseWarmSession;
  if (!release) return null;
  const reason = input.sessionReset ? "session_reset" : "other_run";
  let result: AdapterWarmSessionReleaseResult;
  try {
    result = await release({ companyId: input.agent.companyId, agentId: input.agent.id, taskKey: input.taskKey, reason });
  } catch (err) {
    result = { outcome: "unconfirmed" };
    logger.warn({ err, runId: input.runId, agentId: input.agent.id, taskKey: input.taskKey }, "warm session release failed");
  }
  if (result.outcome === "unconfirmed") {
    logger.warn({ runId: input.runId, agentId: input.agent.id, taskKey: input.taskKey, reason }, "warm session release: process exit not confirmed");
  }
  return result;
}

/** Selects a resumable session before workspace preparation; acquires no runtime resources. */
export async function prepareHeartbeatSession(db: Db, input: HeartbeatSessionPreparationInput) {
  const { run, agent, getLatestAgentConfigRevision } = input;
  const { context, issueRef, issueContext, taskProjectContext, workspaceProjectContext, wakeCommentId, acceptedPlanContinuationWake, acceptedPlanWakeRoutingDecision } = input.task;
  const { taskSession, taskSessionDecodedParams, explicitResumeSessionParams, explicitResumeSessionDisplayId, sessionCodec } = input.session;
  const { runtimeConfig, agentIdentity, issueAssigneeOverrides, originalAiIssueOverrides, managedAiRuntime, aiBinding, requestedAiBinding, secretManifest, runtimeSkillEntries, routineEnvContext } = input.config;
  const sessionAdapterConfig = input.config.sessionAdapterConfig ?? runtimeConfig;
  const { requestedExecutionWorkspaceMode, effectiveExecutionWorkspaceMode, projectExecutionWorkspacePolicy, issueExecutionWorkspaceSettings, executionPolicy, requestedReusableExecutionWorkspaceConfig, reusableExistingExecutionWorkspace } = input.workspace;
  const { environmentResolution, selectedEnvironmentId, selectedEnvironmentForConfig } = input.environment;
  const latestAgentConfigRevision = await getLatestAgentConfigRevision(
    agent.companyId,
    agent.id,
  );
  const sessionConfigMetadataInput = {
      agentIdentityKeyId: agentIdentity?.keyId,
      adapterType: agent.adapterType,
      effectiveAdapterConfig: sessionAdapterConfig,
      managedInstructions: await agentInstructionsService(db).getManagedEntryFingerprint({ ...agent, adapterConfig: runtimeConfig }),
      managedAiHome: managedAiRuntime?.home,
      agentRuntimeConfig: agent.runtimeConfig,
      issueOverrides: issueAssigneeOverrides,
      workspaceConfig: {
        requestedMode: requestedExecutionWorkspaceMode,
        effectiveMode: effectiveExecutionWorkspaceMode,
        issueConfigRevisionAt:
          issueContext?.updatedAt instanceof Date
            ? issueContext.updatedAt.toISOString()
            : (issueContext?.updatedAt ?? null),
        projectConfigRevisionAt:
          workspaceProjectContext?.updatedAt instanceof Date
            ? workspaceProjectContext.updatedAt.toISOString()
            : (workspaceProjectContext?.updatedAt ?? null),
        projectPolicy: projectExecutionWorkspacePolicy,
        issueSettings: issueExecutionWorkspaceSettings,
        reusableExecutionWorkspaceConfig:
          requestedReusableExecutionWorkspaceConfig,
        existingExecutionWorkspace: reusableExistingExecutionWorkspace
          ? {
              id: reusableExistingExecutionWorkspace.id,
              mode: reusableExistingExecutionWorkspace.mode,
              strategyType: reusableExistingExecutionWorkspace.strategyType,
              projectWorkspaceId:
                reusableExistingExecutionWorkspace.projectWorkspaceId,
              repoUrl: reusableExistingExecutionWorkspace.repoUrl,
              baseRef: reusableExistingExecutionWorkspace.baseRef,
              branchName: reusableExistingExecutionWorkspace.branchName,
              config: reusableExistingExecutionWorkspace.config,
            }
          : null,
      },
      environment: {
        selectionSource: environmentResolution.source,
        selectedEnvironmentId,
        selectedEnvironment: selectedEnvironmentForConfig
          ? {
              id: selectedEnvironmentForConfig.id,
              driver: selectedEnvironmentForConfig.driver,
              config: selectedEnvironmentForConfig.config,
              configRevisionAt:
                selectedEnvironmentForConfig.updatedAt instanceof Date
                  ? selectedEnvironmentForConfig.updatedAt.toISOString()
                  : (selectedEnvironmentForConfig.updatedAt ?? null),
            }
          : null,
        executionPolicy,
      },
      environmentEnv: selectedEnvironmentForConfig?.envVars ?? null,
      projectEnv: taskProjectContext?.env ?? null,
      routineEnv: routineEnvContext.env,
      secretManifest,
      runtimeSkills: runtimeSkillEntries,
      agentConfigRevision: latestAgentConfigRevision
        ? {
            id: latestAgentConfigRevision.id,
            changedKeys: latestAgentConfigRevision.changedKeys,
            configRevisionAt:
              latestAgentConfigRevision.createdAt.toISOString(),
          }
        : null,
    };
  const sessionConfigMetadata = await buildEffectiveRunSessionConfigMetadata(sessionConfigMetadataInput);
  const compatibleConfigMetadata: EffectiveRunSessionConfigMetadata[] = [];
  const importedManagedInstructions = Boolean(taskSession && sessionConfigMetadataInput.managedInstructions?.contentHash
    && readConfigFingerprintFromSessionParams(taskSession.sessionParamsJson)?.fingerprint !== sessionConfigMetadata.fingerprint);
  if (importedManagedInstructions) {
    compatibleConfigMetadata.push(await buildEffectiveRunSessionConfigMetadata({
      ...sessionConfigMetadataInput, retainManagedInstructionPaths: true,
    }));
  }
  // Sessions saved before PAR-20319 fingerprinted a diverging issue mode.
  if (taskSession && readConfigFingerprintFromSessionParams(taskSession.sessionParamsJson)?.fingerprint !== sessionConfigMetadata.fingerprint) {
    compatibleConfigMetadata.push(await buildEffectiveRunSessionConfigMetadata({
      ...sessionConfigMetadataInput, legacyIssueSettingsMode: true,
    }));
  }
  if (managedAiRuntime && aiBinding && taskSession &&
    readConfigFingerprintFromSessionParams(taskSession.sessionParamsJson)?.fingerprint !== sessionConfigMetadata.fingerprint) {
    const revisions = requestedAiBinding?.mode === "router"
      ? await db.select().from(agentConfigRevisions).where(and(eq(agentConfigRevisions.companyId, agent.companyId), eq(agentConfigRevisions.agentId, agent.id))).orderBy(desc(agentConfigRevisions.createdAt), desc(agentConfigRevisions.id)).limit(21)
      : [];
    const candidates = aiConnectionSessionCompatibilityInputs({
      effectiveAdapterConfig: sessionAdapterConfig, agentRuntimeConfig: agent.runtimeConfig,
      agentConfigRevision: sessionConfigMetadataInput.agentConfigRevision,
      issueOverrides: issueAssigneeOverrides, originalIssueOverrides: originalAiIssueOverrides,
      binding: aiBinding, router: requestedAiBinding?.mode === "router",
      storedIdentity: taskSession.sessionParamsJson?.paperclipAiCredentialIdentity,
      sessionIdentity: managedAiRuntime.sessionIdentity, credentialIdentity: managedAiRuntime.identity, revisions,
    });
    compatibleConfigMetadata.push(...await Promise.all(candidates.flatMap(candidate => [
      buildEffectiveRunSessionConfigMetadata({ ...sessionConfigMetadataInput, ...candidate }),
      ...(importedManagedInstructions ? [buildEffectiveRunSessionConfigMetadata({
        ...sessionConfigMetadataInput, ...candidate, retainManagedInstructionPaths: true,
      })] : []),
    ])));
  }
  const configuredModel =
    readConfiguredModelFromAdapterConfig(sessionAdapterConfig);
  if (context.refreshTools === true && agent.adapterType !== "paperclip_runner") {
    const capability = getServerAdapter(agent.adapterType).supportsToolRefreshOnResume;
    const canRefresh = typeof capability === "function" ? capability(runtimeConfig) : capability === true;
    if (!canRefresh) context.forceFreshSession = true;
  }
  const keepTaskSessionCheckpoint =
    sessionCheckpointResumeEnabled() &&
    shouldKeepTaskSessionCheckpoint(context, taskSession != null);
  const wakeSessionResetReason = keepTaskSessionCheckpoint
    ? null
    : describeSessionResetReason(context);
  const sessionConfigFreshness = resolveTaskSessionConfigFreshness({
    hasTaskSession: taskSession != null,
    configuredModel,
    taskSessionParams:
      taskSession?.sessionParamsJson ?? taskSessionDecodedParams,
    configMetadata: sessionConfigMetadata,
    compatibleConfigMetadata,
    wakeResetReason: context.workspaceSelectionChanged === true
      ? [wakeSessionResetReason, "task workspace selection changed"].filter(Boolean).join("; ")
      : wakeSessionResetReason,
    preserveLegacySessionWithoutConfigMetadata:
      acceptedPlanContinuationWake && !acceptedPlanWakeRoutingDecision && !agentIdentity,
  });
  const resetTaskSession =
    context.workspaceSelectionChanged === true ||
    sessionConfigFreshness.reset ||
    (shouldResetTaskSessionForWake(context) && !keepTaskSessionCheckpoint);
  const sessionResetReason =
    sessionConfigFreshness.reasons.join("; ") || null;
  const taskSessionForRun = resetTaskSession ? null : taskSession;
  const getFreshSessionHandoff = issueRef ? createNativeSessionHandoffLoader({
    db, companyId: agent.companyId, issueId: issueRef.id, agentId: agent.id, before: run.createdAt,
    throughCommentId: readNonEmptyString(context.conversationReplayThroughCommentId) ?? (context.interactionKind ? null : wakeCommentId),
    // The fresh prompt renders this wake's full-history comments; do not repeat them.
    currentRequestCommentIds: () => currentRequestHistoryCommentIds(context.paperclipWake),
  }) : undefined;
  const previousSessionParams =
    explicitResumeSessionParams ??
    (isCanonicalSessionIdForAdapter(
      agent.adapterType,
      explicitResumeSessionDisplayId,
    )
      ? { sessionId: explicitResumeSessionDisplayId }
      : null) ??
    normalizeResumeParamsForAdapter(
      agent.adapterType,
      stripPaperclipSessionMetadataFromSessionParams(
        sessionCodec.deserialize(
          taskSessionForRun?.sessionParamsJson ?? null,
        ),
      ),
    );
  // Legacy plugins can consume the existing context field on a known-fresh
  // dispatch. Built-ins also load lazily if their resume attempt fails.
  if (agent.adapterType !== "paperclip_runner" && !previousSessionParams && getFreshSessionHandoff) {
    const handoff = await getFreshSessionHandoff();
    if (handoff) context.paperclipFreshSessionHandoffMarkdown = handoff;
  }
  // M4g: the warm host gives the session up before this run resumes it (or starts it over).
  await releaseWarmSessionForRun({
    runId: run.id ?? null, agent, taskKey: issueRef?.id ?? null,
    warmVoiceTurn: isVoiceWarmRun(context), sessionReset: resetTaskSession,
  });
  return { sessionConfigMetadata, configuredModel, sessionConfigFreshness, resetTaskSession, sessionResetReason, taskSessionForRun, getFreshSessionHandoff, previousSessionParams, keepTaskSessionCheckpoint };
}

export interface HeartbeatAdapterSessionInput {
  agent: typeof agents.$inferSelect;
  task: {
    context: Record<string, unknown>;
    taskKey: string | null;
    issueId: string | null;
    continuationSummary: TaskContext["continuationSummary"];
    executionContinuation: TaskContext["executionContinuation"];
  };
  session: {
    runtime: { sessionId: string | null };
    taskSession: TaskSession;
    sessionCodec: SessionCodec;
    explicitResumeSessionDisplayId: string | null;
    runtimeSessionParams: Record<string, unknown> | null;
    managedAiRuntime: ManagedAiRuntime | undefined;
    prepared: Awaited<ReturnType<typeof prepareHeartbeatSession>>;
  };
  workspace: Pick<PreparedWorkspace, "latestWorkspaceConfigMetadata" | "workspaceConfigFreshness" | "reusedExecutionWorkspace" | "resolvedWorkspaceReusePolicy" | "persistedExecutionWorkspace"> & {
    runtimeWorkspaceWarnings: string[];
    requestedShouldReuseExisting: boolean;
    workspaceReuseRequest: WorkspaceInput["reuse"]["workspaceReuseRequest"];
  };
  evaluateSessionCompaction: RunState["evaluateSessionCompaction"];
}

/** Resolves adapter identity after workspace preparation, retaining in-place context and delta updates. */
export async function resolveHeartbeatAdapterSession(input: HeartbeatAdapterSessionInput) {
  const { agent, evaluateSessionCompaction } = input;
  const { context, taskKey, issueId, continuationSummary, executionContinuation } = input.task;
  const { runtime, taskSession, sessionCodec, explicitResumeSessionDisplayId, runtimeSessionParams, managedAiRuntime, prepared } = input.session;
  const { sessionConfigMetadata, sessionConfigFreshness, resetTaskSession, taskSessionForRun, previousSessionParams, keepTaskSessionCheckpoint } = prepared;
  const { latestWorkspaceConfigMetadata, workspaceConfigFreshness, reusedExecutionWorkspace, resolvedWorkspaceReusePolicy, persistedExecutionWorkspace, runtimeWorkspaceWarnings, requestedShouldReuseExisting, workspaceReuseRequest } = input.workspace;
  const runtimeSessionFallback =
    taskKey || resetTaskSession
      ? null
      : isCanonicalSessionIdForAdapter(agent.adapterType, runtime.sessionId)
        ? runtime.sessionId
        : null;
  const runtimeSessionDisplayId = truncateDisplayId(
    explicitResumeSessionDisplayId ??
      taskSessionForRun?.sessionDisplayId ??
      (sessionCodec.getDisplayId
        ? sessionCodec.getDisplayId(runtimeSessionParams)
        : null) ??
      readNonEmptyString(runtimeSessionParams?.sessionId) ??
      runtimeSessionFallback,
  );
  let previousSessionDisplayId = requiresCanonicalSessionIds(
    agent.adapterType,
  )
    ? truncateDisplayId(
        readNonEmptyString(previousSessionParams?.sessionId) ??
          (isCanonicalSessionIdForAdapter(
            agent.adapterType,
            runtimeSessionDisplayId,
          )
            ? runtimeSessionDisplayId
            : null) ??
          runtimeSessionFallback,
      )
    : runtimeSessionDisplayId;
  let runtimeSessionIdForAdapter =
    readNonEmptyString(runtimeSessionParams?.sessionId) ??
    runtimeSessionFallback;
  let runtimeSessionParamsForAdapter = normalizeSessionParams(
    stripPaperclipSessionMetadataFromSessionParams(runtimeSessionParams),
  );

  const sessionCompaction = await evaluateSessionCompaction({
    agent,
    sessionId: previousSessionDisplayId ?? runtimeSessionIdForAdapter,
    issueId,
    continuationSummaryBody: continuationSummary?.body ?? null,
  });
  if (sessionCompaction.rotate) {
    context.paperclipSessionHandoffMarkdown =
      sessionCompaction.handoffMarkdown;
    context.paperclipSessionRotationReason = sessionCompaction.reason;
    context.paperclipPreviousSessionId =
      previousSessionDisplayId ?? runtimeSessionIdForAdapter;
    runtimeSessionIdForAdapter = null;
    runtimeSessionParamsForAdapter = null;
    previousSessionDisplayId = null;
    if (sessionCompaction.reason) {
      runtimeWorkspaceWarnings.push(
        `Rotating session because ${sessionCompaction.reason}. Continuing from the checkpoint handoff, not a full rerun.`,
      );
    }
  } else {
    delete context.paperclipSessionHandoffMarkdown;
    delete context.paperclipSessionRotationReason;
    delete context.paperclipPreviousSessionId;
  }
  applyCheckpointResumeContext(context, {
    enabled: sessionCheckpointResumeEnabled(),
    rotated: sessionCompaction.rotate,
    keptCheckpoint: keepTaskSessionCheckpoint,
  });

  const taskSessionCredentialCompatible = !managedAiRuntime || managedAiSessionIdentityCompatible(
    taskSession?.sessionParamsJson?.paperclipAiCredentialIdentity,
    managedAiRuntime.sessionIdentity,
    managedAiRuntime.identity,
  );
  if (managedAiRuntime) {
    sessionConfigMetadata.aiCredentialIdentity = managedAiRuntime.sessionIdentity;
    if (!taskSessionCredentialCompatible) {
      runtimeSessionIdForAdapter = null;
      runtimeSessionParamsForAdapter = null;
      previousSessionDisplayId = null;
      delete executionContinuation?.resumeDelta;
    }
  }
  const runtimeForAdapter = {
    sessionId: runtimeSessionIdForAdapter,
    sessionParams: runtimeSessionParamsForAdapter,
    sessionDisplayId: previousSessionDisplayId,
    taskKey,
  };
  // A delta is safe only when the selected provider session is exactly the
  // task session whose last dispatch supplied the baseline history.
  if (
    executionContinuation?.resumeDelta &&
    (!taskSessionForRun ||
      !taskSession?.sessionDisplayId ||
      runtimeForAdapter.sessionDisplayId !== taskSession.sessionDisplayId ||
      resetTaskSession ||
      context.forceFreshSession === true)
  ) {
    delete executionContinuation.resumeDelta;
  }
  const configFreshnessResultMetadata = {
    version: sessionConfigMetadata.version,
    session: {
      fingerprintVersion: sessionConfigMetadata.version,
      categories: sessionConfigMetadata.categories,
      reset: resetTaskSession,
      resetReasons: sessionConfigFreshness.reasons,
      changedCategories: sessionConfigFreshness.changedCategories,
      taskSessionAvailable: taskSession != null,
      taskSessionReused: taskSessionForRun != null,
      storedFingerprintPresent: Boolean(
        sessionConfigFreshness.storedFingerprint,
      ),
      nextFingerprint: sessionConfigFreshness.nextFingerprint,
    },
    workspace: {
      fingerprintVersion: latestWorkspaceConfigMetadata.version,
      categories: latestWorkspaceConfigMetadata.categories,
      action: workspaceConfigFreshness.action,
      changedCategories: workspaceConfigFreshness.changedCategories,
      reasons: workspaceConfigFreshness.reasons,
      reuseRequested: requestedShouldReuseExisting,
      workspaceReused: Boolean(reusedExecutionWorkspace),
      configSnapshotRefreshed:
        resolvedWorkspaceReusePolicy.shouldRefreshWorkspaceConfigSnapshot,
      storedFingerprintPresent:
        workspaceConfigFreshness.storedFingerprintPresent,
      storedFingerprint: workspaceConfigFreshness.storedFingerprint,
      inferredFingerprint: workspaceConfigFreshness.inferredFingerprint,
      nextFingerprint: workspaceConfigFreshness.nextFingerprint,
      previousWorkspaceId:
        workspaceReuseRequest.requestedExecutionWorkspaceId,
      activeWorkspaceId: persistedExecutionWorkspace?.id ?? null,
    },
  };

  return { previousSessionDisplayId, runtimeSessionParamsForAdapter, taskSessionCredentialCompatible, runtimeForAdapter, configFreshnessResultMetadata, sessionCompaction };
}
