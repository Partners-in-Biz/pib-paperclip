/**
 * W1-07 (S6) at each call site of the fail-closed audience: the approval request and the launch on approval refuse an
 * audience whose rules could not be read, and the approval text carries the count per reason and the warn line.
 */
import { describe, expect, it } from "vitest";
// The gate is set as stored (a fixture): the owner's editor, with its pending loosenings, is outreach-editor.pg.spec.ts.
import { savePreferences } from "@partnersinbiz/pib-plugin-kit";
import { campaignsPreferences } from "../src/preferences.js";
import { boot, campaign, CO, issueUpdated, seed, setIssueStatus, step, type Harness } from "./helpers/harness.js";

type Store = ReturnType<typeof seed>;

function ownStore() {
  const store = seed();
  store.campaigns!.push(campaign("camp-1", { status: "draft", audience_tags: ["vip"], owner_user_id: "user-peet" }));
  store.campaign_steps!.push(step("camp-1", 1, "a", "Hi {{first_name|there}}", "Hello {{first_name}}. Reply STOP to stop these emails."));
  return store;
}

async function setGate(harness: Harness, value: "off" | "warn" | "enforce") {
  const saved = await savePreferences(harness.ctx, { companyId: CO, actor: { type: "user", userId: "local-board" } }, campaignsPreferences, { emailBasisGate: value, postalAddress: "1 Main Rd, Cape Town" });
  expect(saved.ok).toBe(true);
}

/** Every read of `outreach_rules` throws from now on. */
function breakRules(harness: Harness) {
  const db = harness.ctx.db as unknown as { query: (sql: string, params?: unknown[]) => Promise<unknown[]> };
  const query = db.query.bind(db);
  db.query = async (sql, params) => {
    if (sql.includes("outreach_rules")) throw new Error("outreach_rules down");
    return query(sql, params);
  };
}

function requestApproval(harness: Harness) {
  return harness.executeTool<{ data?: Record<string, unknown>; error?: string }>("request-campaign-approval", { campaignId: "camp-1" }, { companyId: CO, agentId: "agent-camp" });
}

async function track(harness: Harness, store: Store, issueId: string) {
  const issue = await harness.ctx.issues.get(issueId, CO);
  (store.issues ??= []).push({ id: issueId, status: issue!.status, assignee_agent_id: issue!.assigneeAgentId ?? null, assignee_user_id: issue!.assigneeUserId ?? null, created_at: new Date().toISOString() });
}

describe("email gate at the approval and launch call sites", () => {
  it("off (the default): the approval says who is left out by reason, and the gate reads nothing", async () => {
    const store = ownStore();
    const { harness } = await boot({ store });
    breakRules(harness);
    const result = await requestApproval(harness);
    expect(result.error).toBeUndefined();
    const issue = await harness.ctx.issues.get(String(result.data!.approvalIssueId), CO);
    expect(issue!.description).toContain("- **Left out, by reason:** nobody.");
    expect(issue!.description).not.toContain("Email gate");
  });

  it("enforce with the rules unreadable: the approval request is refused (preflight rules-unreadable)", async () => {
    const store = ownStore();
    const { harness } = await boot({ store });
    await setGate(harness, "enforce");
    breakRules(harness);
    const result = await requestApproval(harness);
    expect(result.error).toMatch(/could not be read/);
    expect(store.campaigns![0]).toMatchObject({ approval_issue_id: null });
  });

  it("warn with the rules unreadable: the approval goes ahead with the same people, and says the warn count is unknown", async () => {
    const store = ownStore();
    const { harness } = await boot({ store });
    await setGate(harness, "warn");
    breakRules(harness);
    const result = await requestApproval(harness);
    expect(result.error).toBeUndefined();
    const issue = await harness.ctx.issues.get(String(result.data!.approvalIssueId), CO);
    expect(issue!.description).toContain("- **Email gate (warn):** the rules could not be read, so who they would leave out is unknown.");
  });

  it("enforce, the rules unreadable after approval: the launch is held, nobody is enrolled", async () => {
    const store = ownStore();
    const { harness } = await boot({ store });
    const result = await requestApproval(harness);
    const issueId = String(result.data!.approvalIssueId);
    await track(harness, store, issueId);
    await setGate(harness, "enforce");
    breakRules(harness);
    await setIssueStatus(harness, store, issueId, "done");
    await issueUpdated(harness, issueId, { type: "user", id: "user-peet" });
    expect(store.campaigns![0]).toMatchObject({ status: "draft" });
    expect(String(store.campaigns![0]!.launch_error)).toMatch(/could not be read/);
    expect(store.campaign_enrollments).toHaveLength(0);
  });
});
