/**
 * PAR-19108: hermes_local must classify provider quota exhaustion (e.g.
 * "You've hit your weekly limit · resets 6am (UTC)") as `provider_quota`
 * with `errorFamily: "provider_quota"` and `retryNotBefore`, so Paperclip
 * schedules a quota-reset wait instead of a 30s `transient_failure` retry
 * that immediately fails again with 0 tokens.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const childResult = vi.hoisted(() => ({
  exitCode: 1 as number | null,
  signal: null as string | null,
  timedOut: false,
  stdout: "",
  stderr: "",
}));

vi.mock("@paperclipai/adapter-utils/server-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-utils/server-utils")>();
  return {
    ...actual,
    runChildProcess: vi.fn(async () => ({ ...childResult })),
  };
});

import { execute } from "./execute.js";

function makeCtx(config: Record<string, unknown> = {}) {
  return {
    runId: "run-quota-1",
    agent: { id: "agent-quinn", companyId: "company-1", name: "Quinn", adapterType: "hermes_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { command: "/usr/bin/hermes", timeoutSec: 60, graceSec: 5, ...config },
    context: { issueId: "issue-1", wakeReason: "issue_blockers_resolved", paperclipWake: null },
    onLog: vi.fn(async (_stream: string, _chunk: string) => undefined),
    onMeta: vi.fn(async () => undefined),
    onSpawn: vi.fn(async () => undefined),
  };
}

describe("hermes-local provider_quota classification (PAR-19108)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T11:23:52.000Z"));
    childResult.exitCode = 1;
    childResult.signal = null;
    childResult.timedOut = false;
    childResult.stdout = "";
    childResult.stderr = "";
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("classifies weekly limit HTTP 429 output as provider_quota with parsed UTC reset time", async () => {
    childResult.stdout = [
      "HTTP 429: Incomplete upstream response (first upstream attempt: status 429, capture incomplete, native retries denied: 0, upstream said: This request would exceed your account's rate limit. Please try again later.): You've hit your weekly limit · resets 6am (UTC) (request_id=req_011ChwkGZv6y7J8eDq3ztDpv)",
      "session_id: local-abc123",
    ].join("\n");

    const result = await execute(makeCtx() as never);

    expect(result.errorCode).toBe("provider_quota");
    expect(result.errorFamily).toBe("provider_quota");
    expect(result.retryNotBefore).toBe("2026-12-13T06:00:00.000Z");
    expect(result.resultJson).toMatchObject({
      errorFamily: "provider_quota",
      retryNotBefore: "2026-12-13T06:00:00.000Z",
      transientRetryNotBefore: "2026-12-13T06:00:00.000Z",
      providerQuotaRetryNotBefore: "2026-12-13T06:00:00.000Z",
    });
  });

  it("classifies session/usage limit without reset time as provider_quota with null retryNotBefore", async () => {
    childResult.stderr = "Error: Claude usage limit reached — 5-hour limit reached.";

    const result = await execute(makeCtx() as never);

    expect(result.errorCode).toBe("provider_quota");
    expect(result.errorFamily).toBe("provider_quota");
    expect(result.retryNotBefore).toBeNull();
  });

  it("does not classify ordinary non-quota failures as provider_quota", async () => {
    childResult.stderr = "HTTP 503: Service temporarily unavailable";

    const result = await execute(makeCtx() as never);

    expect(result.errorCode).toBeUndefined();
    expect(result.errorFamily).toBeUndefined();
  });

  it("does not classify a non-quota failure whose stdout merely mentions 'extra usage'", async () => {
    childResult.stdout = "Docs check: billing guide explains extra usage tiers for enterprise plans.";
    childResult.stderr = "Command failed with exit code 1";

    const result = await execute(makeCtx() as never);

    expect(result.errorCode).toBeUndefined();
    expect(result.errorFamily).toBeUndefined();
    expect(result.retryNotBefore).toBeUndefined();
  });

  it("does not classify a successful run whose prose mentions quota limits", async () => {
    childResult.exitCode = 0;
    childResult.stdout = "Summary: investigated You've hit your weekly limit · resets 6am (UTC) in logs.\nsession_id: local-ok1";

    const result = await execute(makeCtx() as never);

    expect(result.errorCode).toBeUndefined();
    expect(result.errorFamily).toBeUndefined();
    expect(result.retryNotBefore).toBeUndefined();
  });
});
