import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import type { ExecutionContinuationEnvelope } from "@paperclipai/shared";
import {
  boundContinuationHistory,
  type ContinuationHistoryWindow,
} from "@paperclipai/adapter-utils/server-utils";

/**
 * Host-side context guard for external adapter plugins.
 *
 * External adapters (e.g. `@weslleycapelari/adapter-antigravity-local`) bundle
 * their own copy of upstream `@paperclipai/adapter-utils` (which may lack
 * Paperclip's turn-1 `boundContinuationHistory` cap) and may pass the rendered
 * prompt as a single CLI argument (`agy -p <prompt>`). On Linux, any single
 * `argv` or `envp` string >= 131,072 bytes (`MAX_ARG_STRLEN`) fails `execve()`
 * with `spawn E2BIG`.
 *
 * Bounding `executionContinuation` and capping total prompt-bearing context
 * fields at the external-adapter registration boundary keeps normal wakes
 * unchanged while guaranteeing large-thread wakes never trigger `E2BIG`.
 */

export const EXTERNAL_ADAPTER_WAKE_CONTEXT_DEFAULT_MAX_BYTES = 80_000;
export const EXTERNAL_ADAPTER_WAKE_CONTEXT_MIN_MAX_BYTES = 16_000;
export const EXTERNAL_ADAPTER_WAKE_CONTEXT_MAX_MAX_BYTES = 110_000;

const TRUNCATION_NOTE_SUFFIX =
  "\n[truncated for external adapter argv safety; fetch full content via the Paperclip API]";

type JsonRecord = Record<string, unknown>;
type ContinuationMessage = ExecutionContinuationEnvelope["messages"][number];
type BoundedExecutionContinuationEnvelope = ExecutionContinuationEnvelope & {
  historyWindow?: NonNullable<ContinuationHistoryWindow["omitted"]>;
};

export function externalAdapterWakeContextMaxBytes(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = Number.parseInt(String(env.PIB_EXTERNAL_ADAPTER_WAKE_MAX_BYTES ?? ""), 10);
  return Number.isFinite(raw)
    ? Math.min(
        Math.max(raw, EXTERNAL_ADAPTER_WAKE_CONTEXT_MIN_MAX_BYTES),
        EXTERNAL_ADAPTER_WAKE_CONTEXT_MAX_MAX_BYTES,
      )
    : EXTERNAL_ADAPTER_WAKE_CONTEXT_DEFAULT_MAX_BYTES;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isContinuationEnvelope(value: unknown): value is ExecutionContinuationEnvelope {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.issueId === "string" &&
    Array.isArray(value.messages)
  );
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function jsonBytes(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === "string") return utf8Bytes(value);
  return utf8Bytes(JSON.stringify(value) ?? "");
}

function clipUtf8String(text: string, maxBytes: number): string {
  if (utf8Bytes(text) <= maxBytes) return text;
  const noteBytes = utf8Bytes(TRUNCATION_NOTE_SUFFIX);
  const contentBudget = Math.max(0, maxBytes - noteBytes);
  if (contentBudget === 0) {
    return Buffer.from(TRUNCATION_NOTE_SUFFIX, "utf8")
      .subarray(0, Math.max(0, maxBytes))
      .toString("utf8");
  }
  // Slice by UTF-8 byte length safely without splitting multi-byte code points.
  let end = Math.min(text.length, contentBudget);
  let slice = text.slice(0, end);
  while (utf8Bytes(slice) > contentBudget && end > 0) {
    const excess = utf8Bytes(slice) - contentBudget;
    end = Math.max(0, end - Math.max(1, Math.ceil(excess / 2)));
    slice = text.slice(0, end);
  }
  return `${slice}${TRUNCATION_NOTE_SUFFIX}`;
}

function clipResultField(value: unknown, maxBytes: number): unknown {
  if (value === undefined || value === null) return value;
  const bytes = jsonBytes(value);
  return bytes > maxBytes ? { truncated: true, bytes } : value;
}

function clipMessagesToBudget(
  messages: readonly ContinuationMessage[],
  budgetBytes: number,
): ContinuationMessage[] {
  if (messages.length === 0) return [];
  if (jsonBytes(messages) <= budgetBytes) return [...messages];

  const perMessageBudget = Math.max(
    512,
    Math.floor(budgetBytes / Math.max(1, messages.length)) - 256,
  );
  const clipped = messages.map((message) =>
    typeof message.body === "string" && utf8Bytes(message.body) > perMessageBudget
      ? { ...message, body: clipUtf8String(message.body, perMessageBudget) }
      : { ...message },
  );

  if (jsonBytes(clipped) <= budgetBytes) return clipped;

  // Still over budget (many messages or heavy metadata): keep newest messages that fit.
  const kept: ContinuationMessage[] = [];
  let used = 2; // "[]"
  for (let i = clipped.length - 1; i >= 0; i -= 1) {
    const entry = clipped[i]!;
    const entryBytes = jsonBytes(entry) + (kept.length > 0 ? 1 : 0);
    if (used + entryBytes > budgetBytes && kept.length > 0) break;
    kept.unshift(entry);
    used += entryBytes;
  }
  return kept;
}

function boundContinuationEnvelope(
  envelope: ExecutionContinuationEnvelope,
  maxBytes: number,
): BoundedExecutionContinuationEnvelope {
  const historyWindow = boundContinuationHistory(envelope);
  const base: BoundedExecutionContinuationEnvelope = {
    ...envelope,
    messages: historyWindow.messages,
    ...(historyWindow.omitted ? { historyWindow: historyWindow.omitted } : {}),
  };

  if (jsonBytes(base) <= maxBytes) {
    return base;
  }

  const next: BoundedExecutionContinuationEnvelope = {
    ...base,
    objective:
      typeof base.objective === "string"
        ? clipUtf8String(base.objective, Math.min(4_000, Math.floor(maxBytes * 0.15)))
        : base.objective,
    completedWork:
      typeof base.completedWork === "string"
        ? clipUtf8String(base.completedWork, Math.min(4_000, Math.floor(maxBytes * 0.15)))
        : base.completedWork,
    completedActions: Array.isArray(base.completedActions)
      ? base.completedActions.map((action) => ({
          ...action,
          result: clipResultField(action.result, 1_000),
        }))
      : base.completedActions,
    interactionOutcomes: Array.isArray(base.interactionOutcomes)
      ? base.interactionOutcomes.map((outcome) => ({
          ...outcome,
          result: clipResultField(outcome.result, 1_000),
        }))
      : base.interactionOutcomes,
    recoveryOutcomes: Array.isArray(base.recoveryOutcomes)
      ? base.recoveryOutcomes.map((outcome) => ({
          ...outcome,
          decision: clipResultField(outcome.decision, 1_000),
        }))
      : base.recoveryOutcomes,
  };

  if (jsonBytes(next) <= maxBytes) {
    return next;
  }

  const overheadBytes = jsonBytes({
    ...next,
    messages: [],
    ...(next.resumeDelta ? { resumeDelta: { ...next.resumeDelta, messages: [] } } : {}),
  });
  const remainingForMessages = Math.max(2_048, maxBytes - overheadBytes - 512);

  if (next.resumeDelta && Array.isArray(next.resumeDelta.messages)) {
    const deltaBudget = Math.max(1_024, Math.floor(remainingForMessages * 0.4));
    const historyBudget = Math.max(1_024, remainingForMessages - deltaBudget);
    next.resumeDelta = {
      ...next.resumeDelta,
      messages: clipMessagesToBudget(next.resumeDelta.messages, deltaBudget),
    };
    next.messages = clipMessagesToBudget(next.messages, historyBudget);
  } else {
    next.messages = clipMessagesToBudget(next.messages, remainingForMessages);
  }

  return next;
}

function clipWakeComments(comments: unknown[], budgetBytes: number): unknown[] {
  if (comments.length === 0 || jsonBytes(comments) <= budgetBytes) return comments;
  const perCommentBudget = Math.max(
    512,
    Math.floor(budgetBytes / Math.max(1, comments.length)) - 128,
  );
  const clipped = comments.map((entry) => {
    if (!isRecord(entry) || typeof entry.body !== "string") return entry;
    return utf8Bytes(entry.body) > perCommentBudget
      ? { ...entry, body: clipUtf8String(entry.body, perCommentBudget) }
      : entry;
  });
  if (jsonBytes(clipped) <= budgetBytes) return clipped;

  const kept: unknown[] = [];
  let used = 2;
  for (let i = clipped.length - 1; i >= 0; i -= 1) {
    const entry = clipped[i];
    const entryBytes = jsonBytes(entry) + (kept.length > 0 ? 1 : 0);
    if (used + entryBytes > budgetBytes && kept.length > 0) break;
    kept.unshift(entry);
    used += entryBytes;
  }
  return kept;
}

const TASK_MARKDOWN_KEYS = [
  "paperclipTaskMarkdown",
  "paperclipTaskMarkdownAssignment",
  "paperclipTaskMarkdownCompact",
  "paperclipTaskMarkdownAssignmentCompact",
] as const;

const HANDOFF_KEYS = [
  "paperclipFreshSessionHandoffMarkdown",
  "paperclipSessionHandoffMarkdown",
  "paperclipContinuationSummary",
] as const;

function measureRenderedContextBytes(
  context: JsonRecord,
  continuation: BoundedExecutionContinuationEnvelope | null,
): number {
  const wake = isRecord(context.paperclipWake) ? context.paperclipWake : null;
  const wakeIssue = wake && isRecord(wake.issue) ? wake.issue : null;
  const topIssue = isRecord(context.paperclipIssue) ? context.paperclipIssue : null;

  const continuationBytes = continuation ? jsonBytes(continuation) : 0;
  const wakeCommentsBytes = wake && Array.isArray(wake.comments) ? jsonBytes(wake.comments) : 0;
  const taskMarkdownBytes = TASK_MARKDOWN_KEYS.reduce((max, key) => {
    const value = context[key];
    return typeof value === "string" ? Math.max(max, utf8Bytes(value)) : max;
  }, 0);
  const handoffBytes = HANDOFF_KEYS.reduce((sum, key) => {
    const value = context[key];
    return typeof value === "string" ? sum + utf8Bytes(value) : sum;
  }, 0);
  const descriptionBytes = Math.max(
    typeof wakeIssue?.description === "string" ? utf8Bytes(wakeIssue.description) : 0,
    typeof topIssue?.description === "string" ? utf8Bytes(topIssue.description) : 0,
  );

  return continuationBytes + wakeCommentsBytes + taskMarkdownBytes + handoffBytes + descriptionBytes;
}

/**
 * Returns a shallow-cloned `AdapterExecutionContext` whose `executionContinuation`
 * and prompt-bearing context fields are bounded so external adapters cannot hit
 * Linux `spawn E2BIG` (`MAX_ARG_STRLEN` = 131,072 bytes) on large-thread wakes.
 */
export function boundExternalAdapterExecutionContext(
  ctx: AdapterExecutionContext,
  options: { maxBytes?: number } = {},
): AdapterExecutionContext {
  const maxBytes = options.maxBytes ?? externalAdapterWakeContextMaxBytes();
  const originalContext: JsonRecord = isRecord(ctx.context) ? ctx.context : {};
  const originalWake = isRecord(originalContext.paperclipWake)
    ? originalContext.paperclipWake
    : null;

  const sourceContinuation: ExecutionContinuationEnvelope | null =
    isContinuationEnvelope(ctx.executionContinuation)
      ? ctx.executionContinuation
      : originalWake && isContinuationEnvelope(originalWake.executionContinuation)
        ? originalWake.executionContinuation
        : isContinuationEnvelope(originalContext.executionContinuation)
          ? originalContext.executionContinuation
          : null;

  // Step 1: Always apply Paperclip's turn-1 continuation history window (15 messages / 25 KB)
  // and enforce a per-envelope hard cap so external adapters with older bundled adapter-utils
  // match built-in adapter history bounds.
  const continuationMaxBytes = Math.max(8_000, Math.floor(maxBytes * 0.55));
  let boundedContinuation: BoundedExecutionContinuationEnvelope | null = sourceContinuation
    ? boundContinuationEnvelope(sourceContinuation, continuationMaxBytes)
    : null;

  const nextContext: JsonRecord = { ...originalContext };
  let nextWake: JsonRecord | null = originalWake ? { ...originalWake } : null;

  if (boundedContinuation) {
    if (originalContext.executionContinuation !== undefined) {
      nextContext.executionContinuation = boundedContinuation;
    }
    if (nextWake && nextWake.executionContinuation !== undefined) {
      nextWake.executionContinuation = boundedContinuation;
    }
  }
  if (nextWake) {
    nextContext.paperclipWake = nextWake;
  }

  // Step 2: If combined prompt-bearing context fields still exceed `maxBytes`,
  // clip oversized task markdown, handoff notes, comments, and descriptions.
  if (measureRenderedContextBytes(nextContext, boundedContinuation) > maxBytes) {
    const taskBudget = Math.max(4_000, Math.floor(maxBytes * 0.25));
    const handoffBudget = Math.max(2_000, Math.floor(maxBytes * 0.1));
    const descriptionBudget = Math.max(2_000, Math.floor(maxBytes * 0.15));
    const commentsBudget = Math.max(4_000, Math.floor(maxBytes * 0.2));

    for (const key of TASK_MARKDOWN_KEYS) {
      const value = nextContext[key];
      if (typeof value === "string" && utf8Bytes(value) > taskBudget) {
        nextContext[key] = clipUtf8String(value, taskBudget);
      }
    }

    for (const key of HANDOFF_KEYS) {
      const value = nextContext[key];
      if (typeof value === "string" && utf8Bytes(value) > handoffBudget) {
        nextContext[key] = clipUtf8String(value, handoffBudget);
      }
    }

    if (isRecord(nextContext.paperclipIssue)) {
      const issue = nextContext.paperclipIssue;
      if (typeof issue.description === "string" && utf8Bytes(issue.description) > descriptionBudget) {
        nextContext.paperclipIssue = {
          ...issue,
          description: clipUtf8String(issue.description, descriptionBudget),
        };
      }
    }

    if (nextWake) {
      if (isRecord(nextWake.issue)) {
        const wakeIssue = nextWake.issue;
        if (
          typeof wakeIssue.description === "string" &&
          utf8Bytes(wakeIssue.description) > descriptionBudget
        ) {
          nextWake.issue = {
            ...wakeIssue,
            description: clipUtf8String(wakeIssue.description, descriptionBudget),
          };
        }
      }
      if (Array.isArray(nextWake.comments) && jsonBytes(nextWake.comments) > commentsBudget) {
        nextWake.comments = clipWakeComments(nextWake.comments, commentsBudget);
      }
      nextContext.paperclipWake = nextWake;
    }

    // Final pass: if continuation + remaining fields still exceed maxBytes, tighten continuation.
    const totalAfterClips = measureRenderedContextBytes(nextContext, boundedContinuation);
    if (boundedContinuation && totalAfterClips > maxBytes) {
      const nonContinuationBytes = totalAfterClips - jsonBytes(boundedContinuation);
      const tighterContinuationBudget = Math.max(4_096, maxBytes - nonContinuationBytes);
      boundedContinuation = boundContinuationEnvelope(boundedContinuation, tighterContinuationBudget);
      if (nextContext.executionContinuation !== undefined) {
        nextContext.executionContinuation = boundedContinuation;
      }
      if (nextWake && nextWake.executionContinuation !== undefined) {
        nextWake.executionContinuation = boundedContinuation;
        nextContext.paperclipWake = nextWake;
      }
    }
  }

  const lazyHandoffMaxBytes = Math.max(2_000, Math.floor(maxBytes * 0.2));
  const boundedGetFreshSessionHandoff = ctx.getFreshSessionHandoff
    ? async () => {
        const raw = await ctx.getFreshSessionHandoff!();
        if (typeof raw !== "string" || utf8Bytes(raw) <= lazyHandoffMaxBytes) return raw;
        return clipUtf8String(raw, lazyHandoffMaxBytes);
      }
    : undefined;

  return {
    ...ctx,
    ...(boundedContinuation !== null ? { executionContinuation: boundedContinuation } : {}),
    context: nextContext,
    ...(boundedGetFreshSessionHandoff ? { getFreshSessionHandoff: boundedGetFreshSessionHandoff } : {}),
  };
}
