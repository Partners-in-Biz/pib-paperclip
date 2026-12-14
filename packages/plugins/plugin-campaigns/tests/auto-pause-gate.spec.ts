/**
 * PAR-9249: the automatic pause check before each send batch (`open-due-steps`). A campaign the check stops opens no
 * step and sends nothing; the check runs once per campaign and job run. The counting itself is in auto-pause.pg.spec.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as autoPause from "../src/auto-pause.js";
import { boot, campaign, CO, enrollment, PAST, seed, setRoles, step } from "./helpers/harness.js";

vi.mock("../src/auto-pause.js", async (original) => {
  const real = await original<typeof import("../src/auto-pause.js")>();
  return { ...real, mayStillSend: vi.fn(async () => true) };
});

afterEach(() => {
  vi.mocked(autoPause.mayStillSend).mockReset();
});

function dueStore() {
  const store = seed();
  store.campaigns!.push(campaign("camp-i", { delivery: "issue" }));
  store.campaign_steps!.push(step("camp-i", 1, "a", "Hi", "Hello"));
  store.campaign_enrollments!.push(enrollment("e-ada", "camp-i", "ada", { next_due_at: PAST }), enrollment("e-bob", "camp-i", "bob", { next_due_at: PAST }));
  return store;
}

describe("open-due-steps and the automatic pause", () => {
  it("a campaign the check stops opens no step for anyone", async () => {
    vi.mocked(autoPause.mayStillSend).mockResolvedValue(false);
    const { harness } = await boot({ store: dueStore() });
    await setRoles(harness, { ownerUserId: "user-owner" });
    await harness.runJob("open-due-steps");
    expect(await harness.ctx.issues.list({ companyId: CO })).toEqual([]);
    // Once per campaign and run, not once per person.
    expect(autoPause.mayStillSend).toHaveBeenCalledTimes(1);
    expect(autoPause.mayStillSend).toHaveBeenCalledWith(expect.anything(), CO, "camp-i");
  });

  it("a campaign that passes the check opens its steps as before", async () => {
    vi.mocked(autoPause.mayStillSend).mockResolvedValue(true);
    const { harness } = await boot({ store: dueStore() });
    await setRoles(harness, { ownerUserId: "user-owner" });
    await harness.runJob("open-due-steps");
    expect(await harness.ctx.issues.list({ companyId: CO })).toHaveLength(2);
  });
});
