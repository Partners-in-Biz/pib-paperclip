// @vitest-environment jsdom
/**
 * Stage 5b PR 4 (PAR-9255; plan PAR-9192 rev. 2, 5.3): the campaign screen shows open proposals with Approve / Reject,
 * an Undo on a live B version added while running, and Clear winner.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CampaignChange } from "../src/db.js";
import { LiveChanges, checkFinding, liveChangesView, type LiveChangesActions, type LiveChangesCampaign } from "../src/ui/live-changes.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function change(id: string, over: Partial<CampaignChange>): CampaignChange {
  return { id, campaignId: "c1", kind: "b_version", state: "proposed", proposedBy: "agent:a1", decidedBy: null, reason: "Shorter subject", evidence: null, detail: { step: 2, subject: "Quick question", body: "Hi {{first_name}}", awaiting: "person", approver: "person", clientYes: false, issueId: "i1" }, createdAt: "2026-12-01T09:00:00.000Z", decidedAt: null, ...over };
}

const STEPS: LiveChangesCampaign["steps"] = [
  { position: 1, subject: "Hello", variant: "a" },
  { position: 2, subject: "Follow up", variant: "a" },
  { position: 3, subject: "Last", variant: "a" },
  { position: 3, subject: "Last, shorter", variant: "b", liveFrom: "2026-12-02T09:00:00.000Z", retiredAt: null },
];

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); });
const text = () => container.textContent ?? "";
const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLButtonElement | undefined;
const numbers = new Map([[1, 1], [2, 2], [3, 3]]);

function render(campaign: LiveChangesCampaign, changes: CampaignChange[] | null, actions: LiveChangesActions) {
  act(() => root.render(createElement(LiveChanges, { campaign, changes, numbers, actions, linkFor: (href: string) => ({ href }) })));
}

function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("liveChangesView", () => {
  it("lists open proposals oldest first, live B versions added while running, and the winner, only while running", () => {
    const rows = [change("new", { createdAt: "2026-12-03T09:00:00.000Z" }), change("applied", { state: "applied", detail: { step: 3 } }), change("old", {})];
    const view = liveChangesView({ status: "active", winnerVariant: "b", steps: STEPS }, rows);
    expect(view.proposals.map((p) => p.id)).toEqual(["old", "new"]);
    expect(view.liveB).toEqual([{ position: 3, subject: "Last, shorter", liveFrom: "2026-12-02T09:00:00.000Z", byAgent: true }]);
    expect(view.winner).toBe("b");
    expect(liveChangesView({ status: "completed", winnerVariant: "b", steps: STEPS }, rows).empty).toBe(true);
  });

  it("leaves out an undone B version and one from the approved draft", () => {
    const steps = [...STEPS.slice(0, 3), { position: 3, subject: "x", variant: "b" as const, liveFrom: "2026-12-02T09:00:00.000Z", retiredAt: "2026-12-04T09:00:00.000Z" }, { position: 1, subject: "draft B", variant: "b" as const }];
    expect(liveChangesView({ status: "paused", steps }, []).empty).toBe(true);
  });

  it("names what the mechanical check found", () => {
    expect(checkFinding(change("x", { evidence: { check: { needsPerson: true, differences: [{ kind: "link" }, { kind: "date" }, { kind: "link" }] } } }))).toBe("The check found a changed link and date against A, so a person decides.");
    expect(checkFinding(change("x", { evidence: { check: { needsPerson: false, differences: [] } } }))).toBeNull();
  });
});

describe("LiveChanges", () => {
  it("draws nothing when there is nothing to decide or undo", () => {
    render({ status: "active", steps: STEPS.slice(0, 3) }, [], { busy: false });
    expect(container.innerHTML).toBe("");
  });

  it("approves and rejects a proposal; reject needs a note", () => {
    const onApproveChange = vi.fn();
    const onRejectChange = vi.fn();
    render({ status: "active", steps: STEPS.slice(0, 3) }, [change("p1", {})], { busy: false, onApproveChange, onRejectChange });
    expect(text()).toContain("An agent proposes a new version B of step 2");
    expect(text()).toContain("Shorter subject");
    expect(text()).toContain("Quick question");
    act(() => button("Approve")!.click());
    expect(onApproveChange).toHaveBeenCalledWith("p1", {});
    act(() => button("Reject")!.click());
    expect(button("Reject")!.disabled).toBe(true);
    act(() => type(container.querySelector("textarea")!, "Too pushy"));
    act(() => button("Reject")!.click());
    expect(onRejectChange).toHaveBeenCalledWith("p1", "Too pushy");
  });

  it("asks for the client's yes before Approve on a client proposal", () => {
    const onApproveChange = vi.fn();
    render({ status: "active", steps: STEPS.slice(0, 3) }, [change("p1", { detail: { step: 2, subject: "S", body: "B", approver: "owner", clientYes: true } })], { busy: false, onApproveChange });
    expect(text()).toContain("Only the company owner decides");
    expect(button("Approve")!.disabled).toBe(true);
    act(() => type(container.querySelector("input[aria-label='Where the client said yes to this version']") as HTMLInputElement, "https://mail/123"));
    expect(button("Approve")!.disabled).toBe(true);
    act(() => (container.querySelector("input[type='checkbox']") as HTMLInputElement).click());
    act(() => button("Approve")!.click());
    expect(onApproveChange).toHaveBeenCalledWith("p1", { clientYesRef: "https://mail/123", clientYesSeen: true });
  });

  it("undoes a live B version and clears a winner", () => {
    const onUndoVariant = vi.fn();
    const onClearWinner = vi.fn();
    render({ status: "active", winnerVariant: "a", steps: STEPS }, [change("ap", { state: "applied", detail: { step: 3 } })], { busy: false, onUndoVariant, onClearWinner });
    expect(text()).toContain("Version B of step 3 is live");
    expect(text()).toContain("An agent added it.");
    expect(text()).toContain("Version A is the declared winner");
    act(() => button("Undo")!.click());
    expect(onUndoVariant).toHaveBeenCalledWith(3);
    act(() => button("Clear winner")!.click());
    expect(onClearWinner).toHaveBeenCalled();
  });

  it("disables every button while busy", () => {
    render({ status: "active", winnerVariant: "a", steps: STEPS }, [change("p1", {})], { busy: true, onApproveChange: vi.fn(), onRejectChange: vi.fn(), onUndoVariant: vi.fn(), onClearWinner: vi.fn() });
    expect([...container.querySelectorAll("button")].every((b) => b.disabled)).toBe(true);
  });
});
