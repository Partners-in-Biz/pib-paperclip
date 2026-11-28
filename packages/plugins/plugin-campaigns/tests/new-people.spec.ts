/**
 * Stage 4c (plan PAR-9192 rev 2, 5.5): a launched campaign tells how many people match its audience now and are not in it.
 * Anyone with an enrollment in any status (running, stopped, done) is not new; a draft and a completed campaign carry null.
 */
import { describe, expect, it } from "vitest";
import { boot, campaign, CO, enrollment, seed, step } from "./helpers/harness.js";

const OWNER = { type: "user" as const, userId: "user-owner" };

function store(status: string) {
  const s = seed();
  s.campaigns!.push(campaign("camp-1", { status, audience_tags: ["vip"] }));
  s.campaign_steps!.push(step("camp-1", 1, "a", "Hi", "Hello. Reply STOP to stop these emails."));
  // ada is running, bob stopped: both match the vip tag and are already in. uma is new.
  s.campaign_enrollments!.push(enrollment("e-ada", "camp-1", "ada"), enrollment("e-bob", "camp-1", "bob", { status: "stopped" }));
  return s;
}

async function detail(status: string) {
  const { harness } = await boot({ store: store(status) });
  return harness.performAction<Record<string, any>>("campaigns.detail", { campaignId: "camp-1" }, { companyId: CO, actor: OWNER });
}

describe("new people on a launched campaign", () => {
  it.each(["active", "paused"])("a %s campaign lists only the matching people with no enrollment", async (status) => {
    const out = await detail(status);
    expect(out.newPeopleCount).toBe(1);
    expect(out.newPeople).toEqual([{ contactId: "uma", name: "Uma Gone", email: "uma@x.test" }]);
  });

  it("a draft and a completed campaign carry null", async () => {
    for (const status of ["draft", "completed"]) {
      const out = await detail(status);
      expect(out.newPeople, status).toBeNull();
      expect(out.newPeopleCount, status).toBeNull();
    }
  });
});
