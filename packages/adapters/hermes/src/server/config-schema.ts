import type { AdapterConfigSchema } from "@paperclipai/adapter-utils";

import {
  DEFAULT_GRACE_SEC,
  DEFAULT_TIMEOUT_SEC,
  VALID_PROVIDERS,
} from "../shared/constants.js";
import { DEFAULT_POST_TURN_EXIT_GRACE_SEC } from "./post-turn-stop.js";
import { DEFAULT_SLEEP_BUDGET_CALL_SEC, DEFAULT_SLEEP_BUDGET_RUN_SEC } from "./sleep-budget.js";
import { DEFAULT_NO_PROGRESS_TIMEOUT_SEC } from "./no-progress-watchdog.js";

function providerLabel(provider: string): string {
  if (provider === "auto") return "Auto";
  if (provider === "openai-codex") return "OpenAI Codex";
  if (provider === "kimi-coding") return "Kimi Coding";
  if (provider === "minimax-cn") return "MiniMax China";
  return provider
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function getConfigSchema(): AdapterConfigSchema {
  return {
    fields: [
      {
        key: "provider",
        label: "Provider",
        type: "select",
        default: "auto",
        options: VALID_PROVIDERS.map((provider) => ({
          value: provider,
          label: providerLabel(provider),
        })),
        hint: "Usually auto. Set this only when Hermes cannot infer the provider from the model or ~/.hermes/config.yaml.",
      },
      {
        key: "timeoutSec",
        label: "Timeout seconds",
        type: "number",
        default: DEFAULT_TIMEOUT_SEC,
      },
      {
        key: "graceSec",
        label: "Grace seconds",
        type: "number",
        default: DEFAULT_GRACE_SEC,
        hint: "Seconds to wait after SIGTERM before killing the Hermes process.",
      },
      {
        key: "postTurnExitGraceSec",
        label: "Post-turn exit seconds",
        type: "number",
        default: DEFAULT_POST_TURN_EXIT_GRACE_SEC,
        hint: "Seconds Hermes may keep running after its turn ended (background-process notifications) before it is stopped. 0 turns this off.",
      },
      {
        key: "sleepBudgetCallSec",
        label: "Longest wait per command (seconds)",
        type: "number",
        default: DEFAULT_SLEEP_BUDGET_CALL_SEC,
        hint: "A terminal command that sleeps or polls longer than this is refused, and the agent is told to set an issue monitor and end the run. 0 turns this off.",
      },
      {
        key: "sleepBudgetRunSec",
        label: "Total wait per run (seconds)",
        type: "number",
        default: DEFAULT_SLEEP_BUDGET_RUN_SEC,
        hint: "Total seconds a run may spend sleeping or polling in terminal commands. 0 turns this off.",
      },
      {
        key: "noProgressTimeoutSec",
        label: "No-progress seconds",
        type: "number",
        default: DEFAULT_NO_PROGRESS_TIMEOUT_SEC,
        hint: "Seconds without a model or tool event (or before the first one) after which the run is stopped with error no_progress. 0 turns this off.",
      },
      {
        key: "maxTurnsPerRun",
        label: "Max turns per run",
        type: "number",
        hint: "Optional Hermes --max-turns limit for tool-calling iterations.",
      },
      {
        key: "toolsets",
        label: "Toolsets",
        type: "text",
        hint: "Optional comma-separated Hermes toolsets, such as terminal,file,web.",
      },
      {
        key: "persistSession",
        label: "Persist session",
        type: "toggle",
        default: true,
        hint: "Resume Hermes sessions across Paperclip heartbeats.",
      },
      {
        key: "worktreeMode",
        label: "Hermes worktree mode",
        type: "toggle",
        default: false,
        hint: "Pass Hermes --worktree.",
      },
      {
        key: "checkpoints",
        label: "Checkpoints",
        type: "toggle",
        default: false,
        hint: "Pass Hermes --checkpoints.",
      },
      {
        key: "quiet",
        label: "Quiet output",
        type: "toggle",
        default: true,
        hint: "Pass Hermes --quiet for cleaner Paperclip run transcripts.",
      },
      {
        key: "verbose",
        label: "Verbose output",
        type: "toggle",
        default: false,
        hint: "Pass Hermes --verbose.",
      },
      {
        key: "paperclipApiUrl",
        label: "Paperclip API URL",
        type: "text",
        hint: "Optional API base override. Defaults to PAPERCLIP_API_URL.",
      },
      {
        key: "promptTemplate",
        label: "Prompt template",
        type: "textarea",
        hint: "Optional custom prompt template with {{variable}} placeholders.",
      },
    ],
  };
}
