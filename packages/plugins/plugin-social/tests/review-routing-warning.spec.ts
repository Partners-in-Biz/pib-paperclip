/** PAR-23020: `request-review` never succeeds silently when a review issue should have opened. */
import { describe, expect, it, vi } from "vitest";
import { transitionPost } from "../src/service.js";
import { approvalWorld, PERSON, REVIEWER_AGENT } from "./world.js";

const POLICY = { require_reviewer: true };

async function send(w: ReturnType<typeof approvalWorld>) {
  return (await transitionPost(w.ctx, PERSON, "p1", "review")) as { reviewIssueId?: string | null; warning?: string };
}

function world(opts: Parameters<typeof approvalWorld>[0]) {
  const w = approvalWorld(opts);
  w.post.status = "draft";
  const warn = vi.fn();
  w.ctx.logger.warn = warn;
  return { w, warn };
}

describe("request-review says whether a review issue opened", () => {
  it("returns the issue id and no warning when it opened", async () => {
    const { w } = world({ policy: POLICY, reviewer: REVIEWER_AGENT.agentId });
    const result = await send(w);
    expect(result.reviewIssueId).toBe("iss-1");
    expect(result.warning).toBeUndefined();
  });

  it("opens the issue when the roles copy is stale and the Reviewer has recovered", async () => {
    const { w } = world({ policy: POLICY, reviewer: REVIEWER_AGENT.agentId, reviewerStatus: "error" });
    const result = await send(w);
    expect(result.reviewIssueId).toBe("iss-1");
    expect(result.warning).toBeUndefined();
    expect(w.created[0]).toMatchObject({ assigneeAgentId: REVIEWER_AGENT.agentId });
  });

  it("warns with the reason when creating the issue throws, and leaves the post in review", async () => {
    const { w, warn } = world({ policy: POLICY, reviewer: REVIEWER_AGENT.agentId });
    vi.mocked(w.ctx.issues.create).mockRejectedValue(new Error("host said no"));
    const result = await send(w);
    expect(result).toMatchObject({ reviewIssueId: null, warning: "No review issue was opened: host said no." });
    expect(w.post.status).toBe("review");
    expect(warn).toHaveBeenCalledWith("Social review routing failed", expect.objectContaining({ error: "host said no" }));
  });

  it("warns when a Reviewer is set but cannot take work", async () => {
    const { w, warn } = world({ policy: POLICY, reviewer: REVIEWER_AGENT.agentId, reviewerStatus: "paused" });
    vi.mocked(w.ctx.agents.get).mockResolvedValue({ id: REVIEWER_AGENT.agentId, status: "paused" } as never);
    const result = await send(w);
    expect(result.reviewIssueId).toBeNull();
    expect(result.warning).toContain("cannot take work (status: paused)");
    expect(w.created).toEqual([]);
    expect(warn).toHaveBeenCalledWith("Social review has no usable Reviewer", expect.objectContaining({ postId: "p1" }));
  });

  it("warns when the policy requires the Reviewer and Social has none on record", async () => {
    const { w, warn } = world({ policy: POLICY });
    const result = await send(w);
    expect(result.warning).toContain("Social has no Reviewer on record");
    expect(warn).toHaveBeenCalledWith("Social review has no usable Reviewer", expect.objectContaining({ postId: "p1" }));
  });

  it("does not warn when no Reviewer is set by design", async () => {
    const { w, warn } = world({});
    const result = await send(w);
    expect(result.reviewIssueId).toBeNull();
    expect(result.warning).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });
});
