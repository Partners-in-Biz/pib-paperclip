/**
 * W1-27 (PAR-20833, plan PAR-20807 rev 3, 5.2 and section 7; proof B1, S6): no cold enrolment before a cold lane.
 * - `enroll-contact` (tool) and the page's enroll refuse a contact tagged `outbound:*`, and any contact into an icp
 *   campaign, with `no_cold_lane`; nothing is written. An untagged contact into a manual campaign still enrolls.
 * - A launch of an icp campaign is refused whole; a manual launch leaves an `outbound:*` contact out (`no_cold_lane`).
 * - A running icp enrollment whose gate read throws: the step is not sent and the enrollment is held as it was (S6).
 */
import { COLD_LANE_STATE_MAX_AGE_MS } from "@partnersinbiz/pib-plugin-kit";
import { describe, expect, it, vi } from "vitest";
import { launchAudience } from "../src/audience.js";
import { coldEnrolmentRefusal, hasColdLane, readColdLane, rememberColdLane } from "../src/cold-lane.js";
import type { CampaignDraft } from "../src/domain.js";
import { laneState, launchSnapshot } from "./helpers/cold-lane.js";
import { boot, campaign, CO, contact, enrollment, PAST, seed, step } from "./helpers/harness.js";

const BOARD = { type: "user" as const, userId: "user-peet" };
const AGENT = { companyId: CO, agentId: "agent-camp" };
const NO_LANE = /^no_cold_lane: /;

function store(campaignExtra: Record<string, unknown> = {}) {
  const s = seed();
  s.crm_contacts!.push(contact("olly", "Olly Outbound", ["olly@far.test"], { tags: ["outbound:icp-1"] }));
  s.campaigns!.push(campaign("camp-1", { status: "draft", audience_tags: ["vip"], owner_user_id: "user-peet", ...campaignExtra }));
  s.campaign_steps!.push(step("camp-1", 1, "a", "Hi {{first_name|there}}", "Hello. Reply STOP to stop these emails."));
  return s;
}

describe("coldEnrolmentRefusal (W1-27, S5-14)", () => {
  const manual = { id: "m", icpId: null };
  const icp = { id: "i", icpId: "icp-1" };
  const GATES = ["off", "warn", "enforce", null] as const;
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const CLOSED = { missing: null, "says closed": laneState({ open: false }), "no transport": laneState({ transport: null }), stale: laneState({ checkedAt: ago(COLD_LANE_STATE_MAX_AGE_MS + 1000) }), "from the future": laneState({ checkedAt: ago(-3_600_000) }) };

  it.each(Object.entries(CLOSED))("a lane that is %s is closed, whatever the gate", (_name, lane) => {
    for (const gate of GATES) {
      expect(hasColdLane(lane, gate)).toBe(false);
      expect(coldEnrolmentRefusal(icp, [], gate, lane)).toBe("no_cold_lane");
    }
  });
  it("an open lane counts only with the gate on enforce", () => {
    for (const gate of ["off", "warn", null] as const) {
      expect(hasColdLane(laneState(), gate)).toBe(false);
      expect(coldEnrolmentRefusal(icp, [], gate, laneState())).toBe("cold_gate_not_enforce");
    }
    expect(hasColdLane(laneState(), "enforce")).toBe(true);
    expect(coldEnrolmentRefusal(icp, ["outbound:icp-1"], "enforce", laneState())).toBeNull();
  });
  it("trap 9: an open lane never lets an outbound: contact into a campaign without an ICP; an untagged one passes", () => {
    for (const gate of GATES) {
      expect(coldEnrolmentRefusal(manual, ["Outbound:explee-w1"], gate, laneState())).toBe("no_cold_lane");
      expect(coldEnrolmentRefusal(manual, ["vip"], gate, null)).toBeNull();
    }
  });
});

describe("the lane state Campaigns keeps (S5-14)", () => {
  it("keeps the newest, ignores a malformed one, and an unreadable one is a closed lane", async () => {
    const { harness } = await boot({ store: store() });
    const { ctx } = harness;
    const at = (ms: number) => new Date(Date.now() - ms).toISOString();
    expect(await readColdLane(ctx, CO)).toBeNull();
    expect(await rememberColdLane(ctx, CO, laneState({ open: false, checkedAt: at(1000) }))).toBe(true);
    // An older "open" that arrives late does not open the lane again.
    expect(await rememberColdLane(ctx, CO, laneState({ checkedAt: at(5000) }))).toBe(false);
    expect(await rememberColdLane(ctx, CO, { open: true })).toBe(false);
    expect((await readColdLane(ctx, CO))!.open).toBe(false);
    expect(await rememberColdLane(ctx, CO, laneState({ checkedAt: at(0) }))).toBe(true);
    expect((await readColdLane(ctx, CO))!.open).toBe(true);
    vi.spyOn(ctx.state, "get").mockRejectedValue(new Error("state down"));
    expect(await readColdLane(ctx, CO)).toBeNull();
    // It cannot be told whether this one is newer: an "open" is dropped, a "closed" is kept.
    await expect(rememberColdLane(ctx, CO, laneState())).rejects.toThrow("state down");
    expect(await rememberColdLane(ctx, CO, laneState({ open: false }))).toBe(true);
  });

  it("two announcements handled together: an older open never lands over a newer closed", async () => {
    const { harness } = await boot({ store: store() });
    const { ctx } = harness;
    const set = ctx.state.set.bind(ctx.state);
    // The write of the open one is slow, so without a queue it lands last.
    vi.spyOn(ctx.state, "set").mockImplementation(async (key, value) => {
      if ((value as { open?: boolean }).open) await new Promise((resolve) => setTimeout(resolve, 20));
      return set(key, value);
    });
    const older = rememberColdLane(ctx, CO, laneState({ checkedAt: new Date(Date.now() - 5000).toISOString() }));
    const newer = rememberColdLane(ctx, CO, laneState({ open: false }));
    expect(await Promise.all([older, newer])).toEqual([true, true]);
    expect((await readColdLane(ctx, CO))!.open).toBe(false);
  });
});

describe("cold enrolment refused (B1)", () => {
  it("enroll-contact of an outbound: contact is refused with no_cold_lane and writes nothing", async () => {
    const s = store();
    const { harness } = await boot({ store: s });
    const result = await harness.executeTool<{ error?: string }>("enroll-contact", { campaignId: "camp-1", contactId: "olly" }, AGENT);
    expect(result.error).toMatch(NO_LANE);
    expect(result.error).toContain("Olly Outbound");
    expect(s.campaign_enrollments).toEqual([]);
  });

  it("a person on the page is refused the same way; into a launched campaign too (enroll after launch)", async () => {
    const s = store({ status: "active" });
    const { harness } = await boot({ store: s });
    await expect(harness.performAction("campaigns.enroll", { campaignId: "camp-1", contactId: "olly" }, { companyId: CO, actor: BOARD as never })).rejects.toThrow(NO_LANE);
    expect(s.campaign_enrollments).toEqual([]);
  });

  it("any contact into an icp campaign is refused, untagged included", async () => {
    const s = store({ icp_id: "icp-1" });
    const { harness } = await boot({ store: s });
    const result = await harness.executeTool<{ error?: string }>("enroll-contact", { campaignId: "camp-1", contactId: "bob" }, AGENT);
    expect(result.error).toMatch(NO_LANE);
    expect(s.campaign_enrollments).toEqual([]);
  });

  it("positive control: an untagged contact into a manual campaign still enrolls", async () => {
    const s = store();
    const { harness } = await boot({ store: s });
    const result = await harness.executeTool<{ error?: string }>("enroll-contact", { campaignId: "camp-1", contactId: "bob" }, AGENT);
    expect(result.error).toBeUndefined();
    expect(s.campaign_enrollments!.map((row) => row.contact_id)).toEqual(["bob"]);
  });

  it("the launch of an icp campaign is refused whole and enrolls nobody", async () => {
    // It has a launch approval (S5-07): the closed lane alone refuses it.
    const s = store({ icp_id: "icp-1", status: "paused", delivery: "email", approval_issue_id: "issue-launch", icp_snapshot: { approvedAt: "2026-12-01T00:00:00Z", approvalIssueId: "issue-tranche", icp: { id: "icp-1", name: "ICP", scope: "own", status: "active", criteria: {}, criteriaHash: "a".repeat(64) }, tranche: { count: 1, hash: "b".repeat(64), byBasis: {}, byCountry: {}, clientsExcluded: 0, samples: [] }, launch: { kind: "launch", approvalIssueId: "issue-launch", requestedAt: "2026-12-02T00:00:00Z", criteriaHash: "a".repeat(64), promotedHash: "c".repeat(64), promoted: 1, contactIds: ["bob"] } } });
    const { harness } = await boot({ store: s });
    await expect(harness.performAction("campaigns.launch", { campaignId: "camp-1" }, { companyId: CO, actor: BOARD as never })).rejects.toThrow(NO_LANE);
    expect(s.campaign_enrollments).toEqual([]);
    expect(s.campaigns!.find((row) => row.id === "camp-1")!.status).toBe("paused");
  });

  it("a manual launch audience leaves an outbound: contact out with reason no_cold_lane, whether or not the lane is open", async () => {
    const s = store();
    const { harness } = await boot({ store: s });
    await rememberColdLane(harness.ctx, CO, laneState());
    const draft = { id: "camp-1", companyId: CO, icpId: null, clientKind: null, clientRef: null, audienceTags: ["vip"], audienceMode: "tags", delivery: "email" } as unknown as CampaignDraft;
    const steps = [{ position: 1, variant: "a", channel: "email", subject: "s", body: "b", delayDays: 0, htmlBody: null }] as never;
    const audience = await launchAudience(harness.ctx, CO, draft, steps, ["bob", "olly"]);
    expect(audience.eligible.map((c) => c.id)).toEqual(["bob"]);
    expect(audience.reasons).toEqual({ no_cold_lane: 1 });
    expect(audience.contacts.map((c) => c.id).sort()).toEqual(["bob", "olly"]);
  });
});

describe("a failed gate read holds the step (S6)", () => {
  it("an icp step whose read throws is not sent and the enrollment is held as it was", async () => {
    const s = store({ icp_id: "icp-1", status: "active", delivery: "email", icp_snapshot: launchSnapshot({ bob: "bob@beta.test" }) });
    s.campaign_enrollments!.push(enrollment("e1", "camp-1", "bob", { next_due_at: PAST }));
    const { harness, db } = await boot({ store: s });
    const query = db.query.bind(db);
    (db as unknown as { query: typeof db.query }).query = (async (sql: string, params?: unknown[]) => {
      if (sql.includes("suppressed_domains")) throw new Error("domain rows down");
      return query(sql, params as never);
    }) as typeof db.query;
    await harness.runJob("open-due-steps");
    expect(s.outbox).toEqual([]);
    expect(s.campaign_enrollments![0]).toMatchObject({ status: "running", step_position: 1, next_due_at: PAST, sending_key: null, open_issue_id: null });
  });

  describe("an emailed step (automatic delivery) re-runs the gate before the send", () => {
    function emailed(contactId: string) {
      const s = store({ status: "active", delivery: "email" });
      s.campaign_enrollments!.push(enrollment("e1", "camp-1", contactId, { next_due_at: PAST }));
      return s;
    }
    it("positive control: an untagged contact is emailed", async () => {
      const s = emailed("bob");
      const { harness } = await boot({ store: s });
      await harness.runJob("open-due-steps");
      expect(s.outbox ?? []).toHaveLength(1);
    });
    it("B2: an outbound: contact who became a customer after enrolment gets no step 2 and is stopped", async () => {
      const s = emailed("olly");
      s.crm_contacts!.find((row) => row.id === "olly")!.lifecycle = "customer";
      s.campaign_enrollments![0].step_position = 2;
      s.campaign_steps!.push(step("camp-1", 2, "a", "Following up", "Hello again. Reply STOP to stop these emails.", 3));
      const { harness } = await boot({ store: s });
      await harness.runJob("open-due-steps");
      expect(s.outbox ?? []).toEqual([]);
      expect(s.campaign_enrollments![0]).toMatchObject({ status: "stopped", next_due_at: null });
    });
  });

  describe("a step sent by hand (issue delivery) is gated the same way", () => {
    function handSent(contactId: string) {
      const s = store({ status: "active", delivery: "issue" });
      s.campaign_enrollments!.push(enrollment("e1", "camp-1", contactId, { next_due_at: PAST }));
      return s;
    }
    it("positive control: an untagged contact gets the step issue", async () => {
      const s = handSent("bob");
      const { harness } = await boot({ store: s });
      await harness.runJob("open-due-steps");
      expect(s.campaign_enrollments![0].open_issue_id).toBeTruthy();
    });
    it("an outbound: contact who became a customer after enrolment is stopped and gets no issue", async () => {
      const s = handSent("olly");
      s.crm_contacts!.find((row) => row.id === "olly")!.lifecycle = "customer";
      const { harness } = await boot({ store: s });
      await harness.runJob("open-due-steps");
      expect(s.campaign_enrollments![0]).toMatchObject({ status: "stopped", next_due_at: null, open_issue_id: null });
    });
    it("an outbound: contact is never sent to by hand (S5-06): no issue, stopped, even when the gate read throws", async () => {
      const s = handSent("olly");
      const { harness, db } = await boot({ store: s });
      const query = db.query.bind(db);
      (db as unknown as { query: typeof db.query }).query = (async (sql: string, params?: unknown[]) => {
        if (sql.includes("suppressed_domains")) throw new Error("domain rows down");
        return query(sql, params as never);
      }) as typeof db.query;
      await harness.runJob("open-due-steps");
      expect(s.campaign_enrollments![0]).toMatchObject({ status: "stopped", step_position: 1, next_due_at: null, open_issue_id: null });
    });
  });
});
