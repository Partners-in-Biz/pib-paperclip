import { describe, expect, it } from "vitest";
import { cancelUnblocksOnResolve, escalate, type EscalateOptions, type EscalateResult } from "../src/escalate.js";
import { fakeCtx, stateKeyOf } from "./helpers/fake-ctx.js";

describe("escalate", () => {
  const now = new Date("2026-10-19T12:00:00Z");
  const today = now.toISOString().split("T")[0];

  describe("(a) paused manager skipped, goes to next manager in chain", () => {
    it("skips paused manager, escalates to next", async () => {
      // Issue assigned to agent1, agent1 reports to agent2 (paused), agent2 reports to agent3 (ok)
      const fake = fakeCtx({
        companies: { "co-1": { name: "Test Co", issuePrefix: "TST" } },
        agents: [
          { id: "agent1", reportsTo: "agent2", status: "ok" },
          { id: "agent2", reportsTo: "agent3", status: "paused" }, // paused, should be skipped
          { id: "agent3", reportsTo: null, status: "ok" },
          { id: "owner-user", status: null },
        ],
      });

      // Create the stuck issue
      const stuckIssue = await fake.ctx.issues.create({
        companyId: "co-1",
        title: "Stuck",
        assigneeAgentId: "agent1",
        status: "todo",
      });

      const result = await escalate(fake.ctx, stuckIssue.id, "blocked for 24h", {
        companyId: "co-1",
        now,
      });

      expect(result).toEqual(expect.objectContaining({ created: true, level: 1 }));
      // Level 1 should be agent3 (agent2 is paused and skipped)
      const created = fake.issues.find((i) => (i as any).originId);
      expect(created).toBeDefined();
      expect((created as any).assigneeAgentId).toBe("agent3");
    });
  });

  describe("(a2) Unblock issue keeps the stuck issue's project (PAR-19747)", () => {
    it("copies projectId, and leaves it off when the stuck issue has none", async () => {
      const fake = fakeCtx({
        companies: { "co-1": { name: "Test Co", issuePrefix: "TST" } },
        agents: [
          { id: "agent1", reportsTo: "agent2", status: "ok" },
          { id: "agent2", reportsTo: null, status: "ok" },
        ],
      });
      const withProject = await fake.ctx.issues.create({
        companyId: "co-1", title: "Stuck in project", assigneeAgentId: "agent1", status: "todo", projectId: "proj-1",
      });
      const noProject = await fake.ctx.issues.create({
        companyId: "co-1", title: "Stuck, no project", assigneeAgentId: "agent1", status: "todo",
      });

      await escalate(fake.ctx, withProject.id, "blocked", { companyId: "co-1", now });
      await escalate(fake.ctx, noProject.id, "blocked", { companyId: "co-1", now });

      const unblocks = fake.issues.filter((i) => (i as any).originId);
      expect(unblocks).toHaveLength(2);
      expect((unblocks.find((i) => (i as any).originId.includes(withProject.id)) as any).projectId).toBe("proj-1");
      expect((unblocks.find((i) => (i as any).originId.includes(noProject.id)) as any).projectId ?? null).toBeNull();
    });
  });

  describe("(b) second call returns existing Unblock id, creates nothing new", () => {
    it("dedupe on second call for same level", async () => {
      const fake = fakeCtx({
        companies: { "co-1": { name: "Test Co", issuePrefix: "TST" } },
        agents: [
          { id: "agent1", reportsTo: "agent2", status: "ok" },
          { id: "agent2", reportsTo: null, status: "ok" },
        ],
      });

      const stuckIssue = await fake.ctx.issues.create({
        companyId: "co-1",
        title: "Stuck",
        assigneeAgentId: "agent1",
        status: "todo",
      });

      // First escalate
      const result1 = await escalate(fake.ctx, stuckIssue.id, "blocked", {
        companyId: "co-1",
        now,
      });

      expect(result1).toEqual(expect.objectContaining({ created: true }));
      const issueCount1 = fake.issues.length;

      // Second escalate with same issue
      const result2 = await escalate(fake.ctx, stuckIssue.id, "still blocked", {
        companyId: "co-1",
        now,
      });

      // Should return the existing issue id
      expect(result2).toEqual({ id: (result1 as any).id, level: (result1 as any).level, created: false });
      // No new issue created
      expect(fake.issues.length).toBe(issueCount1);
    });
  });

  describe("(c) escalation past the daily cap refused, the cap itself succeeds", () => {
    it("allows the 60th escalation of the day, refuses the 61st", async () => {
      const fake = fakeCtx({
        companies: { "co-1": { name: "Test Co", issuePrefix: "TST" } },
        agents: [
          { id: "agent1", reportsTo: "agent2", status: "ok" },
          { id: "agent2", reportsTo: null, status: "ok" },
        ],
      });

      // Pre-seed day counter to one below the cap (ESCALATION_DAILY_CAP = 60)
      await fake.ctx.state.set(
        {
          scopeKind: "company",
          scopeId: "co-1",
          namespace: "pib-escalations",
          stateKey: `count:${today}`,
        },
        59,
      );

      const issue1 = await fake.ctx.issues.create({
        companyId: "co-1",
        title: "Stuck 1",
        assigneeAgentId: "agent1",
        status: "todo",
      });

      // The 60th should succeed
      const result20 = await escalate(fake.ctx, issue1.id, "blocked", {
        companyId: "co-1",
        now,
      });
      expect(result20).toEqual(expect.objectContaining({ created: true }));

      // Create issue 2 for the 61st attempt
      const issue2 = await fake.ctx.issues.create({
        companyId: "co-1",
        title: "Stuck 2",
        assigneeAgentId: "agent1",
        status: "todo",
      });

      // The cap is per company per day, so the 61st escalation call is refused
      const result21 = await escalate(fake.ctx, issue2.id, "blocked", {
        companyId: "co-1",
        now,
      });
      expect(result21).toEqual(expect.objectContaining({ skipped: "cap" }));
    });
  });

  describe("(d) end of the chain goes to the COO agent, never a user", () => {
    it("assigns the last level to the COO agent with no assigneeUserId", async () => {
      const fake = fakeCtx({
        companies: { "co-1": { name: "Test Co", issuePrefix: "TST", defaultResponsibleUserId: "owner-user" } },
        agents: [
          { id: "agent1", reportsTo: null, status: "ok" },
          { id: "pib", role: "coo", reportsTo: null, status: "ok" },
        ],
      });
      const stuckIssue = await fake.ctx.issues.create({ companyId: "co-1", title: "Stuck", assigneeAgentId: "agent1", status: "todo" });

      const result = await escalate(fake.ctx, stuckIssue.id, "blocked", { companyId: "co-1", now });

      expect(result).toEqual(expect.objectContaining({ created: true, level: 1 }));
      const created = fake.issues.find((i) => i.id !== stuckIssue.id) as any;
      expect(created.assigneeAgentId).toBe("pib");
      expect(created.assigneeUserId ?? null).toBeNull();
    });

    it("no level of a reportsTo chain carries assigneeUserId", async () => {
      const fake = fakeCtx({
        companies: { "co-1": { name: "Test Co", issuePrefix: "TST", defaultResponsibleUserId: "owner-user" } },
        agents: [
          { id: "agent1", reportsTo: "agent2", status: "ok" },
          { id: "agent2", reportsTo: "agent3", status: "ok" },
          { id: "agent3", reportsTo: null, status: "ok" },
          { id: "pib", role: "coo", reportsTo: null, status: "ok" },
        ],
      });
      const stuckIssue = await fake.ctx.issues.create({ companyId: "co-1", title: "Stuck", assigneeAgentId: "agent1", status: "todo" });
      for (const startLevel of [1, 2, 3, "coo"] as const) {
        await escalate(fake.ctx, stuckIssue.id, "blocked", { companyId: "co-1", now, startLevel });
      }
      const created = fake.issues.filter((i) => i.id !== stuckIssue.id) as any[];
      expect(created.map((c) => c.assigneeAgentId)).toEqual(["agent2", "agent3", "pib"]);
      for (const c of created) expect(c.assigneeUserId ?? null).toBeNull();
    });

    it("no COO agent: no user fallback, returns no-target", async () => {
      const fake = fakeCtx({
        companies: { "co-1": { name: "Test Co", issuePrefix: "TST", defaultResponsibleUserId: "owner-user" } },
        agents: [{ id: "agent1", reportsTo: null, status: "ok" }],
      });
      const stuckIssue = await fake.ctx.issues.create({ companyId: "co-1", title: "Stuck", assigneeAgentId: "agent1", status: "todo" });
      const result = await escalate(fake.ctx, stuckIssue.id, "blocked", { companyId: "co-1", now });
      expect(result).toEqual({ skipped: "no-target" });
      expect(fake.issues.length).toBe(1);
    });

    it("no second Unblock for the same source and level inside the cooldown", async () => {
      const fake = fakeCtx({
        companies: { "co-1": { name: "Test Co", issuePrefix: "TST" } },
        agents: [{ id: "agent1", reportsTo: null, status: "ok" }, { id: "pib", role: "coo", reportsTo: null, status: "ok" }],
      });
      const stuckIssue = await fake.ctx.issues.create({ companyId: "co-1", title: "Stuck", assigneeAgentId: "agent1", status: "todo" });
      const first = (await escalate(fake.ctx, stuckIssue.id, "blocked", { companyId: "co-1", now })) as any;
      await cancelUnblocksOnResolve(fake.ctx, stuckIssue.id, "co-1");
      const later = new Date(now.getTime() + 3600_000);
      const second = await escalate(fake.ctx, stuckIssue.id, "blocked again", { companyId: "co-1", now: later });
      expect(second).toEqual({ skipped: "no-target" });
      expect(fake.issues.filter((i) => (i as any).originId).length).toBe(1);
      expect(first.created).toBe(true);
    });
  });

  describe("cancelUnblocksOnResolve", () => {
    it("cancels the open Unblock issue with a reason comment and closes its record", async () => {
      const fake = fakeCtx({
        companies: { "co-1": { name: "Test Co", issuePrefix: "TST" } },
        agents: [{ id: "agent1", reportsTo: null, status: "ok" }, { id: "pib", role: "coo", reportsTo: null, status: "ok" }],
      });
      const stuckIssue = await fake.ctx.issues.create({ companyId: "co-1", title: "Stuck", assigneeAgentId: "agent1", status: "todo" });
      const r = (await escalate(fake.ctx, stuckIssue.id, "blocked", { companyId: "co-1", now })) as any;
      const cancelled = await cancelUnblocksOnResolve(fake.ctx, stuckIssue.id, "co-1");
      expect(cancelled).toEqual([r.id]);
      expect(fake.issues.find((i) => i.id === r.id)!.status).toBe("cancelled");
      expect(JSON.stringify(fake.comments ?? fake.updates)).toMatch(/no longer blocked|cancelled/);
      // a second call finds nothing open
      expect(await cancelUnblocksOnResolve(fake.ctx, stuckIssue.id, "co-1")).toEqual([]);
    });
  });

  describe("(e) stuck issue marked blocked with old blockers kept + new one", () => {
    it("preserves existing blockers and adds new one", async () => {
      const fake = fakeCtx({
        companies: { "co-1": { name: "Test Co", issuePrefix: "TST" } },
        agents: [
          { id: "agent1", reportsTo: "agent2", status: "ok" },
          { id: "agent2", reportsTo: null, status: "ok" },
        ],
        blockers: { "issue-1": ["blocker-old-1", "blocker-old-2"] }, // existing blockers on first created issue
      });

      const stuckIssue = await fake.ctx.issues.create({
        companyId: "co-1",
        title: "Stuck",
        assigneeAgentId: "agent1",
        status: "todo",
      });

      const result = await escalate(fake.ctx, stuckIssue.id, "blocked", {
        companyId: "co-1",
        now,
      });

      expect(result).toEqual(expect.objectContaining({ created: true }));

      // Check the update to the stuck issue
      const update = fake.updates.find((u) => u.id === stuckIssue.id);
      expect(update).toBeDefined();
      expect(update!.patch.status).toBe("blocked");
      const blockedByIds = (update!.patch as any).blockedByIssueIds;
      expect(blockedByIds).toContain("blocker-old-1");
      expect(blockedByIds).toContain("blocker-old-2");
      expect(blockedByIds).toContain((result as any).id); // new unblock
    });
  });

  describe("(f) secrets in reason/comments redacted in created issue", () => {
    it("redacts credentials from description", async () => {
      const fake = fakeCtx({
        companies: { "co-1": { name: "Test Co", issuePrefix: "TST" } },
        agents: [
          { id: "agent1", reportsTo: "agent2", status: "ok" },
          { id: "agent2", reportsTo: null, status: "ok" },
        ],
      });

      const stuckIssue = await fake.ctx.issues.create({
        companyId: "co-1",
        title: "Stuck",
        assigneeAgentId: "agent1",
        status: "todo",
      });

      const result = await escalate(fake.ctx, stuckIssue.id, "blocked, secret: sk-live-abc123xyztest123", {
        companyId: "co-1",
        errorCode: "sk_test_def456uvwlong1234567890",
        now,
      });

      expect(result).toEqual(expect.objectContaining({ created: true }));
      const created = fake.issues.find((i) => i.id !== stuckIssue.id);
      const desc = (created as any).description;
      expect(desc).not.toMatch(/sk-live-abc123xyztest123/);
      expect(desc).not.toMatch(/sk_test_def456uvwlong1234567890/);
      expect(desc).toContain("[redacted]");
    });

    it("redacts secrets in comments", async () => {
      const fake = fakeCtx({
        companies: { "co-1": { name: "Test Co", issuePrefix: "TST" } },
        agents: [
          { id: "agent1", reportsTo: "agent2", status: "ok" },
          { id: "agent2", reportsTo: null, status: "ok" },
        ],
      });

      const stuckIssue = await fake.ctx.issues.create({
        companyId: "co-1",
        title: "Stuck",
        assigneeAgentId: "agent1",
        status: "todo",
      });

      // Add comments with authorAgentId for filtering
      fake.comments.push({ issueId: stuckIssue.id, body: "Issue started with token=abc123SECRETVALUE1234567890", authorAgentId: "agent1" });
      fake.comments.push({ issueId: stuckIssue.id, body: "Still blocked, using Bearer abcdefghijklmnop1234", authorAgentId: "agent1" });

      const result = await escalate(fake.ctx, stuckIssue.id, "blocked", {
        companyId: "co-1",
        now,
      });

      expect(result).toEqual(expect.objectContaining({ created: true }));
      const created = fake.issues.find((i) => i.id !== stuckIssue.id);
      const desc = (created as any).description;
      expect(desc).not.toMatch(/abc123SECRETVALUE1234567890/);
      expect(desc).not.toMatch(/abcdefghijklmnop1234/);
      expect(desc).toContain("[redacted]");
    });
  });

  describe("(g) disabled flag returns skipped:disabled, no writes", () => {
    it("returns skipped when escalation.enabled is false, no issues created or updated", async () => {
      const fake = fakeCtx({
        companies: { "co-1": { name: "Test Co", issuePrefix: "TST" } },
        agents: [
          { id: "agent1", reportsTo: "agent2", status: "ok" },
          { id: "agent2", reportsTo: null, status: "ok" },
        ],
        config: {
          "co-1": { escalation: { enabled: false } },
        },
      });

      const stuckIssue = await fake.ctx.issues.create({
        companyId: "co-1",
        title: "Stuck",
        assigneeAgentId: "agent1",
        status: "todo",
      });

      const issueCountBefore = fake.issues.length;
      const updateCountBefore = fake.updates.length;
      const stateKeysWritten = Array.from(fake.state.entries()).map(([k]) => k);

      const result = await escalate(fake.ctx, stuckIssue.id, "blocked", {
        companyId: "co-1",
        now,
      });

      expect(result).toEqual({ skipped: "disabled" });
      expect(fake.issues.length).toBe(issueCountBefore); // no new issue
      expect(fake.updates.length).toBe(updateCountBefore); // no update to stuck issue
      // No escalation state written
      const newStateKeys = Array.from(fake.state.entries()).map(([k]) => k).filter((k) => !stateKeysWritten.includes(k));
      expect(newStateKeys).toHaveLength(0);
    });

    it("fails open (escalation proceeds) when config read throws", async () => {
      const fake = fakeCtx({
        companies: { "co-1": { name: "Test Co", issuePrefix: "TST" } },
        agents: [
          { id: "agent1", reportsTo: "agent2", status: "ok" },
          { id: "agent2", reportsTo: null, status: "ok" },
        ],
      });

      const stuckIssue = await fake.ctx.issues.create({
        companyId: "co-1",
        title: "Stuck",
        assigneeAgentId: "agent1",
        status: "todo",
      });

      // Mock config.get to throw
      const originalConfigGet = fake.ctx.config.get;
      (fake.ctx.config.get as any) = async () => {
        throw new Error("Config service unavailable");
      };

      // Even though config.get throws, escalate should proceed (fail open)
      const result = await escalate(fake.ctx, stuckIssue.id, "blocked", {
        companyId: "co-1",
        now,
      });

      expect(result).toEqual(expect.objectContaining({ created: true }));
    });
  });

  describe("cycle in reportsTo does not hang", () => {
    it("cycle guard prevents infinite loop and escalates correctly", async () => {
      const fake = fakeCtx({
        companies: { "co-1": { name: "Test Co", issuePrefix: "TST" } },
        agents: [
          { id: "agent1", reportsTo: "agent2", status: "ok" },
          { id: "agent2", reportsTo: "agent3", status: "ok" },
          { id: "agent3", reportsTo: "agent1", status: "ok" }, // cycle: agent3 -> agent1 -> agent2 -> agent3
        ],
      });

      // Set owner in roles
      await fake.ctx.state.set(
        {
          scopeKind: "company" as const,
          scopeId: "co-1",
          namespace: "pib-cockpit",
          stateKey: "roles",
        },
        {
          companyId: "co-1",
          operatorAgentId: null,
          reviewerAgentId: null,
          ownerUserId: "owner-user",
          reviewOutward: false,
          updatedAt: new Date().toISOString(),
          receivedAt: new Date().toISOString(),
        },
      );

      const stuckIssue = await fake.ctx.issues.create({
        companyId: "co-1",
        title: "Stuck",
        assigneeAgentId: "agent1",
        status: "todo",
      });

      // Should not hang, should just follow the chain until cycle is detected or depth limit
      const result = await escalate(fake.ctx, stuckIssue.id, "blocked", {
        companyId: "co-1",
        now,
      });

      // Should escalate and create an issue (will be assigned to agent2 at level 1, since agent1->agent2->agent3->agent1 has cycle after depth 3)
      expect(result).toEqual(expect.objectContaining({ created: true }));
      const created = fake.issues.find((i) => i.id !== stuckIssue.id);
      expect(created).toBeDefined();
      // Should be assigned to one of the agents in the cycle (likely agent2 as level 1)
      expect((created as any).assigneeAgentId).toBe("agent2");
    });
  });

  describe("returns no-issue when issue not found", () => {
    it("returns skipped:no-issue for missing issue", async () => {
      const fake = fakeCtx({
        companies: { "co-1": { name: "Test Co", issuePrefix: "TST" } },
        agents: [{ id: "agent1", reportsTo: null, status: "ok" }],
      });

      const result = await escalate(fake.ctx, "missing-issue", "blocked", {
        companyId: "co-1",
        now,
      });

      expect(result).toEqual({ skipped: "no-issue" });
    });
  });

  describe("(h) orphan unblock: state recorded immediately, issues.update fails don't orphan", () => {
    it("records state after createWorkIssue, so retry on same issue returns same Unblock id", async () => {
      const fake = fakeCtx({
        companies: { "co-1": { name: "Test Co", issuePrefix: "TST" } },
        agents: [
          { id: "agent1", reportsTo: "agent2", status: "ok" },
          { id: "agent2", reportsTo: null, status: "ok" },
        ],
      });

      const stuckIssue = await fake.ctx.issues.create({
        companyId: "co-1",
        title: "Stuck",
        assigneeAgentId: "agent1",
        status: "todo",
      });

      // Intercept issues.update to fail on first call
      let updateCallCount = 0;
      const originalUpdate = fake.ctx.issues.update.bind(fake.ctx.issues) as (id: string, patch: Record<string, unknown>, companyId?: string) => Promise<any>;
      (fake.ctx.issues.update as any) = async (id: string, patch: Record<string, unknown>, companyId?: string) => {
        updateCallCount += 1;
        if (updateCallCount === 1 && id === stuckIssue.id) {
          throw new Error("Update failed");
        }
        return originalUpdate(id, patch, companyId);
      };

      // First escalate: should create unblock issue and record state, but fail on update
      let level1 = 0;
      try {
        await escalate(fake.ctx, stuckIssue.id, "blocked", {
          companyId: "co-1",
          now,
        });
      } catch {
        // Expected to throw on issues.update
      }

      // The unblock issue should have been created
      const expectedOriginKind = `plugin:${fake.ctx.manifest.id}`;
      const unblockIssues = fake.issues.filter((i) => i.originKind === expectedOriginKind);
      expect(unblockIssues).toHaveLength(1);
      const unblockId = unblockIssues[0].id;

      // State should have been recorded (the dedupe record)
      const escalationState = await fake.ctx.state.get({
        scopeKind: "company",
        scopeId: "co-1",
        namespace: "pib-escalations",
        stateKey: `escalations:${stuckIssue.id}`,
      });
      expect(escalationState).toBeDefined();
      expect((escalationState as any[])[0].issueId).toBe(unblockId);
      level1 = (escalationState as any[])[0].level;

      // Second escalate: should return the same Unblock id (dedupe) and not create a new one
      const result2 = await escalate(fake.ctx, stuckIssue.id, "blocked", {
        companyId: "co-1",
        now,
      });

      expect(result2).toEqual({ id: unblockId, level: level1, created: false });
      // Still only one unblock issue
      expect(fake.issues.filter((i) => i.originKind === expectedOriginKind)).toHaveLength(1);
    });
  });

  describe("(i) originKind uses plugin's manifest id, not hard-coded", () => {
    it("creates Unblock issue with originKind derived from manifest id", async () => {
      const manifestId = "partnersinbiz.cockpit";
      const fake = fakeCtx({
        manifestId,
        companies: { "co-1": { name: "Test Co", issuePrefix: "TST" } },
        agents: [
          { id: "agent1", reportsTo: "agent2", status: "ok" },
          { id: "agent2", reportsTo: null, status: "ok" },
        ],
      });

      const stuckIssue = await fake.ctx.issues.create({
        companyId: "co-1",
        title: "Stuck issue",
        assigneeAgentId: "agent1",
        status: "todo",
      });

      const result = await escalate(fake.ctx, stuckIssue.id, "blocked for 24h", {
        companyId: "co-1",
        now,
      });

      expect(result).toEqual(expect.objectContaining({ created: true }));
      const createdIssue = fake.issues.find((i) => i.id !== stuckIssue.id);
      expect(createdIssue).toBeDefined();
      // Verify originKind is derived from manifest id, not hard-coded "plugin:pib-escalation"
      expect(createdIssue!.originKind).toBe(`plugin:${manifestId}`);
      expect(createdIssue!.originKind).not.toBe("plugin:pib-escalation");
    });

    it("rejects originKind that doesn't match plugin's manifest id", async () => {
      const manifestId = "partnersinbiz.cockpit";
      const fake = fakeCtx({
        manifestId,
        companies: { "co-1": { name: "Test Co", issuePrefix: "TST" } },
        agents: [
          { id: "agent1", reportsTo: "agent2", status: "ok" },
          { id: "agent2", reportsTo: null, status: "ok" },
        ],
      });

      const stuckIssue = await fake.ctx.issues.create({
        companyId: "co-1",
        title: "Stuck issue",
        assigneeAgentId: "agent1",
        status: "todo",
      });

      // Directly try to create an issue with wrong originKind (simulating old hard-coded value)
      await expect(
        fake.ctx.issues.create({
          companyId: "co-1",
          title: "Wrong origin",
          originKind: "plugin:pib-escalation",
          originId: "test",
        }),
      ).rejects.toThrow(`Plugin may only use originKind values under plugin:${manifestId}`);
    });
  });
});

describe("escalate wake actor (PAR-17088)", () => {
  it("names the run that escalated the stuck issue on the Unblock wake", async () => {
    const now = new Date("2026-10-19T12:00:00Z");
    const fake = fakeCtx({
      companies: { "co-1": { name: "Test Co", issuePrefix: "TST" } },
      agents: [
        { id: "agent1", reportsTo: "agent3", status: "ok" },
        { id: "agent3", reportsTo: null, status: "ok" },
      ],
    });
    const stuck = await fake.ctx.issues.create({ companyId: "co-1", title: "Stuck", assigneeAgentId: "agent1", status: "todo" });
    const issues = fake.ctx.issues as unknown as { requestWakeup: (...args: unknown[]) => Promise<unknown> };
    const wakes: Array<Record<string, unknown>> = [];
    const original = issues.requestWakeup.bind(issues);
    issues.requestWakeup = async (id: unknown, companyId: unknown, options: unknown) => {
      wakes.push((options ?? {}) as Record<string, unknown>);
      return original(id, companyId, options);
    };

    const result = await escalate(fake.ctx, stuck.id, "blocked for 24h", { companyId: "co-1", now, wakeActor: { actorRunId: "run-9", actorAgentId: "agent-9" } });

    expect(result).toMatchObject({ created: true, level: 1 });
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ actorRunId: "run-9", actorAgentId: "agent-9" });
  });
});
