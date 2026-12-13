import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import type {
  AdapterExecutionContext,
  AdapterExecutionResult,
  ServerAdapterModule,
} from "@paperclipai/adapter-utils";
import type { ExecutionContinuationEnvelope } from "@paperclipai/shared";
import {
  boundExternalAdapterExecutionContext,
  EXTERNAL_ADAPTER_WAKE_CONTEXT_DEFAULT_MAX_BYTES,
  externalAdapterWakeContextMaxBytes,
} from "./external-adapter-context-guard.js";
import { resolveExternalAdapterRegistration } from "./registry.js";

function makeMessage(
  index: number,
  body: string,
  overrides: Partial<ExecutionContinuationEnvelope["messages"][number]> = {},
): ExecutionContinuationEnvelope["messages"][number] {
  const ts = new Date(Date.UTC(2026, 11, 13, 0, index)).toISOString();
  return {
    id: `comment-${index}`,
    authorType: "agent",
    authorId: "agent-1",
    authorName: "Watchdog",
    createdByRunId: `run-${index}`,
    body,
    createdAt: ts,
    updatedAt: ts,
    deleted: false,
    sourceTrust: { kind: "agent" },
    ...overrides,
  };
}

function makeLargeThreadEnvelope(
  messageCount: number,
  bodySizeBytes: number,
): ExecutionContinuationEnvelope {
  const messages: ExecutionContinuationEnvelope["messages"] = [];
  for (let i = 0; i < messageCount; i += 1) {
    const isHuman = i === 0 || i === messageCount - 1;
    messages.push(
      makeMessage(
        i,
        `MSG_${i}_START ${"x".repeat(bodySizeBytes)} MSG_${i}_END`,
        isHuman
          ? { authorType: "user", authorId: "user-peet", createdByRunId: null }
          : undefined,
      ),
    );
  }
  return {
    version: 1,
    companyId: "company-1",
    issueId: "issue-watchdog",
    trigger: {
      reason: "issue_status_changed",
      interactionId: null,
      sourceRunId: null,
    },
    originCommentIds: [messages[messages.length - 1]!.id],
    objective: "Keep the fleet healthy and investigate watchdog alerts.",
    objectiveSource: {
      kind: "description",
      id: "issue-watchdog",
      revision: "rev-1",
    },
    messages,
    humanResponses: [],
    interactionOutcomes: [],
    recoveryOutcomes: [],
    completedWork: "Prior watchdog checks recorded.",
    completedActions: [],
    unresolvedInteractionIds: [],
    coverage: {
      kind: "full_task_history",
      throughCommentId: messages[messages.length - 1]?.id ?? null,
      summaryThroughCommentId: null,
    },
  };
}

function makeExecutionContext(
  envelope: ExecutionContinuationEnvelope,
  extraContext: Record<string, unknown> = {},
): AdapterExecutionContext {
  const paperclipWake: Record<string, unknown> = {
    issue: {
      id: envelope.issueId,
      identifier: "PAR-14031",
      title: "Fleet watchdog",
      description: "Monitors fleet health every 15 minutes.",
      status: "in_progress",
      priority: "high",
    },
    reason: "issue_status_changed",
    comments: [],
    executionContinuation: envelope,
  };

  return {
    runId: "run-test-e2big",
    agent: {
      id: "agent-lindi",
      companyId: "company-1",
      name: "Lindi",
      adapterType: "antigravity_local",
      adapterConfig: {},
    },
    runtime: {
      sessionId: null,
      sessionParams: null,
      sessionDisplayId: null,
      taskKey: envelope.issueId,
    },
    config: {},
    executionContinuation: envelope,
    context: {
      issueId: envelope.issueId,
      taskId: envelope.issueId,
      wakeReason: "issue_status_changed",
      executionContinuation: envelope,
      paperclipWake,
      paperclipTaskMarkdown: "# PAR-14031 Fleet watchdog\nMonitors fleet health.",
      paperclipFreshSessionHandoffMarkdown: "Recent handoff summary.",
      ...extraContext,
    },
    onLog: async () => undefined,
  };
}

function spawnWithArgvPrompt(prompt: string): Promise<{ exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", "process.exit(0)", "--", "-p", prompt], {
      stdio: "ignore",
    });
    child.once("error", reject);
    child.once("exit", (code) => resolve({ exitCode: code }));
  });
}

function createArgvPromptExternalAdapter(): {
  adapter: ServerAdapterModule;
  capturedContexts: AdapterExecutionContext[];
} {
  const capturedContexts: AdapterExecutionContext[] = [];
  const adapter: ServerAdapterModule = {
    type: "antigravity_local",
    async execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
      capturedContexts.push(ctx);
      // Mirrors @weslleycapelari/adapter-antigravity-local dist/server/execute.js:365
      // which serializes context.paperclipWake (with its older bundled adapter-utils
      // lacking boundContinuationHistory) and passes `-p <prompt>` in CLI argv.
      const wake = ctx.context.paperclipWake;
      const taskMd = typeof ctx.context.paperclipTaskMarkdown === "string"
        ? ctx.context.paperclipTaskMarkdown
        : "";
      const handoff = typeof ctx.context.paperclipFreshSessionHandoffMarkdown === "string"
        ? ctx.context.paperclipFreshSessionHandoffMarkdown
        : "";
      const lazyHandoff = ctx.getFreshSessionHandoff ? (await ctx.getFreshSessionHandoff()) ?? "" : "";
      const prompt = [JSON.stringify(wake), taskMd, handoff, lazyHandoff].join("\n\n");
      const proc = await spawnWithArgvPrompt(prompt);
      return {
        exitCode: proc.exitCode,
        signal: null,
        timedOut: false,
      };
    },
    async testEnvironment() {
      return {
        adapterType: "antigravity_local",
        status: "pass",
        checks: [],
        testedAt: new Date().toISOString(),
      };
    },
  };
  return { adapter, capturedContexts };
}

describe("external-adapter-context-guard (PAR-19146 spawn E2BIG)", () => {
  it("reproduces spawn E2BIG on >256 KB wake payload before guard and succeeds after resolveExternalAdapterRegistration", async () => {
    // 320 messages * ~1 KB = >350 KB (matches Lindi's PAR-14031 380 KB wake).
    const envelope = makeLargeThreadEnvelope(320, 1_000);
    expect(Buffer.byteLength(JSON.stringify(envelope), "utf8")).toBeGreaterThan(256 * 1024);

    const ctx = makeExecutionContext(envelope);
    const { adapter: unwrapped } = createArgvPromptExternalAdapter();

    // Red before fix: unwrapped external adapter passing `-p <prompt>` hits Linux MAX_ARG_STRLEN (E2BIG).
    await expect(unwrapped.execute(ctx)).rejects.toMatchObject({ code: "E2BIG" });

    // Green after fix: registered external adapter bounds the wake context before execute().
    const { adapter: rawForRegistration, capturedContexts } = createArgvPromptExternalAdapter();
    const registered = resolveExternalAdapterRegistration(rawForRegistration);
    const result = await registered.execute(ctx);

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(capturedContexts).toHaveLength(1);

    const received = capturedContexts[0]!;
    const receivedEnvelope = received.executionContinuation as ExecutionContinuationEnvelope & {
      historyWindow?: { omittedMessages: number; retrieval: string };
    };
    expect(receivedEnvelope.messages.length).toBeLessThanOrEqual(20);
    expect(receivedEnvelope.historyWindow?.omittedMessages).toBeGreaterThan(250);
    expect(receivedEnvelope.historyWindow?.retrieval).toBe("get_task_history");
    // Newest human/origin message and original human request are preserved.
    const receivedIds = new Set(receivedEnvelope.messages.map((m) => m.id));
    expect(receivedIds.has("comment-0")).toBe(true);
    expect(receivedIds.has("comment-319")).toBe(true);
  });

  it("prevents spawn E2BIG even when a single pinned comment, task markdown, and lazy handoff each exceed 256 KB", async () => {
    const hugeBody = "H".repeat(300_000);
    const envelope = makeLargeThreadEnvelope(2, 100);
    envelope.messages[1] = makeMessage(1, hugeBody, {
      authorType: "user",
      authorId: "user-peet",
      createdByRunId: null,
    });
    envelope.originCommentIds = ["comment-1"];

    const ctx = makeExecutionContext(envelope, {
      paperclipTaskMarkdown: "T".repeat(300_000),
      paperclipTaskMarkdownAssignment: "T".repeat(300_000),
      paperclipFreshSessionHandoffMarkdown: "F".repeat(300_000),
    });
    ctx.getFreshSessionHandoff = async () => "L".repeat(300_000);

    const { adapter: raw, capturedContexts } = createArgvPromptExternalAdapter();
    const registered = resolveExternalAdapterRegistration(raw);
    const result = await registered.execute(ctx);

    expect(result.exitCode).toBe(0);
    expect(capturedContexts).toHaveLength(1);

    const received = capturedContexts[0]!;
    const receivedTaskMd = String(received.context.paperclipTaskMarkdown ?? "");
    expect(Buffer.byteLength(receivedTaskMd, "utf8")).toBeLessThan(
      EXTERNAL_ADAPTER_WAKE_CONTEXT_DEFAULT_MAX_BYTES,
    );
    expect(receivedTaskMd).toContain("truncated for external adapter argv safety");

    const receivedLazyHandoff = await received.getFreshSessionHandoff!();
    expect(receivedLazyHandoff).toContain("truncated for external adapter argv safety");
    expect(Buffer.byteLength(receivedLazyHandoff ?? "", "utf8")).toBeLessThan(20_000);
  });

  it("leaves normal small wakes completely untouched and never mutates the caller context", () => {
    const envelope = makeLargeThreadEnvelope(4, 60);
    const ctx = makeExecutionContext(envelope);
    const originalSnapshot = JSON.stringify({
      executionContinuation: ctx.executionContinuation,
      context: ctx.context,
    });

    const bounded = boundExternalAdapterExecutionContext(ctx);
    expect(bounded.executionContinuation?.messages).toHaveLength(4);
    expect(bounded.executionContinuation?.messages[3]?.body).toBe(envelope.messages[3]?.body);
    expect(JSON.stringify({
      executionContinuation: ctx.executionContinuation,
      context: ctx.context,
    })).toBe(originalSnapshot);
  });

  it("does not mutate the caller context even when bounding a >256 KB wake payload", () => {
    const envelope = makeLargeThreadEnvelope(320, 1_000);
    const ctx = makeExecutionContext(envelope);

    const bounded = boundExternalAdapterExecutionContext(ctx);
    expect(ctx.executionContinuation?.messages).toHaveLength(320);
    const wakeBefore = ctx.context.paperclipWake as {
      executionContinuation: ExecutionContinuationEnvelope;
    };
    expect(wakeBefore.executionContinuation.messages).toHaveLength(320);
    expect(bounded.executionContinuation?.messages.length).toBeLessThan(30);
  });

  it("preserves small resumeDelta and bounds oversized >256 KB resumeDelta", async () => {
    const envelope = makeLargeThreadEnvelope(5, 80);
    envelope.resumeDelta = {
      baseRunId: "prior-run-1",
      messages: [makeMessage(99, "small delta update")],
    };
    const smallBounded = boundExternalAdapterExecutionContext(makeExecutionContext(envelope));
    expect(smallBounded.executionContinuation?.resumeDelta?.messages[0]?.body).toBe(
      "small delta update",
    );

    const hugeEnvelope = makeLargeThreadEnvelope(5, 80);
    hugeEnvelope.resumeDelta = {
      baseRunId: "prior-run-2",
      messages: [makeMessage(100, "D".repeat(300_000))],
    };
    const { adapter: raw } = createArgvPromptExternalAdapter();
    const registered = resolveExternalAdapterRegistration(raw);
    const result = await registered.execute(makeExecutionContext(hugeEnvelope));
    expect(result.exitCode).toBe(0);
  });

  it("clamps PIB_EXTERNAL_ADAPTER_WAKE_MAX_BYTES within safe bounds", () => {
    expect(externalAdapterWakeContextMaxBytes({})).toBe(
      EXTERNAL_ADAPTER_WAKE_CONTEXT_DEFAULT_MAX_BYTES,
    );
    expect(
      externalAdapterWakeContextMaxBytes({ PIB_EXTERNAL_ADAPTER_WAKE_MAX_BYTES: "500" }),
    ).toBe(16_000);
    expect(
      externalAdapterWakeContextMaxBytes({ PIB_EXTERNAL_ADAPTER_WAKE_MAX_BYTES: "999999" }),
    ).toBe(110_000);
    expect(
      externalAdapterWakeContextMaxBytes({ PIB_EXTERNAL_ADAPTER_WAKE_MAX_BYTES: "64000" }),
    ).toBe(64_000);
  });
});
