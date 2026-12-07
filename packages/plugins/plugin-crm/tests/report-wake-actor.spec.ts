/**
 * PAR-17088: the agent that prepared a client report hears of the decision with the person who made it as the cause of the wake.
 * A refusal names the person who refused; a sent or failed email names the person who approved it; a settle with no decider names nobody.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { wakeIssue, fakeGetReport } = vi.hoisted(() => ({ wakeIssue: vi.fn(async () => true), fakeGetReport: vi.fn() }));
vi.mock("@partnersinbiz/pib-plugin-kit", async (orig) => ({ ...(await orig()), wakeIssue }));
vi.mock("../src/care-store.js", async (orig) => ({ ...(await orig()), getReportById: fakeGetReport, setReportStatus: vi.fn(async () => undefined) }));
vi.mock("../src/care-clients.js", async (orig) => ({ ...(await orig()), clientInfo: vi.fn(async () => ({ name: "Acme Ltd" })), logOnClient: vi.fn(async () => undefined) }));
vi.mock("../src/filing.js", async (orig) => ({ ...(await orig()), openReportFilingIssue: vi.fn(async () => undefined) }));

const { reportHooks } = await import("../src/report.js");

const CO = "co-1";
const record = { id: "rep-1", companyId: CO, client: { kind: "contact", id: "contact-real" }, period: "2026-10", html: "<p>r</p>", issueId: "iss-report", status: "awaiting_approval" };
const ctx = { logger: { warn: vi.fn(), info: vi.fn() }, issues: { createComment: vi.fn(async () => undefined) } } as never;

function approval(decidedBy: string | null) {
  return { id: "appr-1", kind: "client_report", companyId: CO, subjectId: "rep-1", issueId: "iss-report", decidedBy } as never;
}

/** The fifth argument of the last wakeIssue call: the cause of that wake, or undefined for none. */
const causeOfLastWake = () => (wakeIssue.mock.calls.at(-1) as unknown[] | undefined)?.[4];

beforeEach(() => {
  vi.clearAllMocks();
  fakeGetReport.mockResolvedValue(record);
});

describe("the report agent hears of a decision with the deciding person as the cause", () => {
  it("a refusal names the person who refused (the decision's 'by', not the approval row)", async () => {
    await reportHooks.onRefused!(ctx, approval(null), "user:u-refuser");
    expect(wakeIssue).toHaveBeenCalledOnce();
    expect(causeOfLastWake()).toEqual({ actorUserId: "u-refuser" });
  });

  it("a refusal by the system names nobody", async () => {
    await reportHooks.onRefused!(ctx, approval(null), "system:action-closed");
    expect(wakeIssue).toHaveBeenCalledOnce();
    expect(causeOfLastWake()).toBeUndefined();
  });

  it("a sent email names the person who approved it (the approval's decidedBy)", async () => {
    await reportHooks.onSent!(ctx, approval("user:u-approver"), { dryRun: true } as never);
    expect(wakeIssue).toHaveBeenCalledOnce();
    expect(causeOfLastWake()).toEqual({ actorUserId: "u-approver" });
  });

  it("a failed send names the person who approved it", async () => {
    await reportHooks.onFailed!(ctx, approval("user:u-approver"), "bounce");
    expect(wakeIssue).toHaveBeenCalledOnce();
    expect(causeOfLastWake()).toEqual({ actorUserId: "u-approver" });
  });

  it("a settle the Mailbox reports with no decider recorded names nobody", async () => {
    await reportHooks.onFailed!(ctx, approval(null), "The Mailbox never confirmed it");
    expect(wakeIssue).toHaveBeenCalledOnce();
    expect(causeOfLastWake()).toBeUndefined();
  });
});
