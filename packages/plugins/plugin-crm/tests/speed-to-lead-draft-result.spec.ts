/** The Mailbox's answer for a speed-to-lead draft request, and the clean-up of the rows that never heard it (PAR-23229). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onLeadStoredForSpeedToLead } from "../src/speed-to-lead.js";
import { bootCare, CO, MAILBOX } from "./helpers/care.js";

// The fixture lead arrives on 2026-10-22 and an older lead is skipped, so only Date is frozen.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-22T14:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

/** A real speed-to-lead draft request: one open approval and one pending outbox row. */
async function requested() {
  // The redeliver job also looks for sequence steps the outbox gave up on (a join the fake db cannot run): none here.
  const booted = await bootCare({ routes: [[/JOIN \S+\.outbox o/, () => []]] });
  const made = await onLeadStoredForSpeedToLead(booted.harness.ctx, {
    companyId: CO,
    contactId: "ada",
    leadKey: "form:stl-result",
    source: "form",
    text: "We need a website",
    name: "Ada Lovelace",
    email: "ada@acme.co.za",
    arrivedAt: "2026-10-22T09:00:00.000Z",
  });
  expect(made.skipped).toBe(false);
  const key = `crm:stl-draft:${made.approvalId}`;
  const row = () => booted.store.outbox!.find((r) => r.key === key)!;
  expect(row()).toMatchObject({ status: "pending" });
  return { ...booted, key, row, approvalId: made.approvalId! };
}

type Requested = Awaited<ReturnType<typeof requested>>;

async function answer(booted: Requested, status: "drafted" | "failed", extra: Record<string, unknown> = {}, companyId = CO) {
  const context = { plugin: "partnersinbiz.crm", kind: "speed_to_lead", id: booted.approvalId };
  await booted.harness.emit(`${MAILBOX}.mail.draft.result` as `plugin.${string}`, { key: booted.key, status, context, ...extra }, { companyId });
}

const draftRequests = (booted: Requested) => booted.emit.mock.calls.filter((c) => c[0] === "mail.draft.requested").length;

/** Make the row due, then run the job. */
async function redeliverDue(booted: Requested) {
  booted.row().next_attempt_at = "2026-10-22T00:00:00.000Z";
  await booted.harness.runJob("redeliver-mail");
}

describe("speed-to-lead draft result", () => {
  it("drafted settles the row done and a later redelivery asks for nothing", async () => {
    const booted = await requested();
    await answer(booted, "drafted", { mailboxDraftId: "d-1" });
    expect(booted.row()).toMatchObject({ status: "done" });
    const before = draftRequests(booted);
    await redeliverDue(booted);
    expect(draftRequests(booted)).toBe(before);
  });

  it("a permanent failure settles the row failed with the Mailbox's error", async () => {
    const booted = await requested();
    await answer(booted, "failed", { permanent: true, error: "No Gmail account is connected in Mailbox" });
    expect(booted.row()).toMatchObject({ status: "failed", last_error: "No Gmail account is connected in Mailbox" });
  });

  it("a temporary failure only notes the error", async () => {
    const booted = await requested();
    await answer(booted, "failed", { permanent: false, error: "Rate limited" });
    expect(booted.row()).toMatchObject({ status: "pending", last_error: "Rate limited" });
  });

  it("another plugin's answer or another company's event changes nothing", async () => {
    const booted = await requested();
    const before = { ...booted.row() };
    await answer(booted, "drafted", { context: { plugin: "partnersinbiz.seo", kind: "speed_to_lead", id: "x" } });
    await answer(booted, "drafted", { key: "seo:draft:1" });
    await answer(booted, "drafted", {}, "other-co");
    await answer(booted, "failed", { permanent: true, error: "x" }, "other-co");
    await answer(booted, "failed", { permanent: false, error: "x" }, "other-co");
    expect(booted.row()).toEqual(before);
  });

  it("an answer without a context plugin is accepted, and a repeated answer changes nothing", async () => {
    const booted = await requested();
    await answer(booted, "drafted", { context: {}, mailboxDraftId: "d-1" });
    const settled = { ...booted.row() };
    expect(settled).toMatchObject({ status: "done" });
    await answer(booted, "drafted", { mailboxDraftId: "d-2" });
    await answer(booted, "failed", { permanent: true, error: "late" });
    expect(booted.row()).toEqual(settled);
  });
});

describe("speed-to-lead failed row clean-up", () => {
  const outboxRow = (key: string, status: "pending" | "failed") => ({ key, company_id: CO, event: "mail.draft.requested", payload: {}, status, attempts: 21, next_attempt_at: "2027-01-01T00:00:00.000Z" });

  it("deletes a failed row whose approval is closed, keeps the rest and emits nothing", async () => {
    const booted = await requested();
    const open = booted.store.care_approvals!.find((a) => a.id === booted.approvalId)!;
    booted.store.care_approvals!.push({ ...open, id: "closed", subject_id: "s-closed", status: "refused" }, { ...open, id: "waiting", subject_id: "s-waiting", status: "sent" });
    booted.row().status = "failed";
    booted.store.outbox!.push(
      outboxRow("crm:stl-draft:closed", "failed"),
      outboxRow("crm:stl-draft:gone", "failed"),
      outboxRow("crm:stl-draft:waiting", "pending"),
      outboxRow("crm:seq:e1:1", "failed"),
      outboxRow("crm:msg:closed", "failed"),
    );
    const before = booted.emit.mock.calls.length;
    await booted.harness.runJob("redeliver-mail");
    expect(booted.store.outbox!.map((r) => r.key).sort()).toEqual(["crm:msg:closed", "crm:seq:e1:1", booted.key, "crm:stl-draft:waiting"].sort());
    expect(booted.emit.mock.calls.length).toBe(before);
  });
});
