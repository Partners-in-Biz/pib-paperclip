/**
 * W1-23 (S6): the current-client count is null when the CRM read fails. Every caller treats unknown like reaching
 * clients (the owner decides), never like 0: the approve and send-back buttons, the Reviewer's pass, the launch on a
 * done approval issue and the approval bar. Each test fails if its call site reads null as 0.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { boot, campaign, CO, issueUpdated, seed, setIssueStatus, setRoles, step, type Harness } from "./helpers/harness.js";

const fail = vi.hoisted(() => ({ on: false }));
vi.mock("../src/client-exclusion.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/client-exclusion.js")>();
  return {
    ...actual,
    countCurrentClients: (...args: Parameters<typeof actual.countCurrentClients>) =>
      fail.on ? Promise.reject(new Error("CRM copy unreadable")) : actual.countCurrentClients(...args),
  };
});

afterEach(() => {
  fail.on = false;
});

const OWNER = { type: "user" as const, userId: "user-owner" };
const MEMBER = { type: "user" as const, userId: "user-member" };
const REVIEWER = "agent-reviewer";
type Store = ReturnType<typeof seed>;

function ownStore() {
  const store = seed();
  store.campaigns!.push(campaign("camp-1", { status: "draft", audience_tags: ["vip"], owner_user_id: "user-peet" }));
  store.campaign_steps!.push(step("camp-1", 1, "a", "Hi {{first_name|there}}", "Hello {{first_name}}. Reply STOP to stop these emails."));
  return store;
}

async function requestApproval(harness: Harness, store: Store) {
  const result = await harness.executeTool<{ data?: Record<string, unknown>; error?: string }>("request-campaign-approval", { campaignId: "camp-1" }, { companyId: CO, agentId: "agent-camp" });
  if (!result.data) throw new Error(`request-campaign-approval failed: ${result.error}`);
  const issueId = String(result.data.approvalIssueId);
  const issue = await harness.ctx.issues.get(issueId, CO);
  (store.issues ??= []).push({ id: issueId, status: issue!.status, assignee_agent_id: issue!.assigneeAgentId ?? null, assignee_user_id: issue!.assigneeUserId ?? null, created_at: new Date().toISOString() });
  return { issueId, hash: String(store.campaigns![0]!.approval_audience_hash) };
}

const action = (harness: Harness, key: string, actor: Record<string, unknown>, params: Record<string, unknown>) =>
  harness.performAction<Record<string, any>>(key, { campaignId: "camp-1", ...params }, { companyId: CO, actor: actor as never });

describe("current clients unknown (failed CRM read): the owner decides", () => {
  it("approve and send back: a member is refused with the reason; the owner approves", async () => {
    const store = ownStore();
    const { harness } = await boot({ store });
    await setRoles(harness, { ownerUserId: "user-owner" });
    const { hash } = await requestApproval(harness, store);
    fail.on = true;
    await expect(action(harness, "campaigns.approve", MEMBER, { audienceHash: hash })).rejects.toThrow(/could not be counted \(unknown\), so only the company owner decides/);
    await expect(action(harness, "campaigns.send-back", MEMBER, { note: "No" })).rejects.toThrow(/could not be counted/);
    expect(store.campaigns![0]!.status).toBe("draft");
    await expect(action(harness, "campaigns.approve", OWNER, { audienceHash: hash })).resolves.toMatchObject({ launched: true });
  });

  it("the Reviewer's pass needs the company owner: with none known it stays with the Reviewer, not the campaign's creator", async () => {
    const store = ownStore();
    store.campaigns![0]!.owner_user_id = "user-member";
    const { harness } = await boot({ store, agents: [{ id: "agent-camp", status: "idle" }, { id: REVIEWER, status: "idle" }] });
    await setRoles(harness, { reviewerAgentId: REVIEWER, reviewerStatus: "idle", reviewOutward: true });
    const asked = await harness.executeTool<{ data?: Record<string, unknown> }>("request-campaign-approval", { campaignId: "camp-1" }, { companyId: CO, agentId: "agent-camp" });
    const issueId = String(asked.data!.approvalIssueId);
    expect((await harness.ctx.issues.get(issueId, CO))?.assigneeAgentId).toBe(REVIEWER);
    fail.on = true;
    const result = await harness.executeTool<{ error?: string }>("review-campaign-approval", { campaignId: "camp-1", verdict: "pass", note: "OK" }, { companyId: CO, agentId: REVIEWER });
    expect(result.error).toMatch(/No approver is known/);
    expect(await harness.ctx.issues.get(issueId, CO)).toMatchObject({ assigneeAgentId: REVIEWER });
    // Counted (0 clients): the campaign's creator approves.
    fail.on = false;
    await harness.executeTool("review-campaign-approval", { campaignId: "camp-1", verdict: "pass", note: "OK" }, { companyId: CO, agentId: REVIEWER });
    expect(await harness.ctx.issues.get(issueId, CO)).toMatchObject({ assigneeAgentId: null, assigneeUserId: "user-member" });
  });

  it("the approval issue marked done by a member does not launch; the owner's does", async () => {
    const store = ownStore();
    const { harness } = await boot({ store });
    await setRoles(harness, { ownerUserId: "user-owner" });
    const { issueId } = await requestApproval(harness, store);
    const markDone = async (userId: string) => {
      await setIssueStatus(harness, store, issueId, "done");
      await harness.ctx.issues.update(issueId, { assigneeAgentId: null, assigneeUserId: userId }, CO);
      const row = store.issues!.find((issue) => issue.id === issueId)!;
      row.assignee_agent_id = null;
      row.assignee_user_id = userId;
      await issueUpdated(harness, issueId, { type: "user", id: userId });
    };
    fail.on = true;
    await markDone("user-member");
    expect(store.campaigns![0]).toMatchObject({ status: "draft" });
    expect(String(store.campaigns![0]!.launch_error)).toMatch(/could not be counted \(unknown\), so only the company owner approves it/);
    await markDone("user-owner");
    expect(store.campaigns![0]).toMatchObject({ status: "active", approved_by_user_id: "user-owner" });
  });

  it("the approval bar shows unknown, not 0", async () => {
    const store = ownStore();
    const { harness } = await boot({ store });
    await requestApproval(harness, store);
    fail.on = true;
    const data = await action(harness, "campaigns.detail", OWNER, {});
    expect(data.audience).toMatchObject({ customers: null, customersUnknown: true });
    fail.on = false;
    expect((await action(harness, "campaigns.detail", OWNER, {})).audience).toMatchObject({ customers: 0, customersUnknown: false });
  });
});
