/**
 * Stage 5a, PR 1 (PAR-9248; plan PAR-9192 rev. 2, 5.3): pause, resume, complete, a mode change and a declared winner
 * each write one applied change row; `campaigns.changes` reads one campaign's list in this company only.
 */
import { describe, expect, it } from "vitest";
import { CAMPAIGNS_ACCESS_TABLE } from "../src/access-table.js";
import type { CampaignChange } from "../src/db.js";
import { OWN_SCOPE_RULES } from "../src/own-scope.js";
import { boot, campaign, CO } from "./helpers/harness.js";

const AGENT = { companyId: CO, agentId: "agent-camp" };
const asPerson = { companyId: CO, actor: { type: "user" as const, userId: "user-peet", companyId: CO } };

async function bootWith(extra: Record<string, unknown> = {}) {
  const booted = await boot();
  booted.store.campaigns!.push(campaign("camp-1", extra));
  return booted;
}

type Changes = { campaignId: string; changes: CampaignChange[] };
const changesOf = (harness: Awaited<ReturnType<typeof boot>>["harness"], context: Record<string, unknown> = asPerson) =>
  harness.performAction<Changes>("campaigns.changes", { campaignId: "camp-1" }, context as never);

describe("campaign_changes rows", () => {
  it("a pause through the tool, a resume and a complete on the page each write one applied row with who and why", async () => {
    const { harness, store } = await bootWith();
    await harness.executeTool("pause-campaign", { campaignId: "camp-1", reason: "Bounce rate  doubled\nthis week." }, AGENT);
    await harness.performAction("campaigns.resume", { campaignId: "camp-1" }, asPerson);
    await harness.performAction("campaigns.complete", { campaignId: "camp-1" }, asPerson);
    const rows = store.campaign_changes!;
    expect(rows.map((r) => [r.kind, r.state, r.proposed_by, r.decided_by])).toEqual([
      ["pause", "applied", "agent:agent-camp", "agent:agent-camp"],
      ["resume", "applied", "user:user-peet", "user:user-peet"],
      ["complete", "applied", "user:user-peet", "user:user-peet"],
    ]);
    expect(rows[0]).toMatchObject({ company_id: CO, campaign_id: "camp-1", reason: "Bounce rate doubled this week.", detail: { from: "active", to: "paused" } });
    expect(rows[1]!.detail).toEqual({ from: "paused", to: "active", pausedBy: "agent:agent-camp" });
    expect(rows[2]).toMatchObject({ reason: null, evidence: null });
    expect(rows.every((r) => r.decided_at)).toBe(true);
  });

  it("a mode change writes one row with from and to; the same mode again writes none", async () => {
    const { harness, store } = await bootWith();
    await harness.executeTool("set-campaign-mode", { campaignId: "camp-1", mode: "off", reason: "Client asked us to hold." }, AGENT);
    await harness.performAction("campaigns.set-mode", { campaignId: "camp-1", mode: "off" }, asPerson);
    expect(store.campaign_changes).toHaveLength(1);
    expect(store.campaign_changes![0]).toMatchObject({ kind: "mode", proposed_by: "agent:agent-camp", reason: "Client asked us to hold.", detail: { from: "safe", to: "off" } });
  });

  it("a declared winner keeps the numbers it rested on", async () => {
    const { harness, store } = await bootWith();
    await harness.performAction("campaigns.declare-winner", { campaignId: "camp-1", winner: "b" }, asPerson);
    const [row] = store.campaign_changes!;
    expect(row).toMatchObject({ kind: "winner", proposed_by: "user:user-peet", detail: { winner: "b", before: null } });
    expect(row!.evidence).toHaveProperty("suggestion");
  });

  it("a refused action writes no row", async () => {
    const { harness, store } = await bootWith({ status: "paused", paused_by: "user:user-peet" });
    const refused = await harness.executeTool<{ error?: string }>("resume-campaign", { campaignId: "camp-1" }, AGENT);
    expect(refused.error).toBeTruthy();
    expect(store.campaign_changes ?? []).toHaveLength(0);
  });

  it("a failed row write does not undo the pause", async () => {
    const { harness, store } = await bootWith();
    const execute = harness.ctx.db.execute.bind(harness.ctx.db);
    harness.ctx.db.execute = async (sql: string, params?: unknown[]) => {
      if (/campaign_changes/.test(sql)) throw new Error("db down");
      return execute(sql, params);
    };
    await harness.performAction("campaigns.pause", { campaignId: "camp-1" }, asPerson);
    expect(store.campaigns!.find((c) => c.id === "camp-1")).toMatchObject({ status: "paused" });
    expect(harness.logs.some((entry) => entry.message === "Could not write the campaign change row")).toBe(true);
  });
});

describe("campaigns.changes", () => {
  it("is a view action, scoped to a limited person's campaigns by the campaign rule", () => {
    expect(CAMPAIGNS_ACCESS_TABLE["campaigns.changes"]).toEqual({ resource: "campaigns.campaigns", action: "view", scoped: true });
    expect(OWN_SCOPE_RULES["campaigns.changes"]).toBe("campaign");
  });

  it("lists the campaign's changes newest first, mapped for the page", async () => {
    const { harness, store } = await bootWith();
    await harness.performAction("campaigns.pause", { campaignId: "camp-1" }, asPerson);
    store.campaign_changes![0]!.created_at = "2026-11-01T10:00:00.000Z";
    await harness.performAction("campaigns.resume", { campaignId: "camp-1" }, asPerson);
    const result = await changesOf(harness);
    expect(result.campaignId).toBe("camp-1");
    expect(result.changes.map((c) => c.kind)).toEqual(["resume", "pause"]);
    expect(result.changes[1]).toMatchObject({ campaignId: "camp-1", state: "applied", proposedBy: "user:user-peet", decidedBy: "user:user-peet", createdAt: "2026-11-01T10:00:00.000Z", detail: { from: "active", to: "paused" } });
  });

  it("another company's campaign reads as not found, and its rows never show", async () => {
    const { harness, store } = await bootWith();
    store.campaigns!.push(campaign("camp-x", { company_id: "co-other" }));
    store.campaign_changes = [
      { id: "chg-x", company_id: "co-other", campaign_id: "camp-x", kind: "pause", state: "applied", proposed_by: "user:u", detail: {}, created_at: "2026-11-01T10:00:00.000Z" },
      { id: "chg-leak", company_id: "co-other", campaign_id: "camp-1", kind: "pause", state: "applied", proposed_by: "user:u", detail: {}, created_at: "2026-11-01T10:00:00.000Z" },
    ];
    await expect(harness.performAction("campaigns.changes", { campaignId: "camp-x" }, asPerson)).rejects.toThrow(/not found/);
    expect((await changesOf(harness)).changes).toEqual([]);
  });
});
