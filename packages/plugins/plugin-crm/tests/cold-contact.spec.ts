import { describe, expect, it } from "vitest";
import { isColdContact } from "../src/domain.js";
import { CO, boot, contact, seed, toolRaw } from "./helpers/crm.js";
import type { Store } from "./helpers/fake-db.js";

const PAST = "2026-09-01T08:00:00.000Z";
const mailRow = (contactId: string) => ({ id: "e1", company_id: CO, sequence_id: "seq-mail", contact_id: contactId, status: "running", step_position: 1, next_due_at: PAST, open_issue_id: null, sending_key: null, mail_thread_id: null, mail_last_message_id: null, created_at: PAST });

describe("a cold contact is Campaigns only (W1-28)", () => {
  it("is cold with an outbound:* tag or custom.icp_id, not otherwise", () => {
    expect(isColdContact({ tags: ["Outbound:saas"], custom: {} })).toBe(true);
    expect(isColdContact({ tags: [], custom: { icp_id: "icp-1" } })).toBe(true);
    expect(isColdContact({ tags: ["lead"], custom: { icp_id: "" } })).toBe(false);
    expect(isColdContact({ tags: ["outboundish"], custom: {} })).toBe(false);
  });

  it.each([
    ["tag", { tags: ["outbound:saas"] }],
    ["icp_id", { custom: { icp_id: "icp-1" } }],
  ])("enroll-contact refuses a cold contact (%s) on an email and an issue sequence, and enrolls nothing", async (_label, extra) => {
    const store: Store = seed();
    store.contacts!.push(contact("cold", "Cold Lead", { emails: ["c@cold.co.za"], ...extra }));
    const { harness } = await boot({ store });
    for (const sequenceId of ["seq-mail", "seq-intro"]) {
      const out = await toolRaw(harness, "enroll-contact", { sequenceId, contactId: "cold" });
      expect(out.error).toMatch(/cold contact: Campaigns only/);
    }
    expect(store.enrollments ?? []).toHaveLength(0);
  });

  it("a normal contact still enrolls", async () => {
    const { harness, store } = await boot();
    const out = await toolRaw(harness, "enroll-contact", { sequenceId: "seq-mail", contactId: "ada" });
    expect(out.error).toBeUndefined();
    expect(store.enrollments).toHaveLength(1);
  });

  it("a due step for a contact that went cold stops the enrollment with an activity note, and sends nothing", async () => {
    const store: Store = seed();
    store.contacts!.push(contact("cold", "Cold Lead", { emails: ["c@cold.co.za"], tags: ["outbound:saas"] }));
    store.enrollments = [mailRow("cold")];
    const { harness, emit } = await boot({ store });
    await harness.runJob("open-due-steps");
    expect(emit).not.toHaveBeenCalledWith("mail.send.requested", expect.anything(), expect.anything());
    expect(store.outbox).toHaveLength(0);
    expect(store.enrollments[0]).toMatchObject({ status: "stopped" });
    expect(store.activities.find((a) => a.record_id === "cold" && a.kind === "note")!.body).toMatch(/cold contact: Campaigns only/);
    await harness.runJob("open-due-steps");
    expect(store.activities.filter((a) => a.record_id === "cold")).toHaveLength(1);
  });
});
