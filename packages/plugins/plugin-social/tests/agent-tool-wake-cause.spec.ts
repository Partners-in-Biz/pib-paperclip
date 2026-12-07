/**
 * PAR-17088 (stage 1b): the Reviewer's verdict and the delegated approver's return are agent tool calls. The wake they
 * cause names the agent AND its run (never the agent service, never an agent without its run).
 */
import { describe, expect, it } from "vitest";
import { recordReviewVerdictRecord, returnPostAsDelegateRecord } from "../src/service.js";
import { approvalWorld, REVIEWER_AGENT } from "./world.js";
import { delegateWorld, RHEA } from "./delegate-world.js";

type WakeCall = [string, string, Record<string, unknown>];

function wakeOptions(ctx: unknown): Record<string, unknown>[] {
  const requestWakeup = (ctx as { issues: { requestWakeup: { mock: { calls: WakeCall[] } } } }).issues.requestWakeup;
  return requestWakeup.mock.calls.map(([, , options]) => options);
}

describe("the Reviewer's verdict (record-review-verdict) names the Reviewer's run as the cause of its wake", () => {
  it("changes: the Social agent's wake names the Reviewer agent and its run", async () => {
    const w = approvalWorld({ reviewer: "rev-1", reviewIssue: "iss-9" });
    await recordReviewVerdictRecord(w.ctx, REVIEWER_AGENT, { postId: "p1", verdict: "changes", notes: "The price is wrong." });
    expect(w.wakeups).toEqual(["iss-9"]);
    expect(wakeOptions(w.ctx)).toEqual([expect.objectContaining({ actorRunId: "run-2", actorAgentId: "rev-1" })]);
  });

  it("pass with no destinations to score: the hand-off that follows names the Reviewer's run", async () => {
    const w = approvalWorld({ reviewer: "rev-1", policy: { require_owner: false, require_client: true }, reviewIssue: "iss-9" });
    w.post.status = "review";
    const result = await recordReviewVerdictRecord(w.ctx, REVIEWER_AGENT, { postId: "p1", verdict: "pass", notes: null });
    expect(result).toMatchObject({ recorded: true, verdict: "pass" });
    expect(wakeOptions(w.ctx).length).toBeGreaterThan(0);
    for (const options of wakeOptions(w.ctx)) {
      expect(options).toEqual(expect.objectContaining({ actorRunId: "run-2", actorAgentId: "rev-1" }));
    }
  });
});

describe("the delegated approver's return (return-post-as-delegate) names the delegate's run as the cause of its wake", () => {
  it("the Social agent's wake names the delegate agent and its run", async () => {
    const w = delegateWorld();
    w.pass();
    const result = (await returnPostAsDelegateRecord(w.ctx, RHEA, { postId: "p1", notes: "Alt text missing." })) as { returned: boolean };
    expect(result.returned).toBe(true);
    expect(wakeOptions(w.ctx)).toEqual([expect.objectContaining({ actorRunId: "run-3", actorAgentId: "ag-rhea" })]);
  });
});
