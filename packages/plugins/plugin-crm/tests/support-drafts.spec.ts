import { describe, expect, it, vi } from "vitest";
import { runSupportSla } from "../src/support.js";
import { bootCare, CO, issuesWith, MAILBOX, tool, type Booted } from "./helpers/care.js";

const HOUR = 3_600_000;

function supportMail(extra: Record<string, unknown> = {}, triage: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: "mail:s-1", accountAddress: "peet@partnersinbiz.online", messageId: "s-1", threadId: "t-9", from: { email: "ada@acme.co.za", name: "Ada" }, to: [{ email: "peet@partnersinbiz.online" }],
    subject: "Our website is down", snippet: "Hi, the contact form shows an error since this morning.", receivedAt: new Date().toISOString(), attachments: [],
    triage: { category: "support", urgency: 1, needsReply: 0.9, phishing: 0, confidence: 0.9, clientKind: null, clientRef: null, ...triage },
    replyTo: null, ...extra,
  };
}

async function receive(booted: Booted, payload: Record<string, unknown>) {
  await booted.harness.emit(`${MAILBOX}.mail.received` as `plugin.${string}`, payload, { companyId: CO });
}

/** The Mailbox announces a sent or deleted draft. */
async function outcome(booted: Booted, payload: Record<string, unknown>, companyId = CO) {
  await booted.harness.emit(`${MAILBOX}.mail.draft.outcome` as `plugin.${string}`, {
    status: "sent", mailboxDraftId: "d-1", accountAddress: "peet@partnersinbiz.online", threadId: null, messageId: "gm-77", at: "2026-12-08T09:01:00.000Z",
    byLabel: "a person on the Mailbox page", issueIds: [], subject: "Re: Our website is down", ...payload,
  }, { companyId });
}

const said = (booted: Booted, issueId: string) =>
  (booted.harness.ctx.issues.createComment as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter((call) => call[0] === issueId).map((call) => String(call[1]));

async function boot() {
  const booted = await bootCare();
  vi.spyOn(booted.harness.ctx.issues, "createComment");
  return booted;
}

describe("a sent draft records the case's first response with no agent run (PAR-17319)", () => {
  it("a reply on the case's thread sets firstResponseAt to the sent time and opens a new case, once", async () => {
    const booted = await boot();
    await receive(booted, supportMail());
    expect(booted.store.support_cases![0]!.status).toBe("new");
    expect(booted.store.support_cases![0]!.first_response_at ?? null).toBeNull();
    await outcome(booted, { threadId: "t-9" });
    expect(booted.store.support_cases![0]).toMatchObject({ status: "open", first_response_at: "2026-12-08T09:01:00.000Z" });
    expect(booted.store.activities!.filter((a) => String(a.body).includes("reply sent"))).toHaveLength(1);
    // The same event again changes nothing.
    await outcome(booted, { threadId: "t-9", at: "2026-12-08T10:00:00.000Z" });
    expect(booted.store.support_cases![0]!.first_response_at).toBe("2026-12-08T09:01:00.000Z");
    expect(booted.store.activities!.filter((a) => String(a.body).includes("reply sent"))).toHaveLength(1);
  });

  it("the named case closes its first-response breach issue and tells the case issue; resolution stays open", async () => {
    const booted = await boot();
    const made = await tool<{ caseId: string; issueId: string }>(booted.harness, "open-support-case", { client: "company:acme", title: "Emails bounce", severity: "urgent" });
    await runSupportSla(booted.harness.ctx, CO, new Date(Date.now() + 2 * HOUR));
    const [breach] = await issuesWith(booted.harness, "crm:support-breach:");
    expect(breach!.status).not.toBe("done");
    await outcome(booted, { supportCaseId: made.caseId });
    const c = booted.store.support_cases![0]!;
    expect(c).toMatchObject({ status: "open", first_response_at: "2026-12-08T09:01:00.000Z", resolved_at: null });
    expect((await booted.harness.ctx.issues.get(breach!.id, CO))!.status).toBe("done");
    expect(said(booted, breach!.id)[0]).toMatch(/First response sent.*message gm-77/s);
    expect(said(booted, made.issueId)[0]).toMatch(/Reply sent to the client.*Sent by a person on the Mailbox page at 2026-12-08T09:01:00.000Z/s);
  });

  it("finds the case from a linked breach issue when the drafter named no case", async () => {
    const booted = await boot();
    const made = await tool<{ caseId: string; issueId: string }>(booted.harness, "open-support-case", { client: "company:acme", title: "Emails bounce", severity: "urgent" });
    await runSupportSla(booted.harness.ctx, CO, new Date(Date.now() + 2 * HOUR));
    const [breach] = await issuesWith(booted.harness, "crm:support-breach:");
    await outcome(booted, { issueIds: [breach!.id] });
    expect(booted.store.support_cases!.find((c) => c.id === made.caseId)!.first_response_at).toBe("2026-12-08T09:01:00.000Z");
  });

  it("ignores a case of another company", async () => {
    const booted = await boot();
    const made = await tool<{ caseId: string; issueId: string }>(booted.harness, "open-support-case", { client: "company:acme", title: "Emails bounce" });
    await outcome(booted, { supportCaseId: made.caseId }, "co-2");
    expect(booted.store.support_cases![0]!.first_response_at ?? null).toBeNull();
  });
});

describe("a deleted draft goes on the case (PAR-17319)", () => {
  it("puts the reason on the timeline and the case issue, and wakes its agent; the case stays unanswered", async () => {
    const booted = await boot();
    const made = await tool<{ caseId: string; issueId: string }>(booted.harness, "open-support-case", { client: "company:acme", title: "Emails bounce" });
    const wake = vi.spyOn(booted.harness.ctx.issues, "requestWakeup");
    await outcome(booted, { status: "deleted", supportCaseId: made.caseId, reason: "Wrong tone for this client", by: { kind: "user", id: "user-peet" } });
    expect(booted.store.support_cases![0]!.first_response_at ?? null).toBeNull();
    expect(booted.store.activities!.some((a) => String(a.body).includes("deleted by a person on the Mailbox page: Wrong tone for this client"))).toBe(true);
    expect(said(booted, made.issueId)[0]).toContain("**Draft deleted** by a person on the Mailbox page: Wrong tone for this client");
    expect(wake.mock.calls.map((call) => [call[0], call[2]?.actorUserId])).toEqual([[made.issueId, "user-peet"]]);
  });

  it("does not tell an issue the Mailbox already told", async () => {
    const booted = await boot();
    const made = await tool<{ caseId: string; issueId: string }>(booted.harness, "open-support-case", { client: "company:acme", title: "Emails bounce" });
    await outcome(booted, { status: "deleted", supportCaseId: made.caseId, reason: "Not needed", issueIds: [made.issueId] });
    expect(said(booted, made.issueId)).toEqual([]);
  });
});

describe("the client replies, and team mail (PAR-17319)", () => {
  it("a client's reply opens a case waiting on the client again; older mail does not", async () => {
    const booted = await boot();
    await receive(booted, supportMail());
    const id = booted.store.support_cases![0]!.id;
    await tool(booted.harness, "update-support-case", { caseId: id, status: "waiting_client" });
    // A re-announced message from before the case started waiting changes nothing.
    await receive(booted, supportMail({ messageId: "s-0", key: "mail:s-0", receivedAt: new Date(Date.now() - HOUR).toISOString() }, { category: "reply" }));
    expect(booted.store.support_cases![0]!.status).toBe("waiting_client");
    // The client's answer is sorted as a reply, not support: it still opens the case.
    await receive(booted, supportMail({ messageId: "s-2", key: "mail:s-2", receivedAt: new Date(Date.now() + 1000).toISOString() }, { category: "reply" }));
    expect(booted.store.support_cases![0]).toMatchObject({ status: "open", paused_at: null });
    expect(booted.store.support_cases).toHaveLength(1);
  });

  it("team mail opens no case: the Mailbox's flag, or every address on partnersinbiz.online", async () => {
    const booted = await boot();
    await receive(booted, supportMail({ internal: true }));
    await receive(booted, supportMail({ messageId: "s-3", key: "mail:s-3", threadId: "t-3", from: { email: "stean@partnersinbiz.online", name: "Stean" }, to: [{ email: "peet.stander@partnersinbiz.online" }], subject: "SEO sprint for Humanaut" }, { clientKind: "company", clientRef: "acme" }));
    expect(booted.store.support_cases ?? []).toHaveLength(0);
    // A client on copy makes it the client's mail: it opens a case.
    await receive(booted, supportMail({ messageId: "s-4", key: "mail:s-4", threadId: "t-4", from: { email: "stean@partnersinbiz.online", name: "Stean" }, to: [{ email: "peet.stander@partnersinbiz.online" }], cc: [{ email: "ada@acme.co.za" }] }, { clientKind: "company", clientRef: "acme" }));
    expect(booted.store.support_cases).toHaveLength(1);
  });
});
