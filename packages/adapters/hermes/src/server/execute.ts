/**
 * Server-side execution logic for the Hermes Agent adapter.
 *
 * Spawns `hermes chat --query-file <file> -Q` as a child process, streams output,
 * and returns structured results to Paperclip.
 *
 * Verified CLI flags (hermes chat):
 *   -q/--query         single query (non-interactive); small-prompt fallback only
 *   --query-file       read the query from a file (prompts over 128 KB do not fit argv)
 *   -Q/--quiet         quiet mode (no banner/spinner, only response + session_id)
 *   -m/--model         model name (e.g. anthropic/claude-sonnet-4)
 *   -t/--toolsets      comma-separated toolsets to enable
 *   --provider         inference provider (auto, openrouter, nous, etc.)
 *   -r/--resume        resume session by ID
 *   -w/--worktree      isolated git worktree
 *   -v/--verbose       verbose output
 *   --checkpoints      filesystem checkpoints
 *   --yolo             bypass dangerous-command approval prompts (agents have no TTY)
 *   --source           session source tag for filtering
 */

import { applyHeadlessEnv, detectInputRequired, stripInteractiveToolsets } from "./headless-input.js";
import { classifyHermesProviderQuota, type HermesProviderQuotaFailure } from "./provider-quota.js";
import fs from "node:fs/promises";
import path from "node:path";

import type {
  AdapterExecutionContext,
  AdapterExecutionResult,
  UsageSummary,
} from "@paperclipai/adapter-utils";

import {
  adapterExecutionTargetIsRemote,
  adapterExecutionTargetSessionIdentity,
  adapterExecutionTargetSessionMatches,
  describeAdapterExecutionTarget,
  ensureAdapterExecutionTargetCommandResolvable,
  overrideAdapterExecutionTargetRemoteCwd,
  prepareAdapterExecutionTargetRuntime,
  readAdapterExecutionTarget,
  runAdapterExecutionTargetProcess,
  startAdapterExecutionTargetPaperclipBridge,
  adapterExecutionTargetEnablesSandboxDuplexBridge,
  adapterExecutionTargetDuplexObservabilityRecorder,
  type AdapterExecutionTarget,
} from "@paperclipai/adapter-utils/execution-target";

import {
  runChildProcess,
  agentInheritedEnv,
  buildAgentChildEnv,
  buildPaperclipEnv,
  buildRuntimeToolsEnv,
  renderTemplate,
  ensureAbsoluteDirectory,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  joinPromptSections,
  selectPaperclipPromptSections,
  stringifyPaperclipWakePayload,
  isPaperclipRecoveryWakePayload,
  runningProcesses,
  signalRunningProcess,
} from "@paperclipai/adapter-utils/server-utils";

import {
  HERMES_CLI,
  DEFAULT_TIMEOUT_SEC,
  DEFAULT_GRACE_SEC,
  DEFAULT_MODEL,
  VALID_PROVIDERS,
} from "../shared/constants.js";

import {
  detectModel,
  resolveHermesHome,
  resolveProvider,
} from "./detect-model.js";
import {
  HERMES_AGENT_SKILLS_DIR_ENV,
  reconcileHermesPaperclipSkills,
  resolveHermesAgentSkillsDir,
} from "./skills.js";
import { guardEnvStrings, prepareQuery } from "./query-file.js";
import { interruptGatewayTurn } from "./gateway-interrupt.js";
import {
  parseSessionId,
  readPendingAdmissions,
  readSessionLineage,
  readSessionSource,
  resolveRun,
  type SessionRow,
} from "./session-metering.js";
import {
  DEFAULT_NO_PROGRESS_TIMEOUT_SEC,
  NO_PROGRESS_ERROR_CODE,
  startNoProgressWatchdog,
  type NoProgressStall,
  type NoProgressWatchdog,
} from "./no-progress-watchdog.js";
import {
  DEFAULT_POST_TURN_EXIT_GRACE_SEC,
  TURN_REPORT_FILE_ENV,
  startPostTurnStopGuard,
  type PostTurnStopGuard,
  type PostTurnStopOutcome,
} from "./post-turn-stop.js";
import { applySleepBudgetEnv } from "./sleep-budget.js";
import {
  createRemoteSessionReader,
  killRemoteTree,
  removeRemoteDir,
  stageRemoteQuery,
  wrapWithPidFile,
  type RemoteRun,
} from "./remote.js";
import type { VoiceHostKey, VoiceHostStopReason } from "./voice/session-host.js";
import { voiceSessionRoute } from "./voice/session-instructions.js";
import {
  prewarmVoiceChat,
  readVoiceWarmContext,
  reloadAfterColdRun,
  takeWarmVoiceTurn,
  voiceWarmFingerprint,
  type VoicePrewarmResult,
  type VoiceWarmTarget,
} from "./voice/warm-session.js";
import { runWarmVoiceTurn } from "./voice/warm-turn.js";
import {
  formatHermesStreamEventForLog,
  hasHermesStreamJsonEvents,
  isPlausibleHermesSessionId,
  parseHermesStreamJsonLine,
  parseHermesStreamJsonOutput,
  sessionCheckpointResumeEnabled,
} from "./session-checkpoint.js";

// ---------------------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------------------

function cfgString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
function cfgNumber(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined;
}
function cfgBoolean(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}
function cfgStringArray(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.every((i) => typeof i === "string")
    ? (v as string[])
    : undefined;
}
function cfgEnvString(v: unknown): string | undefined {
  if (typeof v === "string" && v.length > 0) return v;
  if (v && typeof v === "object" && "value" in v) {
    const value = (v as { value?: unknown }).value;
    return typeof value === "string" && value.length > 0 ? value : undefined;
  }
  return undefined;
}

export function resolveHermesCommand(config: Record<string, unknown>): string {
  return cfgString(config.hermesCommand) || cfgString(config.command) || HERMES_CLI;
}

// ---------------------------------------------------------------------------
// Wake-up prompt builder
// ---------------------------------------------------------------------------

const HERMES_RUNTIME_IDENTITY_TEMPLATE = [
  'You are "{{agent.name}}", an AI agent employee in a Paperclip-managed company.',
  "",
  "Paperclip runtime identity:",
  "- Agent ID: {{agent.id}}",
  "- Company ID: {{agent.companyId}}",
  "- Run ID: {{run.id}}",
  "- API base: {{paperclipApiUrl}}",
].join("\n");

// Hermes applies this overlay at each API call, including after compaction,
// without storing it in conversation history. Keep run/task deltas in -q.
const HERMES_SYSTEM_PROMPT_TEMPLATE = [
  "Paperclip API guidance:",
  "- Use `curl` from the terminal for Paperclip API calls; browser/web extraction tools may not reach localhost.",
  "- Use `$PAPERCLIP_API_URL`, `$PAPERCLIP_API_KEY`, and `$PAPERCLIP_RUN_ID`; do not hard-code local ports or copy secrets into comments.",
  "- Displayed command logs may redact secrets; rely on environment variables instead of printed token values.",
  "- Include `-H \"Authorization: Bearer $PAPERCLIP_API_KEY\"` on API requests.",
  "- Include `-H \"X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID\"` on mutating issue requests.",
  "- For multiline comments or status updates, preserve newlines with `jq --arg` or a heredoc-fed helper rather than hand-escaping JSON.",
  "",
  "Safe multiline update pattern:",
  "```bash",
  "api=\"${PAPERCLIP_API_URL%/}\"",
  "case \"$api\" in */api) ;; *) api=\"$api/api\" ;; esac",
  "",
  "body=$(cat <<'MD'",
  "Summary line",
  "",
  "- Detail one",
  "- Detail two",
  "MD",
  ")",
  "jq -n --arg status done --arg comment \"$body\" '{status:$status, comment:$comment}' | \\",
  "  curl -sS -X PATCH \"$api/issues/$PAPERCLIP_TASK_ID\" \\",
  "    -H \"Authorization: Bearer $PAPERCLIP_API_KEY\" \\",
  "    -H \"X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID\" \\",
  "    -H \"Content-Type: application/json\" \\",
  "    --data-binary @-",
  "```",
  "",
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
].join("\n");

function renderConditionalSections(template: string, vars: Record<string, unknown>): string {
  const isTruthy = (key: string) => {
    if (key === "noTask") return !vars.taskId;
    const value = vars[key];
    if (Array.isArray(value)) return value.length > 0;
    return Boolean(value);
  };
  return template.replace(
    /\{\{#([a-zA-Z0-9_.-]+)\}\}([\s\S]*?)\{\{\/\1\}\}/g,
    (_match, key: string, body: string) => (isTruthy(key) ? body : ""),
  );
}

export function buildPrompt(
  ctx: AdapterExecutionContext,
  config: Record<string, unknown>,
  options: { resumedSession?: boolean } = {},
): string {
  const context = (ctx as any).context || {};
  const template = cfgString(config.promptTemplate);
  const taskId = cfgString(context.taskId) || cfgString(context.issueId) || cfgString(ctx.config?.taskId);
  const taskTitle = cfgString(context.taskTitle) || cfgString(ctx.config?.taskTitle) || "";
  const taskBody = cfgString(context.taskBody) || cfgString(ctx.config?.taskBody) || "";
  const commentId = cfgString(context.commentId) || cfgString(context.wakeCommentId) || cfgString(ctx.config?.commentId) || "";
  const wakeReason = cfgString(context.wakeReason) || cfgString(ctx.config?.wakeReason) || "";
  const agentName = ctx.agent?.name || "Hermes Agent";
  const companyName = cfgString(context.companyName) || cfgString(ctx.config?.companyName) || "";
  const projectName = cfgString(context.projectName) || cfgString(ctx.config?.projectName) || "";

  // Build API URL — ensure it has the /api path
  let paperclipApiUrl =
    cfgString(config.paperclipApiUrl) ||
    process.env.PAPERCLIP_API_URL ||
    "http://127.0.0.1:3100/api";
  // Ensure /api suffix
  if (!paperclipApiUrl.endsWith("/api")) {
    paperclipApiUrl = paperclipApiUrl.replace(/\/+$/, "") + "/api";
  }

  const { taskContextNote: taskContextMarkdown, wakePrompt } = selectPaperclipPromptSections(context, {
    resumedSession: options.resumedSession === true,
    includeCommunicationGuidance: true,
  });
  // Keep the historical variable available to custom templates. Automatic
  // assembly uses the ownership-aware assignment variant below.
  const paperclipTaskMarkdown = cfgString(context.paperclipTaskMarkdown)?.trim() || "";
  const sessionHandoffMarkdown = cfgString(context.paperclipSessionHandoffMarkdown)?.trim() || "";
  const wakePayloadJson = stringifyPaperclipWakePayload(context.paperclipWake) || "";

  const vars: Record<string, unknown> = {
    agentId: ctx.agent?.id || "",
    agentName,
    companyId: ctx.agent?.companyId || "",
    companyName,
    runId: ctx.runId || "",
    agent: ctx.agent || {},
    company: { id: ctx.agent?.companyId || "", name: companyName },
    run: { id: ctx.runId || "", source: "on_demand" },
    context,
    taskId: taskId || "",
    taskTitle,
    taskBody,
    commentId,
    wakeReason,
    projectName,
    paperclipApiUrl,
    paperclipWakePrompt: wakePrompt,
    paperclipTaskMarkdown,
    taskContext: paperclipTaskMarkdown,
    taskContextMarkdown,
    paperclipWakeJson: wakePayloadJson,
    wakePayloadJson,
    paperclipApiKeyEnv: "PAPERCLIP_API_KEY",
    paperclipRunIdEnv: "PAPERCLIP_RUN_ID",
  };

  const rendered = template && !isPaperclipRecoveryWakePayload(context.paperclipWake)
    ? renderTemplate(renderConditionalSections(template, vars), vars)
    : "";
  return joinPromptSections([
    renderTemplate(HERMES_RUNTIME_IDENTITY_TEMPLATE, vars),
    wakePrompt,
    sessionHandoffMarkdown,
    taskContextMarkdown,
    rendered,
  ]);
}

// ---------------------------------------------------------------------------
// Output parsing
// ---------------------------------------------------------------------------

/** Regex to extract session ID from Hermes quiet-mode output: "session_id: <id>" */
const SESSION_ID_REGEX = /^session_id:\s*(\S+)/m;

/** Regex for legacy session output format */
const SESSION_ID_REGEX_LEGACY = /session[_ ](?:id|saved)[:\s]+([a-zA-Z0-9_-]+)/i;

/** Regex to extract token usage from Hermes output. */
const TOKEN_USAGE_REGEX =
  /tokens?[:\s]+(\d+)\s*(?:input|in)\b.*?(\d+)\s*(?:output|out)\b/i;

/** Regex to extract cost from Hermes output. */
const COST_REGEX = /(?:cost|spent)[:\s]*\$?([\d.]+)/i;

interface ParsedOutput {
  sessionId?: string;
  response?: string;
  usage?: UsageSummary;
  costUsd?: number;
  errorMessage?: string;
}

// ---------------------------------------------------------------------------
// Response cleaning
// ---------------------------------------------------------------------------

/**
 * Revert switch for the Hermes `Query:` echo strip. Flip to false and redeploy
 * to keep a leading query line. Not a runtime config.
 */
export const STRIP_HERMES_QUERY_ECHO = true;

/** Strip noise lines from a Hermes response (tool output, system messages, etc.) */
export function cleanResponse(raw: string): string {
  const cleaned = raw
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      if (!t) return true; // keep blank lines for paragraph separation
      if (t.startsWith("[tool]") || t.startsWith("[hermes]") || t.startsWith("[paperclip]")) return false;
      if (t.startsWith("session_id:")) return false;
      if (/^\[\d{4}-\d{2}-\d{2}T/.test(t)) return false;
      if (/^\[done\]\s*┊/.test(t)) return false;
      if (/^┊\s*[\p{Emoji_Presentation}]/u.test(t) && !/^┊\s*💬/.test(t)) return false;
      if (/^\p{Emoji_Presentation}\s*(Completed|Running|Error)?\s*$/u.test(t)) return false;
      return true;
    })
    .map((line) => {
      let t = line.replace(/^[\s]*┊\s*💬\s*/, "").trim();
      t = t.replace(/^\[done\]\s*/, "").trim();
      return t;
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!STRIP_HERMES_QUERY_ECHO) return cleaned;
  const nl = cleaned.indexOf("\n");
  const first = nl === -1 ? cleaned : cleaned.slice(0, nl);
  if (!first.trimStart().startsWith("Query:")) return cleaned;
  return (nl === -1 ? "" : cleaned.slice(nl + 1)).replace(/^\n+/, "").trim();
}

/** True when the first substantive stdout line is a Hermes `Query:` echo. */
function stdoutStartsWithQueryEcho(stdout: string): boolean {
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith("[tool]") || t.startsWith("[hermes]") || t.startsWith("[paperclip]")) continue;
    if (t.startsWith("session_id:")) continue;
    return t.startsWith("Query:");
  }
  return false;
}

// ---------------------------------------------------------------------------
// Output parsing
// ---------------------------------------------------------------------------

const GATEWAY_NOT_READY_TEXT = "Gateway starting: deadline";
const GATEWAY_RETRY_MIN_REMAINING_SEC = 30;

/**
 * True when a local attempt died only because the Hermes gateway was still
 * booting: a plain non-zero exit (no timeout, no signal), the gateway text in
 * the output, and nothing usable (session id, answer) from that attempt.
 */
export function gatewayWasNotReady(
  result: { exitCode: number | null; signal: string | null; timedOut: boolean; stdout?: string; stderr?: string },
  parsed: { sessionId?: string | null; response?: string | null },
): boolean {
  if (result.timedOut || result.signal !== null) return false;
  if (typeof result.exitCode !== "number" || result.exitCode === 0) return false;
  const text = `${result.stderr || ""}\n${result.stdout || ""}`;
  if (!text.includes(GATEWAY_NOT_READY_TEXT)) return false;
  return !parsed.sessionId && !parsed.response;
}

function parseHermesOutput(stdout: string, stderr: string): ParsedOutput {
  const combined = stdout + "\n" + stderr;
  const result: ParsedOutput = {};

  // In quiet mode, Hermes outputs:
  //   <response text>
  //
  //   session_id: <id>
  const sessionMatch = stdout.match(SESSION_ID_REGEX);
  if (sessionMatch?.[1]) {
    result.sessionId = sessionMatch?.[1] ?? null;
    // The response is everything before the session_id line
    const sessionLineIdx = stdout.lastIndexOf("\nsession_id:");
    if (sessionLineIdx > 0) {
      result.response = cleanResponse(stdout.slice(0, sessionLineIdx));
    }
  } else {
    // Legacy format (non-quiet mode)
    const legacyMatch = combined.match(SESSION_ID_REGEX_LEGACY);
    if (legacyMatch?.[1]) {
      result.sessionId = legacyMatch?.[1] ?? null;
    }
    // In non-quiet mode, extract clean response from stdout by
    // filtering out tool lines, system messages, and noise
    const cleaned = cleanResponse(stdout);
    if (cleaned.length > 0) {
      result.response = cleaned;
    }
  }

  // Extract token usage
  const usageMatch = combined.match(TOKEN_USAGE_REGEX);
  if (usageMatch) {
    result.usage = {
      inputTokens: parseInt(usageMatch[1], 10) || 0,
      outputTokens: parseInt(usageMatch[2], 10) || 0,
    };
  }

  // Extract cost
  const costMatch = combined.match(COST_REGEX);
  if (costMatch?.[1]) {
    result.costUsd = parseFloat(costMatch[1]);
  }

  // Check for error patterns in stderr
  if (stderr.trim()) {
    const errorLines = stderr
      .split("\n")
      .filter((line) => /error|exception|traceback|failed/i.test(line))
      .filter((line) => !/INFO|DEBUG|warn/i.test(line)); // skip log-level noise
    if (errorLines.length > 0) {
      result.errorMessage = errorLines.slice(0, 5).join("\n");
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Main execute
// ---------------------------------------------------------------------------

/** Set when this run executes on a remote (ssh) target instead of the server. */
/** The agent instructions file with its "loaded from" line; "" when unset or unreadable (logged, non-fatal). */
export async function readHermesAgentInstructions(
  instructionsFilePath: string | undefined,
  log: (line: string) => Promise<void> | void,
): Promise<string> {
  if (!instructionsFilePath) return "";
  try {
    const loaded = await fs.readFile(instructionsFilePath, "utf-8");
    await log(`[hermes] Loaded agent instructions from ${instructionsFilePath} (${loaded.length} chars)\n`);
    return `${loaded}\nThe above agent instructions were loaded from ${instructionsFilePath}. Resolve any relative file references from ${path.dirname(instructionsFilePath)}/.`;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    // Non-fatal: log to stdout with an explicit "Warning:" prefix so the
    // Paperclip UI doesn't render this as a red error (stderr output is
    // surfaced as an error signal even when execution continues).
    await log(`[hermes] Warning: could not read agent instructions file "${instructionsFilePath}": ${reason}\n`);
    return "";
  }
}

/** The session's system prompt: an operator overlay, the agent instructions, then the API guidance. */
export function hermesSessionSystemPrompt(overlay: string | undefined, agentInstructions: string, agent: unknown): string {
  return joinPromptSections([overlay, agentInstructions, renderTemplate(HERMES_SYSTEM_PROMPT_TEMPLATE, { agent })]);
}

/**
 * The provider a run of this config uses, as `executeHermes` resolves it (adapterConfig, then the
 * Hermes home's config.yaml unless remote, then the model name). The call start resolves it the same
 * way, so the route it opens the warm session with is the route the turn checks (PAR-15552).
 */
async function resolveRunProvider(config: Record<string, unknown>, model: string, detect: boolean): Promise<ReturnType<typeof resolveProvider>> {
  let detectedConfig: Awaited<ReturnType<typeof detectModel>> | null = null;
  const explicitProvider = cfgString(config.provider);
  if (!explicitProvider && detect) {
    try {
      detectedConfig = await detectModel(
        path.join(resolveHermesHome((config.env ?? {}) as Record<string, unknown>), "config.yaml"),
      );
    } catch {
      // Non-fatal — detection failure shouldn't block execution
    }
  }
  return resolveProvider({
    explicitProvider,
    detectedProvider: detectedConfig?.provider,
    detectedModel: detectedConfig?.model,
    detectedBaseUrl: detectedConfig?.baseUrl,
    detectedHasApiKey: detectedConfig?.hasApiKey,
    detectedApiMode: detectedConfig?.apiMode,
    model,
  });
}

/** The toolsets the cold path passes with `-t` (interactive ones stripped). */
function configToolsets(config: Record<string, unknown>): string | undefined {
  return stripInteractiveToolsets(cfgString(config.toolsets) || cfgStringArray(config.enabledToolsets)?.join(","));
}

/** `hermes chat` flags `hermes acp` takes none of, as the cold path or `extraArgs` would pass them. */
const CHAT_ONLY_EXTRA_FLAGS = new Set(["-t", "--toolsets", "-w", "--worktree", "--checkpoints", "-v", "--verbose"]);

/**
 * PAR-15612: true when the config adds a `hermes chat` flag a warm session cannot carry (`-t`, `-w`,
 * `--checkpoints`, `-v`). A warm turn would run without it, and a cold run resuming the warm-created
 * session would ask Hermes to change a launch setting it refuses on resume. Such an agent runs cold.
 */
function configAddsChatOnlyFlags(config: Record<string, unknown>): boolean {
  if (configToolsets(config)) return true;
  if (cfgBoolean(config.worktreeMode) === true || cfgBoolean(config.checkpoints) === true) return true;
  if (cfgBoolean(config.verbose) === true) return true;
  return (cfgStringArray(config.extraArgs) ?? []).some((arg) => CHAT_ONLY_EXTRA_FLAGS.has(arg.split("=")[0]!));
}

/**
 * The warm target of a local Hermes agent's chat (M4e). Null when the config cannot run warm (a config
 * that saves no session, no model, a relative Hermes home or working directory, or adds a `hermes chat`
 * flag `hermes acp` cannot take). The call start and the turn both build it here, so a turn that cannot
 * run warm starts no process at call start either.
 */
function voiceWarmTargetFor(input: {
  config: Record<string, unknown>;
  key: VoiceHostKey;
  cwd: string;
  systemPrompt: string;
  /** The provider the run resolves ({@link resolveRunProvider}). */
  provider: string;
}): VoiceWarmTarget | null {
  if (cfgBoolean(input.config.persistSession) === false) return null;
  if (configAddsChatOnlyFlags(input.config)) return null;
  const configEnv = (input.config.env ?? {}) as Record<string, unknown>;
  const hermesHome = resolveHermesHome(configEnv);
  if (!path.isAbsolute(hermesHome) || !path.isAbsolute(input.cwd)) return null;
  // PAR-15552: the session runs the cold path's model, provider, reasoning and turn limit for this config.
  const route = voiceSessionRoute({
    model: cfgString(input.config.model) || DEFAULT_MODEL,
    provider: input.provider,
    maxTurns: cfgNumber(input.config.maxTurnsPerRun),
    extraArgs: cfgStringArray(input.config.extraArgs),
  });
  if (!route) return null;
  return {
    key: input.key,
    command: resolveHermesCommand(input.config),
    hermesHome,
    cwd: input.cwd,
    fingerprint: voiceWarmFingerprint(input.config),
    systemPrompt: input.systemPrompt,
    route,
    storeEnv: { HERMES_HOME: hermesHome },
  };
}

/**
 * Call start at "profile and warm" (M4e): start the host process for the chat and open its session.
 * The caller (the server's call-start route) reads every input from server records and checks the
 * switches first; `recheck` runs again after the process is up.
 */
export async function prewarmHermesVoiceCall(input: {
  key: VoiceHostKey;
  /**
   * The agent's adapter config with plain env values only, with the voice run profile applied (the
   * config a voice turn runs with), so the session opens with the turn's route.
   */
  config: Record<string, unknown>;
  agent: { id: string; companyId: string; name: string };
  /** The instruction copy a voice turn of this agent reads (light preparation). */
  instructionsFilePath: string | null;
  cwd: string;
  savedSessionId: string | null;
  runActive: boolean;
  /** Reads "run active" again after the process is up, just before the session opens (PAR-15806). */
  readRunActive?: () => Promise<boolean>;
  recheck?: () => Promise<VoiceHostStopReason | null>;
  callStartedAt?: number;
}): Promise<VoicePrewarmResult> {
  const configEnv = (input.config.env ?? {}) as Record<string, unknown>;
  const instructions = await readHermesAgentInstructions(input.instructionsFilePath ?? undefined, () => {});
  const model = cfgString(input.config.model) || DEFAULT_MODEL;
  const target = voiceWarmTargetFor({
    config: input.config,
    key: input.key,
    cwd: cfgString(input.config.cwd) || input.cwd,
    systemPrompt: hermesSessionSystemPrompt(cfgEnvString(configEnv.HERMES_EPHEMERAL_SYSTEM_PROMPT), instructions, input.agent),
    provider: (await resolveRunProvider(input.config, model, true)).provider,
  });
  if (!target) return { kind: "cold", reason: "not_warm_eligible" };
  return prewarmVoiceChat(target, input);
}

interface RemoteHermes {
  /** Target with its cwd pointing at the synced remote workspace. */
  target: AdapterExecutionTarget;
  /**
   * The environment as configured. Session identity uses this one: the synced
   * workspace path above changes on every run, the configured target does not.
   */
  identity: AdapterExecutionTarget;
  cwd: string;
  run: RemoteRun;
  bridge: Awaited<ReturnType<typeof startAdapterExecutionTargetPaperclipBridge>>;
}

export async function execute(
  ctx: AdapterExecutionContext,
): Promise<AdapterExecutionResult> {
  const executionTarget = readAdapterExecutionTarget({
    executionTarget: ctx.executionTarget,
    legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
  });
  // Local agents (every server-side Hermes agent) take the unchanged path.
  if (!executionTarget || !adapterExecutionTargetIsRemote(executionTarget)) {
    return executeHermes(ctx, null);
  }
  return executeRemote(ctx, executionTarget);
}

async function executeRemote(
  ctx: AdapterExecutionContext,
  executionTarget: AdapterExecutionTarget,
): Promise<AdapterExecutionResult> {
  const config = (ctx.config ?? ctx.agent?.adapterConfig ?? {}) as Record<string, unknown>;
  const timeoutSec = cfgNumber(config.timeoutSec) || DEFAULT_TIMEOUT_SEC;
  const workspace = ctx.context?.paperclipWorkspace;
  const workspaceCwd = workspace && typeof workspace === "object"
    ? cfgString((workspace as Record<string, unknown>).cwd)
    : undefined;
  const localCwd = cfgString(config.cwd) || workspaceCwd || cfgString(ctx.config?.workspaceDir) || ".";
  const where = describeAdapterExecutionTarget(executionTarget);

  await ctx.onLog("stdout", `[hermes] Syncing workspace to ${where}.\n`);
  const prepared = await prepareAdapterExecutionTargetRuntime({
    runId: ctx.runId,
    target: executionTarget,
    adapterKey: "hermes",
    timeoutSec,
    workspaceLocalDir: localCwd,
    onProgress: (line) => ctx.onLog("stdout", line),
    onRuntimeProgress: ctx.onRuntimeProgress,
  });
  let bridge: RemoteHermes["bridge"] = null;
  try {
    const remoteCwd = prepared.workspaceRemoteDir ?? (executionTarget as { remoteCwd?: string }).remoteCwd ?? localCwd;
    const runtimeTarget = overrideAdapterExecutionTargetRemoteCwd(executionTarget, remoteCwd) ?? executionTarget;
    // Helper commands (stage prompt, read sessions, kill) use their own run id
    // so they never replace the main process in the cancel registry.
    const run: RemoteRun = (command, args, options = {}) =>
      runAdapterExecutionTargetProcess(`${ctx.runId}:hermes-aux`, runtimeTarget, command, args, {
        cwd: remoteCwd,
        env: {},
        stdin: options.stdin,
        timeoutSec: options.timeoutSec ?? 30,
        graceSec: 5,
        onLog: async () => undefined,
      });
    const hostToken = (ctx as { authToken?: string }).authToken;
    if (hostToken) {
      bridge = await startAdapterExecutionTargetPaperclipBridge({
        runId: ctx.runId,
        target: runtimeTarget,
        enableSandboxDuplexBridge: adapterExecutionTargetEnablesSandboxDuplexBridge(runtimeTarget),
        duplexObservabilityRecorder: adapterExecutionTargetDuplexObservabilityRecorder(runtimeTarget),
        runtimeRootDir: prepared.runtimeRootDir,
        adapterKey: "hermes",
        timeoutSec,
        hostApiToken: hostToken,
        onLog: ctx.onLog,
      });
    }
    return await executeHermes(ctx, { target: runtimeTarget, identity: executionTarget, cwd: remoteCwd, run, bridge });
  } finally {
    if (bridge) await bridge.stop().catch(() => undefined);
    await ctx.onLog("stdout", `[hermes] Restoring workspace changes from ${where}.\n`);
    await prepared.restoreWorkspace((line) => ctx.onLog("stdout", line)).catch(async (err) => {
      await ctx.onLog(
        "stderr",
        `[hermes] Could not restore workspace changes: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    });
  }
}

function localRunCwd(ctx: AdapterExecutionContext, config: Record<string, unknown>): string {
  const workspace = ctx.context?.paperclipWorkspace;
  const workspaceCwd = workspace && typeof workspace === "object"
    ? cfgString((workspace as Record<string, unknown>).cwd)
    : undefined;
  return cfgString(config.cwd) || workspaceCwd || cfgString(ctx.config?.workspaceDir) || ".";
}

async function executeHermes(
  ctx: AdapterExecutionContext,
  remote: RemoteHermes | null,
): Promise<AdapterExecutionResult> {
  const config = (ctx.config ?? ctx.agent?.adapterConfig ?? {}) as Record<string, unknown>;

  // ── Resolve configuration ──────────────────────────────────────────────
  const hermesCmd = resolveHermesCommand(config);
  const model = cfgString(config.model) || DEFAULT_MODEL;
  const timeoutSec = cfgNumber(config.timeoutSec) || DEFAULT_TIMEOUT_SEC;
  const graceSec = cfgNumber(config.graceSec) || DEFAULT_GRACE_SEC;
  // PAR-13539: seconds Hermes may keep running after its turn ended; 0 turns the stop off.
  const postTurnExitGraceSec = Math.max(0, cfgNumber(config.postTurnExitGraceSec) ?? DEFAULT_POST_TURN_EXIT_GRACE_SEC);
  // PAR-21790: seconds without a model or tool event before the run is stopped; 0 turns it off.
  const noProgressTimeoutSec = Math.max(0, cfgNumber(config.noProgressTimeoutSec) ?? DEFAULT_NO_PROGRESS_TIMEOUT_SEC);
  const maxTurns = cfgNumber(config.maxTurnsPerRun);
  const toolsets = configToolsets(config);
  const extraArgs = cfgStringArray(config.extraArgs);
  const persistSession = cfgBoolean(config.persistSession) !== false;
  const worktreeMode = cfgBoolean(config.worktreeMode) === true;
  const checkpoints = cfgBoolean(config.checkpoints) === true;
  const savedSessionParams = (ctx.runtime?.sessionParams as Record<string, unknown> | null) ?? null;
  let prevSessionId = cfgString(savedSessionParams?.sessionId);
  // A session lives in one host's state.db. Only resume it where it was made:
  // a local run never resumes a remote session (and the reverse), and a remote
  // run only on the same ssh host / user / port. Sessions without an identity
  // (every existing local one) resume as before.
  if (prevSessionId && (remote || savedSessionParams?.remoteExecution !== undefined)) {
    const savedIdentity = savedSessionParams?.remoteExecution;
    const sameHost = remote
      ? adapterExecutionTargetSessionMatches(savedIdentity, remote.identity)
      : adapterExecutionTargetSessionMatches(savedIdentity, null);
    if (!sameHost) {
      await ctx.onLog(
        "stdout",
        `[hermes] Warning: session ${prevSessionId} was created on a different host and is not resumed here; starting a new session.\n`,
      );
      prevSessionId = undefined;
    }
  }

  // The server adds this runtime inventory at the run boundary. Requiring the
  // marker avoids touching a developer's real Hermes home in direct unit or
  // library calls that did not opt into Paperclip runtime skills.
  // Remote runs use the skills already installed in the remote Hermes home.
  // A profile whose skills.external_dirs names PAPERCLIP_HERMES_SKILLS_DIR gets
  // a skills dir per agent, so seats sharing HERMES_HOME see only their own
  // skills (PAR-13538, PAR-9915). Other profiles keep the shared skills dir.
  let agentSkillsDir: string | null = null;
  if (!remote && Object.prototype.hasOwnProperty.call(config, "paperclipRuntimeSkills")) {
    try {
      agentSkillsDir = await resolveHermesAgentSkillsDir(config, ctx.agent?.id);
      const selectedSkills = await reconcileHermesPaperclipSkills(config, undefined, {
        onLog: (line) => ctx.onLog("stdout", `[hermes] ${line}\n`),
        agentSkillsDir,
      });
      if (selectedSkills.length > 0) {
        await ctx.onLog(
          "stdout",
          agentSkillsDir
            ? `[hermes] Reconciled ${selectedSkills.length} Paperclip-managed skill(s) into this agent's skills dir ${agentSkillsDir}.\n`
            : `[hermes] Reconciled ${selectedSkills.length} Paperclip-managed skill(s) into the Hermes skills home.\n`,
        );
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await ctx.onLog("stderr", `[hermes] Cannot start without the required Paperclip-managed skills: ${reason}\n`);
      throw err;
    }
  }

  // ── Resolve provider (defense in depth) ────────────────────────────────
  // Priority chain:
  //   1. Explicit provider in adapterConfig (user override)
  //   2. Provider from the seat's HERMES_HOME config.yaml (detected at runtime)
  //   3. Provider inferred from model name prefix
  //   4. "auto" (let Hermes decide)
  //
  // This ensures that even if the agent was created before provider tracking
  // was added, or if the model was changed without updating provider, the
  // correct provider is still used.
  // The server's own config.yaml says nothing about a remote host's Hermes, so
  // remote runs skip detection and pass only what adapterConfig names.
  const { provider: resolvedProvider, resolvedFrom } = await resolveRunProvider(config, model, !remote);

  // ── Load agent instructions file (Paperclip instruction bundles) ──────
  // Paperclip can materialize managed instructions into instructionsFilePath;
  // when present, reapply that bundle through Hermes's native system overlay.
  const agentInstructions = await readHermesAgentInstructions(cfgString(config.instructionsFilePath), (line) => ctx.onLog("stdout", line));

  // ── Resume baseline ────────────────────────────────────────────────────
  // What the resumed session had used before this run, so the run is booked for
  // its own tokens only. If Hermes' store is readable and no longer has the
  // session (it prunes ended sessions after 90 days), Hermes would stop with
  // "Session not found" on every wake: start a new session instead.
  // Same env for the baseline and the post-run read, so they cannot drift.
  const userConfigEnv = config.env as Record<string, string> | undefined;
  const hermesStoreEnv: Record<string, string | undefined> = {
    // A remote store is found through the configured HERMES_HOME only, never
    // through the server's own environment. Locally, only the agent allowlist.
    ...(remote ? {} : agentInheritedEnv()),
    ...(userConfigEnv && typeof userConfigEnv === "object" ? userConfigEnv : {}),
  };
  const remoteSessions = remote ? createRemoteSessionReader(remote.run) : undefined;
  let resumeSessionId = prevSessionId;
  let resumeBaseline: SessionRow | null = null;
  if (persistSession && prevSessionId) {
    const rows = await readSessionLineage(hermesStoreEnv, prevSessionId, prevSessionId, remoteSessions);
    if (rows && rows.length === 0) {
      resumeSessionId = undefined;
      await ctx.onLog(
        "stdout",
        `[hermes] Warning: session ${prevSessionId} is not in Hermes' session store any more, so this run starts a new session.\n`,
      );
    } else {
      resumeBaseline = rows && rows.length > 0 ? rows[0] : null;
    }
  }
  // PAR-21790: a session the gateway still works on (a timed-out run's turn
  // that kept running, background-process notices queued behind it, or a turn
  // lost in a restart) would hold a resumed prompt behind all of it. Start a
  // new session instead; the prompt carries the task context. Local only: a
  // remote store is read through ssh and the no-progress watchdog covers it.
  if (persistSession && resumeSessionId && !remote) {
    const pending = await readPendingAdmissions(hermesStoreEnv, resumeSessionId);
    if (pending && pending.queued + pending.started + pending.unknown > 0) {
      await ctx.onLog(
        "stdout",
        `[hermes] Session ${resumeSessionId} still has earlier work in the Hermes gateway (${pending.started} running, ${pending.queued} queued, ${pending.unknown} lost); a resumed prompt would wait behind it, so this run starts a new session.\n`,
      );
      resumeSessionId = undefined;
      resumeBaseline = null;
    }
  }

  // ── Build prompt ───────────────────────────────────────────────────────
  const userEnvForPrompt = config.env as Record<string, unknown> | undefined;
  const promptConfig: Record<string, unknown> = { ...config };
  if (!cfgString(promptConfig.paperclipApiUrl) && userEnvForPrompt && typeof userEnvForPrompt === "object") {
    const configuredPaperclipApiUrl = cfgEnvString(userEnvForPrompt.PAPERCLIP_API_URL);
    if (configuredPaperclipApiUrl) {
      promptConfig.paperclipApiUrl = configuredPaperclipApiUrl;
    }
  }

  // resumeSessionId is prevSessionId unless Hermes' state.db no longer has the
  // session (PAR-6886 3/3), so a pruned session starts fresh instead of failing.
  const sessionId = persistSession ? resumeSessionId : undefined;
  // PAR-6227: a flagged checkpoint resume (rotation with a handoff) takes the
  // resume-delta prompt even without a saved Hermes session.
  const checkpointEnabled = sessionCheckpointResumeEnabled();
  const checkpointResume =
    Boolean(sessionId) ||
    (checkpointEnabled &&
      (ctx as { context?: Record<string, unknown> }).context?.paperclipCheckpointResume === true);
  // Agent instructions travel in HERMES_EPHEMERAL_SYSTEM_PROMPT (upstream), so
  // they are no longer prepended to the query on fresh sessions.
  const prompt = buildPrompt(ctx, promptConfig, { resumedSession: checkpointResume });

  // ── Voice turn at "profile and warm" (M4e) ─────────────────────────────
  // Local runs only. A turn the warm process cannot take runs cold below, with the same profile.
  const voiceWarm = remote || !persistSession ? null : readVoiceWarmContext(ctx.context);
  const voiceWarmTarget = voiceWarm && ctx.agent?.companyId && ctx.agent?.id
    ? voiceWarmTargetFor({
        config,
        key: { companyId: ctx.agent.companyId, agentId: ctx.agent.id, chatId: voiceWarm.chatId, personUserId: voiceWarm.personUserId },
        cwd: path.resolve(localRunCwd(ctx, config)),
        systemPrompt: hermesSessionSystemPrompt(cfgEnvString((config.env as Record<string, unknown> | undefined)?.HERMES_EPHEMERAL_SYSTEM_PROMPT), agentInstructions, ctx.agent),
        provider: resolvedProvider,
      })
    : null;
  if (voiceWarmTarget) {
    // PAR-15552: the session was opened with this run's route (the host starts no process for a Hermes
    // without the per-session route), so the Hermes home's default model plays no part here.
    const turn = await takeWarmVoiceTurn(voiceWarmTarget, sessionId ?? null);
    if (turn.kind === "warm") {
      const warmResult = await runWarmVoiceTurn({
        ctx,
        process: turn.process,
        sessionId: turn.sessionId,
        prompt,
        storeEnv: voiceWarmTarget.storeEnv,
        baseline: resumeBaseline,
        timeoutSec,
        provider: resolvedProvider,
        model,
        billingType: (cfgString(config.billingType) as AdapterExecutionResult["billingType"]) || "subscription_included",
      });
      if (warmResult) return warmResult;
    } else {
      await ctx.onLog("stdout", `[hermes] Voice turn runs cold (${turn.reason})\n`);
    }
  }

  // ── Build command args ─────────────────────────────────────────────────
  // -Q is always used (see file header): quiet mode, response + session_id only.
  // config.quiet used to gate this and defaulted false, which leaked `Query:`.
  // The prompt can be over 128 KB; one argv string that long fails with spawn
  // E2BIG, so Hermes reads it from a private file (--query-file).
  // Remote: the prompt goes to a private file on the remote host instead.
  const remoteQuery = remote ? await stageRemoteQuery(remote.run, prompt) : null;
  const query = remoteQuery
    ? {
        args: ["--query-file", remoteQuery.queryFile],
        bytes: remoteQuery.bytes,
        via: "--query-file" as const,
        cleanup: async () => removeRemoteDir(remote!.run, remoteQuery.dir),
      }
    : await prepareQuery(prompt);
  const args: string[] = ["chat", ...query.args, "-Q"];

  if (model) {
    args.push("-m", model);
  }

  // Always pass --provider when we have a resolved one (not "auto").
  // "auto" means Hermes will decide on its own — no need to pass it.
  if (resolvedProvider !== "auto") {
    args.push("--provider", resolvedProvider);
  }

  if (toolsets) {
    args.push("-t", toolsets);
  }

  if (maxTurns && maxTurns > 0) {
    args.push("--max-turns", String(maxTurns));
  }

  if (worktreeMode) args.push("-w");
  if (checkpoints) args.push("--checkpoints");
  if (cfgBoolean(config.verbose) === true) args.push("-v");

  // Tag sessions as "tool" source so they don't clutter the user's session history.
  // Requires hermes-agent >= PR #3255 (feat/session-source-tag).
  args.push("--source", "tool");

  // Bypass Hermes dangerous-command approval prompts.
  // Paperclip agents run as non-interactive subprocesses with no TTY,
  // so approval prompts would always timeout and deny legitimate commands
  // (curl, python3 -c, etc.). Agents operate in a sandbox — the approval
  // system is designed for human-attended interactive sessions.
  args.push("--yolo");

  // Failed resumes remain failures. Do not infer a safe restart from CLI text.
  if (sessionId) {
    args.push("--resume", sessionId);
    // Resume sends --resume only: the gateway CLI refuses --no-restore-cwd and
    // a resume --in that differs from the session's frozen cwd.
  }
  // Init event carries session_id before any model work, so a kill still
  // leaves a checkpoint the next wake can resume (PAR-6227).
  if (persistSession && checkpointEnabled && !extraArgs?.includes("--format")) {
    args.push("--format", "stream-json");
  }
  if (extraArgs?.length) args.push(...extraArgs);
  // Progress is only visible when stdout is stream-json and parsed below.
  const streamJsonEvents =
    checkpointEnabled && args.some((arg, i) => arg === "--format" && args[i + 1] === "stream-json");

  // ── Build environment ──────────────────────────────────────────────────
  const userEnv = config.env as Record<string, string> | undefined;
  // Remote: never hand the server's environment (PATH, HOME, keys) to another
  // host. Local: only the agent allowlist, and never a server secret (G1).
  const env: Record<string, string> = buildAgentChildEnv({
    remote: Boolean(remote),
    configEnv: userEnv && typeof userEnv === "object" ? userEnv : {},
    runEnv: {
      ...buildPaperclipEnv(ctx.agent, ctx.agentIdentity),
      ...buildRuntimeToolsEnv(ctx.runtimeTools),
    },
  });

  // Scope the overlay to this child process. Read the current bundle on every
  // invocation; never infer its availability from a persisted session ID.
  // Preserve an operator's explicit overlay before Paperclip's instructions.
  applyHeadlessEnv(env);
  env.HERMES_EPHEMERAL_SYSTEM_PROMPT = hermesSessionSystemPrompt(env.HERMES_EPHEMERAL_SYSTEM_PROMPT, agentInstructions, ctx.agent);

  if (ctx.runId) env.PAPERCLIP_RUN_ID = ctx.runId;
  applySleepBudgetEnv(env, config);
  // PAR-15552: a session a warm voice turn created (`source = "acp"`) saved the Hermes home's default
  // launch, not this run's. With this opt-in the patched Hermes sends this run's -m, --provider,
  // --reasoning and --max-turns with each prompt of the run instead of refusing the resume; nothing is
  // saved on the session. Every other resume is checked by Hermes as before.
  delete env.HERMES_PIB_RESUME_RUN_ROUTE;
  if (sessionId && !remote && (await readSessionSource(hermesStoreEnv, sessionId)) === "acp") {
    env.HERMES_PIB_RESUME_RUN_ROUTE = "1";
  }
  // Only this run's own dir, never one inherited from the server or config.env.
  if (agentSkillsDir) env[HERMES_AGENT_SKILLS_DIR_ENV] = agentSkillsDir;
  else delete env[HERMES_AGENT_SKILLS_DIR_ENV];

  // PAPERCLIP_API_KEY is never accepted from config — the harness-minted run
  // token is the only source of Paperclip API identity.
  delete env.PAPERCLIP_API_KEY;
  // Wake context travels in the prompt; drop both inherited and configured copies.
  delete env.PAPERCLIP_WAKE_PAYLOAD_JSON;
  if ((ctx as any).authToken) env.PAPERCLIP_API_KEY = (ctx as any).authToken;
  // Remote: the bridge env points the CLI at the callback bridge with its own token, not the host token.
  if (remote?.bridge) Object.assign(env, remote.bridge.env);

  // BUG FIX: Read task context from ctx.context (wake context), not ctx.config (adapter config)
  const ctxContext = (ctx as any).context || {};
  const envTaskId = cfgString(ctxContext.taskId) || cfgString(ctxContext.issueId) || cfgString(ctx.config?.taskId);
  if (envTaskId) env.PAPERCLIP_TASK_ID = envTaskId;
  const envWakeReason = cfgString(ctxContext.wakeReason) || cfgString(ctx.config?.wakeReason);
  if (envWakeReason) env.PAPERCLIP_WAKE_REASON = envWakeReason;
  const envCommentId = cfgString(ctxContext.commentId) || cfgString(ctxContext.wakeCommentId) || cfgString(ctx.config?.commentId);
  if (envCommentId) env.PAPERCLIP_WAKE_COMMENT_ID = envCommentId;

  // ── Resolve working directory ──────────────────────────────────────────
  const cwd = remote ? remote.cwd : localRunCwd(ctx, config);
  if (!remote) {
    try {
      await ensureAbsoluteDirectory(cwd);
    } catch {
      // Non-fatal
    }
  }

  // ── Log start ──────────────────────────────────────────────────────────
  await ctx.onLog(
    "stdout",
    `[hermes] Starting Hermes Agent (model=${model}, provider=${resolvedProvider} [${resolvedFrom}], timeout=${timeoutSec}s${maxTurns ? `, max_turns=${maxTurns}` : ""})\n`,
  );
  if (sessionId) {
    await ctx.onLog(
      "stdout",
      `[hermes] Resuming session: ${sessionId}\n`,
    );
  }

  // ── Execute ────────────────────────────────────────────────────────────
  // Hermes writes non-error noise to stderr (MCP init, INFO logs, etc).
  // Paperclip renders all stderr as red/error in the UI.
  // Wrap onLog to reclassify benign stderr lines as stdout, and to checkpoint
  // the session id from the stream-json init event before the process can die.
  let streamBuffer = "";
  let watchdog: NoProgressWatchdog | null = null;
  let checkpointedSessionId: string | null = null;
  // Only the first id counts: from a system/init event or the gateway's stderr
  // start banner. Tool output can echo other ids; a later one must never
  // replace the real session.
  const noteCheckpointSessionId = async (sessionId: string | undefined) => {
    if (checkpointedSessionId) return;
    if (!sessionId || !isPlausibleHermesSessionId(sessionId)) return;
    checkpointedSessionId = sessionId;
    if (ctx.onSessionCheckpoint && checkpointEnabled) {
      await ctx.onSessionCheckpoint({ sessionId });
    }
  };
  const noteInitSessionId = async (event: { type: string; subtype?: string; sessionId?: string }) => {
    if (event.type !== "system" || event.subtype !== "init") return;
    await noteCheckpointSessionId(event.sessionId);
  };
  const noteBannerSessionId = async (chunk: string) => {
    if (checkpointedSessionId) return;
    for (const line of chunk.split(/\r?\n/)) {
      const match = /^Session:\s+(\S+)\s*$/.exec(line);
      if (match) return noteCheckpointSessionId(match[1]);
    }
  };
  const forwardStdoutLines = async (raw: string, flushTail: boolean) => {
    streamBuffer += raw;
    const lines = streamBuffer.split("\n");
    streamBuffer = flushTail ? "" : (lines.pop() ?? "");
    const human: string[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const event = parseHermesStreamJsonLine(trimmed);
      if (!event) {
        human.push(line);
        continue;
      }
      await noteInitSessionId(event);
      watchdog?.noteEvent(event);
      const rendered = formatHermesStreamEventForLog(event);
      if (rendered) human.push(rendered);
    }
    if (human.length > 0) {
      await ctx.onLog("stdout", `${human.join("\n")}\n`);
    }
  };
  const wrappedOnLog = async (stream: "stdout" | "stderr", chunk: string) => {
    if (stream === "stderr") {
      await noteBannerSessionId(chunk);
      const trimmed = chunk.trimEnd();
      // Benign patterns that should NOT appear as errors:
      // - Structured log lines: [timestamp] INFO/DEBUG/WARN: ...
      // - MCP server registration messages
      // - Python import/site noise
      const isBenign = /^\[?\d{4}[-/]\d{2}[-/]\d{2}T/.test(trimmed) || // structured timestamps
        /^[A-Z]+:\s+(INFO|DEBUG|WARN|WARNING)\b/.test(trimmed) || // log levels
        /Successfully registered all tools/.test(trimmed) ||
        /MCP [Ss]erver/.test(trimmed) ||
        /tool registered successfully/.test(trimmed) ||
        /Application initialized/.test(trimmed);
      if (isBenign) {
        return ctx.onLog("stdout", chunk);
      }
    }
    // Flag off: forward stdout untouched so the old path is byte-identical.
    if (stream === "stdout" && checkpointEnabled) {
      return forwardStdoutLines(chunk, false);
    }
    return ctx.onLog(stream, chunk);
  };

  // Never start Hermes with an environment string the kernel refuses; remove
  // the query file once the process ends.
  for (const dropped of guardEnvStrings(env)) {
    await ctx.onLog(
      "stdout",
      `[hermes] Warning: left out environment variable ${dropped.key} (${dropped.bytes} bytes is over the kernel limit for one string)\n`,
    );
  }
  await ctx.onLog("stdout", `[hermes] Prompt: ${query.bytes} bytes via ${query.via}\n`);
  // PAR-13539: Hermes reports the end of its turn before lingering on
  // background-process notifications; stop it a short grace after that report
  // instead of letting it run follow-up turns until timeoutSec. Local runs only:
  // a remote report would sit on the other host.
  let postTurnGuard: PostTurnStopGuard | null = null;
  let postTurn: PostTurnStopOutcome | null = null;
  if (!remote && postTurnExitGraceSec > 0) {
    postTurnGuard = await startPostTurnStopGuard({
      graceSec: postTurnExitGraceSec,
      killGraceSec: graceSec,
      getProcess: () => {
        const running = runningProcesses.get(ctx.runId);
        const pid = running?.child.pid;
        if (!running || typeof pid !== "number" || running.child.exitCode !== null || running.child.signalCode !== null) {
          return null;
        }
        return { pid, signal: (signal) => signalRunningProcess(running, signal) };
      },
      onLog: (line) => ctx.onLog("stdout", line),
    });
    if (postTurnGuard) env[TURN_REPORT_FILE_ENV] = postTurnGuard.reportPath;
  }
  // PAR-21790: no turn started, or no model/tool event, for noProgressTimeoutSec
  // ends the run with no_progress instead of waiting for timeoutSec. The ssh
  // client is a local child too; stopping it ends the remote tree below.
  if (streamJsonEvents && noProgressTimeoutSec > 0) {
    watchdog = startNoProgressWatchdog({
      limitSec: noProgressTimeoutSec,
      killGraceSec: graceSec,
      getProcess: () => {
        const running = runningProcesses.get(ctx.runId);
        if (!running || running.child.exitCode !== null || running.child.signalCode !== null) return null;
        return { signal: (signal) => signalRunningProcess(running, signal) };
      },
      onLog: (line) => ctx.onLog("stdout", line),
    });
  }
  let noProgress: NoProgressStall | null = null;
  let result: Awaited<ReturnType<typeof runChildProcess>>;
  const meteredBox: { last: Awaited<ReturnType<typeof resolveRun>> | null } = { last: null };
  const parseAttempt = async (attempt: typeof result) => {
    const out = parseHermesOutput(attempt.stdout || "", attempt.stderr || "");
    // The regexes above never match current Hermes output and read prose as cost.
    // Take the session id from the lines Hermes prints, and tokens and cost from
    // its own session record.
    const metered = await resolveRun(attempt.stdout || "", attempt.stderr || "", hermesStoreEnv, resumeBaseline, remoteSessions);
    meteredBox.last = metered;
    out.sessionId = metered.sessionId ?? undefined;
    out.usage = metered.usage;
    out.costUsd = metered.costUsd;
    const streamed = parseHermesStreamJsonOutput(`${attempt.stdout || ""}\n${attempt.stderr || ""}`);
    const isStreamJson = hasHermesStreamJsonEvents(attempt.stdout || "");
    if (!out.sessionId && (streamed.sessionId || checkpointedSessionId)) {
      out.sessionId = streamed.sessionId || checkpointedSessionId || undefined;
    }
    if (isStreamJson) {
      out.response = streamed.response;
    } else if (!out.response && streamed.response) {
      out.response = streamed.response;
    }
    if (!out.usage && streamed.usage) out.usage = streamed.usage;
    if (!out.errorMessage && streamed.errorMessage) out.errorMessage = streamed.errorMessage;
    return out;
  };
  let parsed: ParsedOutput | null = null;
  try {
    if (remote && remoteQuery) {
      // Fail early with a clear message when hermes is not installed on the host.
      await ensureAdapterExecutionTargetCommandResolvable(hermesCmd, remote.target, remote.cwd, env, {
        timeoutSec: 30,
      });
      await ctx.onLog("stdout", `[hermes] Running on ${describeAdapterExecutionTarget(remote.target)} in ${remote.cwd}\n`);
      const wrapped = wrapWithPidFile(remoteQuery.pidFile, hermesCmd, args);
      result = await runAdapterExecutionTargetProcess(ctx.runId, remote.target, wrapped.command, wrapped.args, {
        cwd: remote.cwd,
        env,
        timeoutSec,
        graceSec,
        onLog: wrappedOnLog,
        onSpawn: ctx.onSpawn,
        onRuntimeProgress: ctx.onRuntimeProgress,
        runLogTail: remote.bridge?.runLogTail,
        settleRunDisposition: remote.bridge?.settleRunDisposition,
      });
      // Timeout or cancel only ends the local ssh client; end the remote tree too.
      if (result.timedOut || result.signal) {
        await killRemoteTree(remote.run, remoteQuery.pidFile, graceSec);
      }
    } else {
      const startedAt = Date.now();
      const runLocal = (attemptTimeoutSec: number) =>
        runChildProcess(ctx.runId, hermesCmd, args, {
          cwd,
          env,
          timeoutSec: attemptTimeoutSec,
          graceSec,
          onLog: wrappedOnLog,
          onSpawn: ctx.onSpawn,
        });
      result = await runLocal(timeoutSec);
      noProgress = watchdog?.stall() ?? null;
      // The gateway dies with every server restart; a run that starts while it
      // boots fails fast. Try once more (the query file is still in place).
      if (streamBuffer.trim()) await forwardStdoutLines("\n", true);
      if (!noProgress && !ctx.signal?.aborted && result.exitCode !== 0 && !result.timedOut && result.signal === null) {
        parsed = await parseAttempt(result);
        const remainingSec = timeoutSec > 0 ? timeoutSec - (Date.now() - startedAt) / 1000 : 0;
        if (
          gatewayWasNotReady(result, parsed) &&
          (timeoutSec <= 0 || remainingSec >= GATEWAY_RETRY_MIN_REMAINING_SEC)
        ) {
          await ctx.onLog("stdout", "[hermes] Hermes gateway was still starting; trying once more\n");
          parsed = null;
          result = await runLocal(timeoutSec > 0 ? Math.floor(remainingSec) : 0);
        }
      }
    }
  } catch (err) {
    if (remote && remoteQuery) await killRemoteTree(remote.run, remoteQuery.pidFile, graceSec);
    throw err;
  } finally {
    watchdog?.stop();
    noProgress = watchdog?.stall() ?? null;
    await query.cleanup();
    if (postTurnGuard) postTurn = await postTurnGuard.finish();
  }
  if (streamBuffer.trim()) {
    await forwardStdoutLines("\n", true);
  }

  // Stopped after its turn: the turn's own outcome is the run's outcome. Hermes
  // prints the answer and the session_id line only at exit, so take them from
  // the turn report and the session we know.
  let parseStderr = result.stderr || "";
  const stoppedTurn = postTurn?.stopped && postTurn.report && !result.timedOut ? postTurn.report : null;
  if (stoppedTurn) {
    await ctx.onLog(
      "stdout",
      `[hermes] Stopped after the turn ended (signal ${result.signal ?? "none"}${postTurn?.forceKilled ? ", force-killed" : ""}); booking the turn's exit code ${stoppedTurn.exitCode}.\n`,
    );
    result = { ...result, exitCode: stoppedTurn.exitCode, signal: null };
    const knownSessionId = checkpointedSessionId ?? sessionId;
    if (!parseSessionId(result.stdout || "", parseStderr) && knownSessionId) {
      parseStderr += `\nsession_id: ${knownSessionId}\n`;
    }
  }

  // ── Parse output ───────────────────────────────────────────────────────
  parsed = stoppedTurn ? await parseAttempt({ ...result, stderr: parseStderr }) : (parsed ?? (await parseAttempt(result)));
  if (stoppedTurn?.reply) parsed.response = stoppedTurn.reply;
  if (stoppedTurn?.error && stoppedTurn.exitCode !== 0 && !parsed.errorMessage) parsed.errorMessage = stoppedTurn.error;

  // PAR-21851: killing `hermes chat -Q` (timeout, no-progress watchdog, cancel)
  // only detaches the client; its turn keeps running in the gateway. Stop it
  // with the gateway's session.interrupt. Best effort, never fails the run.
  if (!stoppedTurn && (result.timedOut || noProgress !== null || result.signal !== null || ctx.signal?.aborted)) {
    await interruptGatewayTurn({
      hermesCmd,
      sessionId: checkpointedSessionId ?? parsed.sessionId ?? sessionId,
      hermesHome: remote ? hermesStoreEnv.HERMES_HOME : (env.HERMES_HOME ?? hermesStoreEnv.HERMES_HOME),
      run: remote
        ? (command, args, options) => remote.run(command, args, options)
        : (command, args, options) =>
            runChildProcess(`${ctx.runId}:hermes-interrupt`, command, args, {
              cwd,
              env,
              stdin: options.stdin,
              timeoutSec: options.timeoutSec,
              graceSec: 5,
              onLog: async () => undefined,
            }),
      onLog: (line) => ctx.onLog("stdout", line),
    });
  }
  const lastMetered = meteredBox.last;
  if (lastMetered?.usage) {
    await ctx.onLog(
      "stdout",
      `[hermes] Usage: input ${lastMetered.usage.inputTokens}, cached ${lastMetered.usage.cachedInputTokens ?? 0}, output ${lastMetered.usage.outputTokens}${lastMetered.costUsd !== undefined ? `, cost $${lastMetered.costUsd.toFixed(4)} (Hermes estimate)` : ""}\n`,
    );
  }
  await ctx.onLog(
    "stdout",
    `[hermes] Exit code: ${result.exitCode ?? "null"}, timed out: ${result.timedOut}\n`,
  );
  if (parsed.sessionId) {
    await ctx.onLog("stdout", `[hermes] Session: ${parsed.sessionId}\n`);
  }

  // ── Build result ───────────────────────────────────────────────────────
  const executionResult: AdapterExecutionResult = {
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    provider: resolvedProvider,
    model,
  };

  const inputRequired = detectInputRequired(result.stdout || "", result.stderr || "");
  let providerQuota: HermesProviderQuotaFailure | null = null;
  if (noProgress && !result.timedOut) {
    executionResult.errorMessage = noProgress.reason;
    executionResult.errorCode = NO_PROGRESS_ERROR_CODE;
  } else if (inputRequired) {
    executionResult.errorMessage = inputRequired;
    executionResult.errorCode = "hermes_input_required";
  } else {
    if (parsed.errorMessage) {
      executionResult.errorMessage = parsed.errorMessage;
    } else if (!result.timedOut && typeof result.exitCode === "number" && result.exitCode !== 0) {
      executionResult.errorMessage = `Hermes exited with code ${result.exitCode}`;
    }
    const runFailed =
      !result.timedOut &&
      (Boolean(parsed.errorMessage) || (typeof result.exitCode === "number" && result.exitCode !== 0));
    if (runFailed) {
      providerQuota = classifyHermesProviderQuota({
        errorMessage: executionResult.errorMessage,
        stdout: result.stdout,
        stderr: result.stderr,
      });
      if (providerQuota) {
        executionResult.errorCode = providerQuota.errorCode;
        executionResult.errorFamily = providerQuota.errorFamily;
        executionResult.retryNotBefore = providerQuota.retryNotBefore;
      }
    }
  }

  if (parsed.usage) {
    executionResult.usage = parsed.usage;
    // This is the run's own usage, not a session total (the host would
    // otherwise subtract the previous run's).
    executionResult.usageBasis = "per_run";
    // Unset means "subscription_included": Hermes agents run on the company's
    // subscription, so the host keeps the tokens and books no cents. Set
    // adapterConfig.billingType (e.g. "api") to override.
    executionResult.billingType =
      (cfgString(config.billingType) as AdapterExecutionResult["billingType"]) || "subscription_included";
  }

  if (parsed.costUsd !== undefined) {
    executionResult.costUsd = parsed.costUsd;
  }

  // Summary from agent response. An echo-only stdout is not a summary.
  if (parsed.response) {
    executionResult.summary = parsed.response.slice(0, 2000);
  }

  const echoOnly =
    STRIP_HERMES_QUERY_ECHO &&
    !parsed.response &&
    stdoutStartsWithQueryEcho(result.stdout || "");

  // Set resultJson so Paperclip can persist run metadata (used for UI display + auto-comments)
  executionResult.resultJson = {
    result: parsed.response || "",
    session_id: parsed.sessionId || null,
    usage: parsed.usage || null,
    cost_usd: parsed.costUsd ?? null,
    ...(providerQuota
      ? {
          errorFamily: providerQuota.errorFamily,
          ...(providerQuota.retryNotBefore
            ? {
                retryNotBefore: providerQuota.retryNotBefore,
                transientRetryNotBefore: providerQuota.retryNotBefore,
                providerQuotaRetryNotBefore: providerQuota.retryNotBefore,
              }
            : {}),
        }
      : {}),
    ...(echoOnly ? { agentPromptEchoWithheld: true } : {}),
    ...(noProgress && !result.timedOut
      ? { noProgress: { phase: noProgress.phase, limitSec: noProgress.limitSec, lastEvent: noProgress.lastEvent } }
      : {}),
    ...(stoppedTurn
      ? {
          postTurnStop: {
            reason: "hermes_post_turn_linger",
            graceSec: postTurnExitGraceSec,
            forceKilled: postTurn?.forceKilled === true,
          },
        }
      : {}),
  };

  // Store session ID for next run
  if (persistSession && parsed.sessionId) {
    executionResult.sessionParams = {
      sessionId: parsed.sessionId,
      ...(remote ? { remoteExecution: adapterExecutionTargetSessionIdentity(remote.identity) } : {}),
    };
    executionResult.sessionDisplayId = parsed.sessionId.slice(0, 16);
  }
  // A kept warm process loads the session this cold voice run saved (not awaited).
  if (voiceWarmTarget) void reloadAfterColdRun(voiceWarmTarget, parsed.sessionId ?? null);

  return executionResult;
}
