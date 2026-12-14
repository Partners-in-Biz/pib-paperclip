import { describe, expect, it } from "vitest";
import {
  deriveTaskKeyWithHeartbeatFallback,
  shouldResetTaskSessionForWake,
} from "../services/heartbeat.ts";

// PAR-19458: guards for the wake kinds whose reuse fell in the 14 Dec
// scorecard. Both resume the issue's task session when one exists; their low
// reuse came from missing sessions, not from these rules.

describe("session reuse for retry and plugin wakes", () => {
  it("a provider_limit_retry keeps the retried run's task key and does not reset the session", () => {
    const retryContext = {
      issueId: "issue-1",
      taskId: "issue-1",
      taskKey: "issue-1",
      wakeReason: "provider_limit_retry",
      retryReason: "ai_connection_pool_wait",
      retryOfRunId: "run-1",
    };
    expect(deriveTaskKeyWithHeartbeatFallback(retryContext, null)).toBe("issue-1");
    expect(shouldResetTaskSessionForWake(retryContext)).toBe(false);
  });

  it.each([
    "Social post needs a review",
    "Changes requested on a social post",
    "Social post needs the delegated approver",
    "Social post sent for review again",
    "Planned social post is not scheduled",
    "Escalation: issue is blocked",
  ])("plugin wake %j is keyed to its issue and does not reset the session", (wakeReason) => {
    // Shape written by plugin-host-services issues.requestWakeup.
    const pluginContext = {
      issueId: "issue-2",
      taskId: "issue-2",
      wakeReason,
      source: "plugin.issue.requestWakeup",
      pluginId: "plugin-1",
      pluginKey: "social",
    };
    expect(deriveTaskKeyWithHeartbeatFallback(pluginContext, null)).toBe("issue-2");
    expect(shouldResetTaskSessionForWake(pluginContext)).toBe(false);
  });
});
