/**
 * Stage 5a, PR 4 (PAR-9251; plan PAR-9192 rev. 2, 5.2, Q1, Q3, Q6): Auto is selectable. A person sets it; then an
 * agent may resume its own pause and complete a finished campaign, each with one change row. A launch, a resume after
 * the automatic pause and an unsignificant winner stay a person's.
 */
import { describe, expect, it } from "vitest";
import { boot, campaign, CO } from "./helpers/harness.js";

const AGENT = { companyId: CO, agentId: "agent-camp" };
const asPerson = { companyId: CO, actor: { type: "user" as const, userId: "user-peet", companyId: CO } };

async function bootWith(extra: Record<string, unknown> = {}) {
  const booted = await boot();
  booted.store.campaigns!.push(campaign("camp-1", extra));
  return booted;
}

describe("Auto selectable (Stage 5a)", () => {
  it("a person sets Auto; the agent pauses, resumes its own pause and completes (no enrollment running), one change row each", async () => {
    const { harness, store } = await bootWith();
    await harness.performAction("campaigns.set-mode", { campaignId: "camp-1", mode: "full" }, asPerson);
    expect((await harness.executeTool<{ error?: string }>("pause-campaign", { campaignId: "camp-1", reason: "Opt-outs up." }, AGENT)).error).toBeUndefined();
    expect((await harness.executeTool<{ error?: string }>("resume-campaign", { campaignId: "camp-1", reason: "Fixed the list." }, AGENT)).error).toBeUndefined();
    expect((await harness.executeTool<{ error?: string }>("complete-campaign", { campaignId: "camp-1", reason: "Everyone finished." }, AGENT)).error).toBeUndefined();
    expect(store.campaigns!.find((c) => c.id === "camp-1")!.status).toBe("completed");
    expect(store.campaign_changes!.map((r) => [r.kind, r.proposed_by])).toEqual([
      ["mode", "user:user-peet"],
      ["pause", "agent:agent-camp"],
      ["resume", "agent:agent-camp"],
      ["complete", "agent:agent-camp"],
    ]);
  });

  it("in Auto the agent does not resume the automatic pause or a person's pause", async () => {
    for (const pausedBy of ["auto", "user:user-peet"]) {
      const { harness, store } = await bootWith({ autopilot_mode: "full", status: "paused", paused_by: pausedBy });
      expect((await harness.executeTool<{ error?: string }>("resume-campaign", { campaignId: "camp-1" }, AGENT)).error, pausedBy).toMatch(/person/i);
      expect(store.campaigns!.find((c) => c.id === "camp-1")!.status).toBe("paused");
      expect(store.campaign_changes ?? []).toHaveLength(0);
    }
  });

  it("in Auto the agent picks no winner the significance rule does not name", async () => {
    const { harness, store } = await bootWith({ autopilot_mode: "full" });
    const out = await harness.executeTool<{ error?: string }>("declare-ab-winner", { campaignId: "camp-1", winner: "b" }, AGENT);
    expect(out.error).toMatch(/only when suggest-ab-winner names that version/);
    expect(store.campaigns!.find((c) => c.id === "camp-1")!.winner_variant ?? null).toBeNull();
    expect(store.campaign_changes ?? []).toHaveLength(0);
  });

  it("in Auto a first launch is still a person's click (Q1)", async () => {
    const { harness } = await bootWith({ autopilot_mode: "full", status: "draft" });
    const out = await harness.executeTool<{ error?: string }>("launch-campaign", { campaignId: "camp-1" }, AGENT);
    expect(out.error).toMatch(/person/i);
  });
});
