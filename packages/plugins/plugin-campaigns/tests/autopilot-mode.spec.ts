/**
 * Stage 3b, PR 2 (PAR-9234; plan PAR-9192 rev. 2, 5.2): the campaign mode, who paused it, and one activity entry per
 * mutation. Every path runs as an agent through the tool and through the page action, and as a person.
 */
import { describe, expect, it } from "vitest";
import { CAMPAIGNS_ACCESS_TABLE } from "../src/access-table.js";
import { boot, campaign, CO } from "./helpers/harness.js";

const AGENT = { companyId: CO, agentId: "agent-camp" };
const asPerson = { companyId: CO, actor: { type: "user" as const, userId: "user-peet", companyId: CO } };
const asAgentOnPage = { companyId: CO, actor: { type: "agent" as const, agentId: "agent-camp", companyId: CO } };

async function bootWith(extra: Record<string, unknown> = {}) {
  const booted = await boot();
  // A row as the previous version left it: no autopilot_mode, no paused_by.
  booted.store.campaigns!.push(campaign("camp-1", extra));
  return booted;
}

const row = (store: Awaited<ReturnType<typeof boot>>["store"], id = "camp-1") => store.campaigns!.find((c) => c.id === id)!;

describe("campaign mode (autopilot_mode)", () => {
  it("changing the mode is a decision: the tool and the page action need approve", () => {
    for (const key of ["tool:set-campaign-mode", "campaigns.set-mode"]) expect(CAMPAIGNS_ACCESS_TABLE[key], key).toEqual({ resource: "campaigns.campaigns", action: "approve", scoped: true });
  });

  it("an existing campaign reads Safe", async () => {
    const { harness } = await bootWith();
    const listed = await harness.executeTool<{ data: { campaigns: Array<Record<string, unknown>> } }>("list-campaigns", {}, AGENT);
    expect(listed.data.campaigns.find((c) => c.id === "camp-1")).toMatchObject({ autopilotMode: "safe", pausedBy: null });
  });

  it("a new campaign starts in Safe; in Off a person creates it, an agent never (0.22.0); nobody creates in Auto", async () => {
    const { harness, store } = await boot();
    const made = await harness.executeTool<{ data: { id: string; autopilotMode: string } }>("create-campaign", { name: "Spring" }, AGENT);
    expect(made.data.autopilotMode).toBe("safe");
    expect(row(store, made.data.id).autopilot_mode).toBe("safe");
    const agentOff = await harness.executeTool<{ error?: string }>("create-campaign", { name: "Hush", autopilotMode: "off" }, AGENT);
    expect(agentOff.error).toMatch(/An agent may not edit this draft in Off mode/);
    const off = await harness.performAction<{ id: string }>("campaigns.create-campaign", { name: "Quiet", autopilotMode: "off" }, asPerson);
    expect(row(store, off.id).autopilot_mode).toBe("off");
    const auto = await harness.executeTool<{ error?: string }>("create-campaign", { name: "Loud", autopilotMode: "full" }, AGENT);
    expect(auto.error).toMatch(/agent cannot create a campaign in Auto/);
    await expect(harness.performAction("campaigns.create-campaign", { name: "Loud", autopilotMode: "full" }, asAgentOnPage)).rejects.toThrow(/agent cannot create a campaign in Auto/);
    await expect(harness.performAction("campaigns.create-campaign", { name: "Loud", autopilotMode: "full" }, asPerson)).rejects.toThrow(/a person raises it to Auto on the campaign screen/);
    expect(store.campaigns!.map((c) => c.name)).toEqual(["Spring", "Quiet"]);
    // One entry per campaign made, none for a refusal.
    expect(harness.activity.map((a) => [a.metadata?.actor, a.metadata?.action, a.metadata?.mode])).toEqual([["agent:agent-camp", "create", "safe"], ["user:user-peet", "create", "off"]]);
  });

  it("an agent lowers Safe to Off through the tool, with one activity entry, and cannot raise it again", async () => {
    const { harness, store } = await bootWith();
    const lowered = await harness.executeTool<{ data: Record<string, unknown> }>("set-campaign-mode", { campaignId: "camp-1", mode: "off" }, AGENT);
    expect(lowered.data).toEqual({ campaignId: "camp-1", mode: "off", previousMode: "safe", changed: true });
    expect(row(store).autopilot_mode).toBe("off");
    expect(harness.activity).toHaveLength(1);
    expect(harness.activity[0]).toMatchObject({
      entityType: "plugin_campaigns_campaign",
      entityId: "camp-1",
      metadata: { actor: "agent:agent-camp", action: "set-mode", campaignId: "camp-1", mode: "off", from: "safe" },
    });
    expect(harness.activity[0]!.message).toBe('agent:agent-camp set the mode to Off (was Safe) on campaign "camp-1" (mode Off)');

    const raised = await harness.executeTool<{ error?: string }>("set-campaign-mode", { campaignId: "camp-1", mode: "safe" }, AGENT);
    expect(raised.error).toMatch(/can lower a campaign's mode but not raise it \(Off to Safe\)/);
    await expect(harness.performAction("campaigns.set-mode", { campaignId: "camp-1", mode: "safe" }, asAgentOnPage)).rejects.toThrow(/not raise it/);
    expect(row(store).autopilot_mode).toBe("off");
    expect(harness.activity).toHaveLength(1);
  });

  it("an agent cannot choose Auto, through the tool or the page", async () => {
    const { harness, store } = await bootWith();
    expect((await harness.executeTool<{ error?: string }>("set-campaign-mode", { campaignId: "camp-1", mode: "full" }, AGENT)).error).toMatch(/not raise it \(Safe to Auto\)/);
    await expect(harness.performAction("campaigns.set-mode", { campaignId: "camp-1", mode: "full" }, asAgentOnPage)).rejects.toThrow(/not raise it/);
    expect(row(store).autopilot_mode).toBeUndefined();
    expect(harness.activity).toHaveLength(0);
  });

  it("a person sets Off, Safe and Auto on the page (0.32.0, Stage 5a); each change writes one entry and one change row", async () => {
    const { harness, store } = await bootWith({ autopilot_mode: "off" });
    expect(await harness.performAction("campaigns.set-mode", { campaignId: "camp-1", mode: "safe" }, asPerson)).toMatchObject({ mode: "safe", previousMode: "off", changed: true });
    expect(row(store).autopilot_mode).toBe("safe");
    expect(await harness.performAction("campaigns.set-mode", { campaignId: "camp-1", mode: "full" }, asPerson)).toMatchObject({ mode: "full", previousMode: "safe", changed: true });
    expect(row(store).autopilot_mode).toBe("full");
    expect(await harness.performAction("campaigns.set-mode", { campaignId: "camp-1", mode: "off" }, asPerson)).toMatchObject({ mode: "off", previousMode: "full", changed: true });
    expect(row(store).autopilot_mode).toBe("off");
    expect(harness.activity.map((a) => [a.metadata?.actor, a.metadata?.mode])).toEqual([["user:user-peet", "safe"], ["user:user-peet", "full"], ["user:user-peet", "off"]]);
    expect(store.campaign_changes!.map((r) => [r.kind, r.detail])).toEqual([["mode", { from: "off", to: "safe" }], ["mode", { from: "safe", to: "full" }], ["mode", { from: "full", to: "off" }]]);
  });

  it("a cold campaign (icp_id) cannot be set to Auto, not even by a person; Off and Safe still work (W1-23, B5)", async () => {
    const { harness, store } = await bootWith({ autopilot_mode: "off", icp_id: "icp-1" });
    await expect(harness.performAction("campaigns.set-mode", { campaignId: "camp-1", mode: "full" }, asPerson)).rejects.toThrow(/cannot run in Auto mode yet/);
    expect((await harness.executeTool<{ error?: string }>("set-campaign-mode", { campaignId: "camp-1", mode: "full" }, AGENT)).error).toMatch(/cannot run in Auto mode yet/);
    expect(row(store).autopilot_mode).toBe("off");
    expect(await harness.performAction("campaigns.set-mode", { campaignId: "camp-1", mode: "safe" }, asPerson)).toMatchObject({ mode: "safe", changed: true });
    expect(store.campaign_changes!.map((r) => r.detail)).toEqual([{ from: "off", to: "safe" }]);
  });

  it("an agent lowers Auto to Safe through the tool, then cannot raise it back", async () => {
    const { harness, store } = await bootWith({ autopilot_mode: "full" });
    expect((await harness.executeTool<{ data: { mode: string } }>("set-campaign-mode", { campaignId: "camp-1", mode: "safe", reason: "Complaints rose." }, AGENT)).data).toMatchObject({ mode: "safe", previousMode: "full" });
    expect((await harness.executeTool<{ error?: string }>("set-campaign-mode", { campaignId: "camp-1", mode: "full" }, AGENT)).error).toMatch(/not raise it \(Safe to Auto\)/);
    expect(row(store).autopilot_mode).toBe("safe");
  });

  it("the same mode again changes nothing and writes no entry; an unknown mode or caller is refused", async () => {
    const { harness } = await bootWith();
    expect(await harness.performAction("campaigns.set-mode", { campaignId: "camp-1", mode: "safe" }, asPerson)).toMatchObject({ changed: false });
    await expect(harness.performAction("campaigns.set-mode", { campaignId: "camp-1", mode: "turbo" }, asPerson)).rejects.toThrow(/mode must be off, safe or full/);
    await expect(harness.performAction("campaigns.set-mode", { campaignId: "camp-1", mode: "off" }, { companyId: CO })).rejects.toThrow(/signed-in person or an agent/);
    expect(harness.activity).toHaveLength(0);
  });
});

describe("paused_by", () => {
  it("a pause by an agent through the tool records the agent and writes one entry; a resume clears it", async () => {
    const { harness, store } = await bootWith();
    const paused = await harness.executeTool<{ data: Record<string, unknown> }>("pause-campaign", { campaignId: "camp-1" }, AGENT);
    expect(paused.data).toEqual({ campaignId: "camp-1", status: "paused", pausedBy: "agent:agent-camp" });
    expect(row(store)).toMatchObject({ status: "paused", paused_by: "agent:agent-camp" });
    expect(harness.activity).toHaveLength(1);
    expect(harness.activity[0]).toMatchObject({ entityId: "camp-1", metadata: { actor: "agent:agent-camp", action: "pause", mode: "safe", from: "active" } });

    await harness.performAction("campaigns.resume", { campaignId: "camp-1" }, asPerson);
    expect(row(store)).toMatchObject({ status: "active", paused_by: null });
  });

  it("a pause by a person on the page records the person; an agent on the page is recorded as the agent", async () => {
    const { harness, store } = await bootWith();
    await harness.performAction("campaigns.pause", { campaignId: "camp-1" }, asPerson);
    expect(row(store)).toMatchObject({ status: "paused", paused_by: "user:user-peet" });
    expect(harness.activity.map((a) => a.metadata?.actor)).toEqual(["user:user-peet"]);

    row(store).status = "active";
    await harness.performAction("campaigns.pause", { campaignId: "camp-1" }, asAgentOnPage);
    expect(row(store).paused_by).toBe("agent:agent-camp");
    expect(harness.activity).toHaveLength(2);
  });

  it("completing a paused campaign keeps who paused it", async () => {
    const { harness, store } = await bootWith({ status: "paused", paused_by: "user:user-peet" });
    await harness.performAction("campaigns.complete", { campaignId: "camp-1" }, asPerson);
    expect(row(store)).toMatchObject({ status: "completed", paused_by: "user:user-peet" });
  });

  it("a failed activity write does not undo the pause", async () => {
    const { harness, store } = await bootWith();
    harness.ctx.activity.log = async () => {
      throw new Error("activity down");
    };
    await harness.performAction("campaigns.pause", { campaignId: "camp-1" }, asPerson);
    expect(row(store)).toMatchObject({ status: "paused", paused_by: "user:user-peet" });
    expect(harness.logs.some((entry) => entry.message === "Could not write the campaign activity entry")).toBe(true);
  });
});
