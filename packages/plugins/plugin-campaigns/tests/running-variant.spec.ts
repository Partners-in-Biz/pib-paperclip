/**
 * Stage 5b, PR 2 (PAR-9253; plan PAR-9192 rev. 2, 4 C2, 5.3 and 7): a B version on a running campaign reaches only
 * people enrolled from then on; the undo returns new people to A while people on B finish on B; a winner can be
 * cleared. Each writes a change row. Q2's limits for an agent arrive in PR 3, so an agent's live B version is refused.
 */
import { describe, expect, it } from "vitest";
import { listSteps } from "../src/db.js";
import { bVersionReaches, pickVariant, stepFor, type CampaignStepDraft } from "../src/domain.js";
import { addRunningVariant } from "../src/running-variant.js";
import { boot, campaign, CO, enrollment, PAST, seed, setRoles, step } from "./helpers/harness.js";

const PERSON = { kind: "user" as const, id: "user-peet" };
const AGENT = { companyId: CO, agentId: "agent-camp" };
const asPerson = { companyId: CO, actor: { type: "user" as const, userId: "user-peet", companyId: CO } };
const asAgentOnPage = { companyId: CO, actor: { type: "agent" as const, agentId: "agent-camp", companyId: CO } };

const at = (iso: string) => iso;
const T = { before: at("2026-09-01T00:00:00.000Z"), live: at("2026-10-01T00:00:00.000Z"), mid: at("2026-10-05T00:00:00.000Z"), undo: at("2026-10-10T00:00:00.000Z"), after: at("2026-10-12T00:00:00.000Z") };

describe("bVersionReaches and stepFor", () => {
  const a = { position: 2, delayDays: 0, subject: "Two A", body: "", htmlBody: null, variant: "a" } as CampaignStepDraft;
  const draftB = { ...a, subject: "Two B", variant: "b" } as CampaignStepDraft;
  const liveB = { ...draftB, liveFrom: T.live } as CampaignStepDraft;
  const undoneB = { ...liveB, retiredAt: T.undo } as CampaignStepDraft;

  it.each([
    ["a draft B reaches everyone on B", draftB, T.before, true],
    ["a draft B reaches an unknown start too", draftB, null, true],
    ["a live B misses people enrolled before it", liveB, T.before, false],
    ["a live B reaches people enrolled from then", liveB, T.live, true],
    ["a live B misses an unknown start", liveB, null, false],
    ["an undone B still reaches people enrolled while it was live", undoneB, T.mid, true],
    ["an undone B misses people enrolled after the undo", undoneB, T.after, false],
  ] as const)("%s", (_name, b, enrolledAt, reaches) => {
    expect(bVersionReaches(b, enrolledAt)).toBe(reaches);
    expect(stepFor([a, b], 2, "b", enrolledAt)?.subject).toBe(reaches ? "Two B" : "Two A");
    expect(stepFor([a, b], 2, "a", enrolledAt)?.subject).toBe("Two A");
  });

  it("pickVariant splits only while a B version is live, and the winner still wins", () => {
    const ids = Array.from({ length: 20 }, (_, i) => `p${i}`);
    const arms = (steps: CampaignStepDraft[], winner: "a" | "b" | null = null) => new Set(ids.map((id) => pickVariant({ id: "camp-1", winnerVariant: winner }, steps, id)));
    expect(arms([a, liveB])).toEqual(new Set(["a", "b"]));
    expect(arms([a, undoneB])).toEqual(new Set(["a"]));
    expect(arms([a, undoneB], "b")).toEqual(new Set(["b"]));
  });
});

/** camp-i: active, delivery by task, steps 1 and 2 (A only), Ada enrolled before any B version, on arm B. */
function store(extra: Record<string, unknown> = {}) {
  const s = seed();
  s.campaigns!.push(campaign("camp-i", { delivery: "issue", audience_tags: ["vip"], owner_user_id: "user-peet", autopilot_mode: "full", ...extra }));
  s.campaign_steps!.push(step("camp-i", 1, "a", "One A", "Hello. Reply STOP to stop these emails."), step("camp-i", 2, "a", "Two A", "Again. Reply STOP to stop these emails."));
  s.campaign_enrollments!.push(enrollment("e-ada", "camp-i", "ada", { variant: "b", step_position: 2, next_due_at: PAST, created_at: T.before }));
  return s;
}

const B_PARAMS = { campaignId: "camp-i", position: 2, subject: "Two B", body: "Shorter. Reply STOP to stop these emails.", reason: "A shorter second email." };

describe("a B version on a running campaign", () => {
  it("reaches only later enrollments; the undo returns new people to A and people on B finish on B", async () => {
    const { harness, store: s } = await boot({ store: store() });
    await setRoles(harness, { ownerUserId: "user-peet" });
    const campaignRow = (await import("../src/db.js")).getCampaign;
    const added = await addRunningVariant(harness.ctx, CO, (await campaignRow(harness.ctx, "camp-i"))!, B_PARAMS, PERSON);
    expect(added).toMatchObject({ live: true, step: { position: 2, variant: "b", subject: "Two B" } });
    const bRow = s.campaign_steps!.find((r) => r.variant === "b")!;
    expect(bRow.live_from).toBeTruthy();
    // The approval and the draft state are untouched: the campaign keeps running.
    expect(s.campaigns![0]).toMatchObject({ status: "active" });

    // Fixed times, so the order is clear: Ada before the B version, Bob after it.
    bRow.live_from = T.live;
    s.campaign_enrollments!.push(enrollment("e-bob", "camp-i", "bob", { variant: "b", step_position: 2, next_due_at: PAST, created_at: T.mid }));
    await harness.runJob("open-due-steps");
    const titles = async () => (await harness.ctx.issues.list({ companyId: CO })).map((i) => `${i.title}`);
    const first = await titles();
    expect(first.find((t) => t.includes("Ada"))).toMatch(/Two A/);
    expect(first.find((t) => t.includes("Bob"))).toMatch(/Two B/);

    // A new person after the B version is split; the B version counts in pickVariant.
    const live = await listSteps(harness.ctx, "camp-i");
    expect(new Set(Array.from({ length: 20 }, (_, i) => pickVariant({ id: "camp-i", winnerVariant: null }, live, `p${i}`)))).toEqual(new Set(["a", "b"]));

    // Undo, by the agent through the tool (allowed in every mode: it only narrows what is sent).
    const undo = await harness.executeTool<{ data?: { undone: boolean }; error?: string }>("undo-ab-variant", { campaignId: "camp-i", position: 2, reason: "Replies fell." }, AGENT);
    expect(undo.error).toBeUndefined();
    expect(undo.data?.undone).toBe(true);
    expect(bRow.retired_at).toBeTruthy();
    bRow.retired_at = T.undo;
    const after = await listSteps(harness.ctx, "camp-i");
    // New people get A again.
    expect(new Set(Array.from({ length: 20 }, (_, i) => pickVariant({ id: "camp-i", winnerVariant: null }, after, `p${i}`)))).toEqual(new Set(["a"]));
    // Bob, on B before the undo, finishes on B; Uma, enrolled on arm B after it, gets A; Ada keeps A.
    expect(stepFor(after, 2, "b", T.mid)?.subject).toBe("Two B");
    s.campaign_enrollments!.push(enrollment("e-uma", "camp-i", "uma", { variant: "b", step_position: 2, next_due_at: PAST, created_at: T.after }));
    await harness.runJob("open-due-steps");
    expect((await titles()).find((t) => t.includes("Uma"))).toMatch(/Two A/);

    // One change row for the B version (now undone) and one for the undo.
    const changes = (s.campaign_changes ?? []).map((c) => ({ kind: c.kind, state: c.state, by: c.proposed_by, position: c.detail.step }));
    expect(changes).toEqual([
      { kind: "b_version", state: "undone", by: "user:user-peet", position: 2 },
      { kind: "b_version", state: "undone", by: "agent:agent-camp", position: 2 },
    ]);
    expect(s.campaign_changes![1]!.detail.undoes).toBe(s.campaign_changes![0]!.id);
    expect(harness.activity.map((a) => a.metadata?.action)).toEqual(expect.arrayContaining(["add-variant", "undo-variant"]));

    // One B version per step, also after an undo; and nothing left to undo.
    await expect(addRunningVariant(harness.ctx, CO, (await campaignRow(harness.ctx, "camp-i"))!, B_PARAMS, PERSON)).rejects.toThrow(/had a B version that was undone/);
    const again = await harness.executeTool<{ error?: string }>("undo-ab-variant", { campaignId: "camp-i", position: 2 }, AGENT);
    expect(again.error).toMatch(/no live B version added while the campaign ran/);
  });

  it.each([
    ["off", /may not add a new version to a running campaign in Off mode/i],
    ["safe", /Safe/],
    ["full", /needs the Reviewer's pass and the mechanical check/],
  ] as const)("an agent's B version in %s is refused and changes nothing (Q2's limits come in PR 3)", async (mode, refusal) => {
    const { harness, store: s } = await boot({ store: store({ autopilot_mode: mode }) });
    const before = JSON.stringify(s.campaign_steps);
    const result = await harness.executeTool<{ error?: string }>("create-ab-variant", B_PARAMS, AGENT);
    expect(result.error).toMatch(refusal);
    expect(JSON.stringify(s.campaign_steps)).toBe(before);
    expect(s.campaign_changes ?? []).toEqual([]);
  });

  it("refuses while a winner is declared, on a completed campaign, and the undo of a draft B version", async () => {
    const s = store({ winner_variant: "a" });
    s.campaign_steps!.push(step("camp-i", 1, "b", "One B", "Hi. Reply STOP to stop these emails."));
    const { harness } = await boot({ store: s });
    const { getCampaign } = await import("../src/db.js");
    await expect(addRunningVariant(harness.ctx, CO, (await getCampaign(harness.ctx, "camp-i"))!, B_PARAMS, PERSON)).rejects.toThrow(/clears the winner first/);
    const draftUndo = await harness.executeTool<{ error?: string }>("undo-ab-variant", { campaignId: "camp-i", position: 1 }, AGENT);
    expect(draftUndo.error).toMatch(/A B version from the approved draft stays/);
    s.campaigns![0]!.status = "completed";
    const done = await harness.executeTool<{ error?: string }>("create-ab-variant", B_PARAMS, AGENT);
    expect(done.error).toMatch(/draft, active or paused campaign/);
  });
});

describe("clearing a winner", () => {
  it("a person clears it and new people are split again; an agent is refused in every mode", async () => {
    const s = store({ winner_variant: "b" });
    s.campaign_steps!.push(step("camp-i", 1, "b", "One B", "Hi. Reply STOP to stop these emails."));
    const { harness } = await boot({ store: s });
    const tool = await harness.executeTool<{ error?: string }>("clear-ab-winner", { campaignId: "camp-i" }, AGENT);
    expect(tool.error).toMatch(/A person clears the A\/B winner/);
    await expect(harness.performAction("campaigns.clear-winner", { campaignId: "camp-i" }, asAgentOnPage)).rejects.toThrow(/A person clears/);
    expect(s.campaigns![0]!.winner_variant).toBe("b");

    const cleared = await harness.performAction<{ winner: null; before: string }>("campaigns.clear-winner", { campaignId: "camp-i", reason: "Too early." }, asPerson);
    expect(cleared).toMatchObject({ winner: null, before: "b" });
    expect(s.campaigns![0]!.winner_variant).toBeNull();
    expect((s.campaign_changes ?? []).map((c) => [c.kind, c.state, c.proposed_by, c.detail])).toEqual([["winner", "applied", "user:user-peet", { winner: null, before: "b" }]]);
    await expect(harness.performAction("campaigns.clear-winner", { campaignId: "camp-i" }, asPerson)).rejects.toThrow(/no declared winner/);
  });
});

/**
 * Each `stepFor` call site passes the enrollment's start (Vera, PAR-9253 review): a person enrolled after a live B
 * version gets B on every path, so dropping `enrollment.enrolledAt` at any call site fails one of these. The SQL that
 * feeds `enrolledAt` on the joined reads is checked on real Postgres in running-variant.pg.spec.ts.
 */
describe("every send path honours a live B version", () => {
  /** camp-x in `delivery`, step 2 has a live B version from T.live; e-new (Bob) enrolled after it on arm B, at step 2. */
  function liveStore(delivery: string, extra: Record<string, unknown> = {}) {
    const s = seed();
    s.campaigns!.push(campaign("camp-x", { delivery, audience_tags: ["vip"], owner_user_id: "user-peet" }));
    s.campaign_steps!.push(
      step("camp-x", 1, "a", "One A", "Hello. Reply STOP to stop these emails."),
      step("camp-x", 2, "a", "Two A", "Again. Reply STOP to stop these emails."),
      { ...step("camp-x", 2, "b", "Two B", "Shorter. Reply STOP to stop these emails."), live_from: T.live },
    );
    s.campaign_enrollments!.push(enrollment("e-new", "camp-x", "bob", { variant: "b", step_position: 2, created_at: T.mid, ...extra }));
    return s;
  }
  const sentVariant = (s: ReturnType<typeof seed>) => s.campaign_step_events!.find((e) => e.event_type === "sent" && e.enrollment_id === "e-new")?.variant;

  it("a hand-sent step closed through the catch-up counts as B (closeStep)", async () => {
    const s = liveStore("issue", { open_issue_id: "iss-1", next_due_at: null });
    s.issues!.push({ id: "iss-1", status: "done", assignee_agent_id: null, assignee_user_id: null, created_at: T.mid });
    const { harness } = await boot({ store: s });
    await harness.runJob("open-due-steps");
    expect(sentVariant(s)).toBe("b");
  });

  it("a Mailbox send result counts as B (applySendResult)", async () => {
    const key = "campaigns:step:e-new:2";
    const s = liveStore("email", { sending_key: key, next_due_at: null });
    s.outbox!.push({ key, company_id: CO, event: "mail.send.requested", payload: { to: [{ email: "bob@beta.test" }], subject: "Two B" }, status: "pending", attempts: 1, last_error: null, result: null });
    const { harness } = await boot({ store: s });
    await harness.emit("plugin.partnersinbiz.mailbox.mail.send.result" as `plugin.${string}`, { key, status: "sent", messageId: "gm-1", threadId: "th-1", context: { plugin: "partnersinbiz.campaigns", kind: "campaign_step", id: "e-new" } }, { companyId: CO });
    expect(sentVariant(s)).toBe("b");
  });

  it("the task for a failed send carries the B copy (failStep)", async () => {
    const key = "campaigns:step:e-new:2";
    const s = liveStore("email", { sending_key: key, next_due_at: PAST });
    s.outbox!.push({ key, company_id: CO, event: "mail.send.requested", payload: {}, status: "failed", attempts: 20, last_error: "Gmail not connected", result: null });
    const { harness } = await boot({ store: s });
    await harness.runJob("redeliver-mail");
    const issue = (await harness.ctx.issues.list({ companyId: CO })).find((i) => i.originId === "campaigns:send-failed:e-new:2");
    expect(issue?.description).toContain("**Subject:** Two B");
  });
});
