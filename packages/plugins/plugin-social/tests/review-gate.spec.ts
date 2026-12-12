/**
 * PAR-18527: no delegate approval, schedule, retry or publish unless the Reviewer's latest verdict is a pass of the current
 * content version with no "changes" from any stage after it. Post cd81ce15 was returned by the delegated approver,
 * resubmitted unchanged and approved on the Reviewer's older pass; the replay below is refused. PAR-18014: the delegated
 * approver and its backup can unschedule.
 */
import { describe, expect, it } from "vitest";
import { approvePostAsDelegateRecord, recordReviewVerdictRecord, retryPostRecord, returnPostAsDelegateRecord, schedulePost, transitionPost, unschedulePostRecord } from "../src/service.js";
import { approvePostByPerson } from "../src/approval-flow.js";
import { contentHashOf, contentVersionOf } from "../src/content-hash.js";
import { publishPost } from "../src/publish.js";
import { currentSignoffs, reviewGate } from "../src/review-outcomes.js";
import type { SocialConfig } from "../src/config.js";
import type { PostRow } from "../src/db.js";
import { PERSON, postRow, REVIEWER_AGENT, SOCIAL_AGENT } from "./world.js";
import { delegateWorld, OTHER, RHEA } from "./delegate-world.js";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 9, 12, minute)).toISOString();
const row = (stage: string, outcome: string, round: number, minute: number, extra: Record<string, unknown> = {}) => ({ stage, outcome, round, content_hash: "H", via: "tool", actor_agent_id: "rev-1", created_at: at(minute), ...extra }) as never;
const H = { hashes: ["H"] };

describe("reviewGate (pure): one sentence per refusal", () => {
  it("passes on the Reviewer's latest pass of this version", () => {
    expect(reviewGate([row("reviewer", "approved", 1, 1)], H)).toMatchObject({ ok: true });
  });
  it("no Reviewer verdict", () => {
    expect(reviewGate([row("owner", "approved", 1, 1)], H)).toMatchObject({ ok: false, reason: "none", message: expect.stringContaining("has not passed this post yet") });
  });
  it("the Reviewer asked for changes last", () => {
    expect(reviewGate([row("reviewer", "approved", 1, 1), row("reviewer", "changes", 2, 2)], H)).toMatchObject({ ok: false, reason: "changes" });
  });
  it("a pass of an older version", () => {
    expect(reviewGate([row("reviewer", "approved", 1, 1, { content_hash: "OLD" })], H)).toMatchObject({ ok: false, reason: "stale", message: expect.stringContaining("older version") });
  });
  it("a later return at another stage, on the same version (the cd81ce15 sequence)", () => {
    const rows = [row("reviewer", "changes", 1, 9), row("reviewer", "approved", 2, 13), row("owner", "changes", 1, 15, { via: "delegate" }), row("owner", "approved", 1, 17, { via: "delegate" })];
    expect(reviewGate(rows, H)).toMatchObject({ ok: false, reason: "superseded", message: expect.stringContaining("the delegated approver asked for changes") });
  });
  it("a later return by the client", () => {
    expect(reviewGate([row("reviewer", "approved", 1, 1), row("client", "changes", 1, 2)], H)).toMatchObject({ ok: false, reason: "superseded", message: expect.stringContaining("the client asked") });
  });
  it("a return before the pass does not count against it", () => {
    expect(reviewGate([row("owner", "changes", 1, 1), row("reviewer", "approved", 2, 2)], H)).toMatchObject({ ok: true });
  });
  it("an unscored pass, where a scored one is needed", () => {
    expect(reviewGate([row("reviewer", "approved", 1, 1, { via: "unscored" })], H, { scored: true })).toMatchObject({ ok: false, reason: "unscored" });
    expect(reviewGate([row("reviewer", "approved", 1, 1, { via: "unscored" })], H)).toMatchObject({ ok: true });
  });
  it("compares the content version when the row has one (a new time is not a new version), the hash when it has none", () => {
    expect(reviewGate([row("reviewer", "approved", 1, 1, { content_hash: "OTHER-TIME", content_version: "V" })], { hashes: ["H"], version: "V" })).toMatchObject({ ok: true });
    expect(reviewGate([row("reviewer", "approved", 1, 1, { content_version: "V-OLD" })], { hashes: ["H"], version: "V" })).toMatchObject({ ok: false, reason: "stale" });
    expect(reviewGate([row("reviewer", "approved", 1, 1, { content_hash: "NO-TIME" })], { hashes: ["H", "NO-TIME"], version: "V" })).toMatchObject({ ok: true });
  });
  it("currentSignoffs: a pass followed by another stage's return is not a sign-off", () => {
    expect(currentSignoffs([row("reviewer", "approved", 1, 1), row("owner", "changes", 1, 2)], "H")).toMatchObject({ reviewer: "changes", owner: "changes" });
  });
  it("the content version leaves out the time only", () => {
    const post = { body: "Hi", first_comment: null, overrides: {}, media: [{ url: "u", kind: "image", altText: "a" }], scheduled_at: null, reply_to_url: null, quote_url: null } as unknown as PostRow;
    const later = { ...post, scheduled_at: new Date("2099-01-01T10:00:00Z") } as PostRow;
    expect(contentVersionOf(later, ["a1"])).toBe(contentVersionOf(post, ["a1"]));
    expect(contentHashOf(later, ["a1"])).not.toBe(contentHashOf(post, ["a1"]));
    expect(contentVersionOf({ ...post, media: [{ url: "u", kind: "image", altText: "b" }] } as unknown as PostRow, ["a1"])).not.toBe(contentVersionOf(post, ["a1"]));
  });
});

describe("the cd81ce15 replay: return, unchanged resubmit, delegate approve", () => {
  async function replay() {
    const w = delegateWorld();
    w.pass({ outcome: "changes", created_at: new Date(Date.now() - 4000).toISOString() });
    w.pass({ created_at: new Date(Date.now() - 3000).toISOString() });
    await returnPostAsDelegateRecord(w.ctx, RHEA, { postId: "p1", notes: "The hook does not match the brief." });
    expect(w.post.status).toBe("draft");
    await transitionPost(w.ctx, SOCIAL_AGENT, "p1", "review");
    expect(w.post.status).toBe("review");
    return w;
  }

  it("refuses the delegate's approval on the old pass", async () => {
    const w = await replay();
    await expect(approvePostAsDelegateRecord(w.ctx, RHEA, { postId: "p1" })).rejects.toThrow("After the Reviewer's pass, the delegated approver asked for changes");
    expect(w.post.status).toBe("review");
    expect(w.ownerRows().filter((o) => o.outcome === "approved")).toEqual([]);
  });

  it("sends the resubmitted post to the Reviewer again; after its new pass the delegate can approve", async () => {
    const w = await replay();
    expect(w.updates).toContainEqual({ id: "iss-9", patch: { status: "todo", assigneeAgentId: "rev-1", assigneeUserId: null } });
    await recordReviewVerdictRecord(w.ctx, REVIEWER_AGENT, { postId: "p1", verdict: "pass" });
    await approvePostAsDelegateRecord(w.ctx, RHEA, { postId: "p1" });
    expect(w.post.status).not.toBe("review");
  });

  it("a person's approval is refused the same way", async () => {
    const w = await replay();
    await expect(approvePostByPerson(w.ctx, PERSON, postRow(w))).rejects.toThrow("The Reviewer asked for changes");
    expect(w.post.status).toBe("review");
  });
});

describe("every approval (completeApproval) fails closed", () => {
  it("an unreadable policy no longer lets a person's approval through on the default policy", async () => {
    const w = delegateWorld();
    w.pass();
    w.io.policyThrows = true;
    await expect(approvePostByPerson(w.ctx, PERSON, postRow(w))).rejects.toThrow("Not approved: The approval policy could not be read");
    expect(w.post.status).toBe("review");
  });
});

function approvedWorld(status: "approved" | "scheduled" | "failed" = "approved") {
  const w = delegateWorld();
  w.pass();
  Object.assign(w.post, { status });
  return w;
}

describe("schedule-post and bulk refusal", () => {
  const scheduledAt = new Date(Date.now() + 86_400_000).toISOString();

  it("schedules a post whose pass still stands, also at a new time", async () => {
    const w = approvedWorld();
    await schedulePost(w.ctx, PERSON, { postId: "p1", scheduledAt });
    expect(w.post.status).toBe("scheduled");
  });

  it("refuses when no Reviewer pass exists", async () => {
    const w = delegateWorld();
    Object.assign(w.post, { status: "approved" });
    await expect(schedulePost(w.ctx, PERSON, { postId: "p1", scheduledAt })).rejects.toThrow("Not scheduled: The Reviewer has not passed this post yet");
    expect(w.post.status).toBe("approved");
  });

  it("refuses when a stage asked for changes after the pass", async () => {
    const w = approvedWorld();
    w.outcomes.push({ id: "x", post_id: "p1", stage: "owner", outcome: "changes", round: 1, content_hash: w.hash(), via: "ui", created_at: new Date(Date.now() + 1000).toISOString() });
    await expect(schedulePost(w.ctx, PERSON, { postId: "p1", scheduledAt })).rejects.toThrow("Not scheduled: After the Reviewer's pass, a team member asked for changes");
    expect(w.post.status).toBe("approved");
  });

  it("refuses when the content changed after the pass", async () => {
    const w = approvedWorld();
    w.post.body = "Something else entirely.";
    await expect(schedulePost(w.ctx, PERSON, { postId: "p1", scheduledAt })).rejects.toThrow("Not scheduled: The Reviewer passed an older version");
  });

  it("refuses when the policy cannot be read", async () => {
    const w = approvedWorld();
    w.io.policyThrows = true;
    await expect(schedulePost(w.ctx, PERSON, { postId: "p1", scheduledAt })).rejects.toThrow("approval policy could not be read");
    expect(w.post.status).toBe("approved");
  });
});

describe("retry-post", () => {
  it("refuses a failed post whose pass no longer stands", async () => {
    const w = approvedWorld("failed");
    w.outcomes.push({ id: "x", post_id: "p1", stage: "client", outcome: "changes", round: 1, content_hash: w.hash(), via: "link", created_at: new Date(Date.now() + 1000).toISOString() });
    await expect(retryPostRecord(w.ctx, PERSON, "p1")).rejects.toThrow("Not retried: After the Reviewer's pass, the client asked for changes");
    expect(w.post.status).toBe("failed");
  });

  it("refuses when the sign-offs cannot be read", async () => {
    const w = approvedWorld("failed");
    w.io.policyThrows = true;
    await expect(retryPostRecord(w.ctx, PERSON, "p1")).rejects.toThrow("Not retried: The approval policy could not be read");
    expect(w.post.status).toBe("failed");
  });
});

describe("the publish step", () => {
  const config = { companyId: "co" } as SocialConfig;

  it("does not publish a scheduled post whose pass no longer stands: back to draft, with the reason", async () => {
    const w = approvedWorld("scheduled");
    w.outcomes.push({ id: "x", post_id: "p1", stage: "owner", outcome: "changes", round: 1, content_hash: w.hash(), via: "delegate", created_at: new Date(Date.now() + 1000).toISOString() });
    const calls: string[] = [];
    const execute = w.ctx.db.execute.bind(w.ctx.db);
    const ctx = { ...w.ctx, db: { ...w.ctx.db, execute: (sql: string, params: unknown[]) => { calls.push(String(params.find((p) => String(p).startsWith("Not published")) ?? "")); return execute(sql, params); } } } as typeof w.ctx;
    expect(await publishPost(ctx, config, "p1")).toEqual({ attempted: 0, published: 0 });
    expect(w.post.status).toBe("draft");
    expect(w.post.scheduled_at).toBeNull();
    expect(calls.join("")).toContain("Not published: After the Reviewer's pass, the delegated approver asked for changes");
  });

  it("leaves the post scheduled when the sign-offs cannot be read (tried again next run)", async () => {
    const w = approvedWorld("scheduled");
    w.io.policyThrows = true;
    expect(await publishPost(w.ctx, config, "p1")).toEqual({ attempted: 0, published: 0 });
    expect(w.post.status).toBe("scheduled");
  });

  it("goes on to publish when the pass stands", async () => {
    const w = approvedWorld("scheduled");
    await publishPost(w.ctx, config, "p1");
    expect(w.post.status).not.toBe("draft");
    expect(w.post.status).not.toBe("scheduled");
  });
});

describe("unschedule-post by the delegated approver (PAR-18014)", () => {
  function scheduledBy(createdBy: string, backup?: string) {
    const w = approvedWorld("scheduled");
    Object.assign(w.post, { created_by_agent_id: createdBy, scheduled_at: new Date("2099-01-01T10:00:00Z") });
    if (backup) w.store.set("delegates", { "company:0b5c3a52-9a0f-4c8e-8a1e-1d2f3a4b5c6d": { agentId: "ag-rhea", backupAgentId: backup, setBy: "owner-1", setAt: new Date(Date.now() - 3_600_000).toISOString() } });
    return w;
  }

  it("the delegate unschedules a post another agent created", async () => {
    const w = scheduledBy("ag-social");
    await unschedulePostRecord(w.ctx, RHEA, { postId: "p1", reason: "Published copy failed review" });
    expect(w.post.status).toBe("draft");
  });

  it("the backup approver unschedules too", async () => {
    const w = scheduledBy("ag-social", "ag-other");
    await unschedulePostRecord(w.ctx, OTHER, { postId: "p1", reason: "Hold" });
    expect(w.post.status).toBe("draft");
  });

  it("the delegate still cannot edit the post afterwards", async () => {
    const w = scheduledBy("ag-social");
    await unschedulePostRecord(w.ctx, RHEA, { postId: "p1", reason: "Hold" });
    const { updatePostRecord } = await import("../src/service.js");
    await expect(updatePostRecord(w.ctx, RHEA, { postId: "p1", body: "My own words" })).rejects.toThrow("delegated approver");
  });
});
