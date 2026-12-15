// @vitest-environment jsdom
/**
 * Stage 5b PR 4 (PAR-9255): the real CampaignDetail mounts the proposals / Undo / Clear winner panel and passes its
 * actions through, and the Emails tab labels a B version added while running or undone. Removing the mount or the
 * label branches in `ui/detail.tsx` must fail here.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CampaignChange } from "../src/db.js";
import { CampaignDetail, type CampaignDetailData, type DetailActions, type DetailStep, type DetailTab } from "../src/ui/detail.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = new Date("2026-12-15T09:00:00.000Z");
const PROPOSAL: CampaignChange = {
  id: "p1", campaignId: "c1", kind: "b_version", state: "proposed", proposedBy: "agent:a1", decidedBy: null, reason: "Shorter subject", evidence: null,
  detail: { step: 2, subject: "Quick question", body: "Hi there", awaiting: "person", approver: "person", clientYes: false }, createdAt: "2026-12-10T09:00:00.000Z", decidedAt: null,
};
const APPLIED: CampaignChange = { ...PROPOSAL, id: "ap", state: "applied", detail: { step: 3 }, createdAt: "2026-12-02T09:00:00.000Z" };

function data(status: string, steps: DetailStep[], changes: CampaignChange[] | null, winner: "a" | "b" | null = null): CampaignDetailData {
  return {
    campaign: { id: "c1", name: "Expo", description: "", status, audienceTags: ["expo"], audienceMode: "tags", approvalIssueId: null, approvalStatus: null, winnerVariant: winner, steps, stats: { enrolled: 4, running: 4, done: 0 } },
    approval: null, audience: null, enrolled: { total: 4, running: 4, done: 0, stopped: 0, sample: [] },
    next: { at: null, stepPosition: null, contacts: 0, waitingOnAgent: 0, sending: 0 } as never,
    changes,
  };
}
const STEPS: DetailStep[] = [
  { position: 1, delayDays: 0, subject: "Hello", body: "Hi", variant: "a" },
  { position: 2, delayDays: 2, subject: "Follow up", body: "Again", variant: "a" },
  { position: 2, delayDays: 0, subject: "Follow up, undone B", body: "Again B", variant: "b", liveFrom: "2026-12-01T09:00:00.000Z", retiredAt: "2026-12-04T09:00:00.000Z" },
  { position: 3, delayDays: 3, subject: "Last", body: "Last", variant: "a" },
  { position: 3, delayDays: 0, subject: "Last, live B", body: "Last B", variant: "b", liveFrom: "2026-12-02T09:00:00.000Z", retiredAt: null },
];
const actions = (over: Partial<DetailActions> = {}): DetailActions => ({
  busy: false, onRequestApproval() {}, onLaunch() {}, onAddStep() {}, onPause() {}, onResume() {}, onEnrollNew() {}, onComplete() {}, onAb() {}, onApprove() {}, onSendBack() {}, ...over,
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); });
const text = () => container.textContent ?? "";
const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLButtonElement | undefined;

function render(d: CampaignDetailData, a: DetailActions, initialTab: DetailTab = "summary") {
  act(() => root.render(createElement(CampaignDetail, { data: d, actions: a, linkFor: (href: string) => ({ href }), now: NOW, initialTab })));
}

describe("CampaignDetail mounts the proposals and undo panel", () => {
  it("shows a proposal, a live B version and the winner, and each button calls the page's action", () => {
    const onApproveChange = vi.fn();
    const onRejectChange = vi.fn();
    const onUndoVariant = vi.fn();
    const onClearWinner = vi.fn();
    render(data("active", STEPS, [PROPOSAL, APPLIED], "a"), actions({ onApproveChange, onRejectChange, onUndoVariant, onClearWinner }));
    expect(text()).toContain("An agent proposes a new version B of step 2");
    expect(text()).toContain("Version B of step 3 is live");
    expect(text()).toContain("An agent added it.");
    expect(text()).not.toContain("Version B of step 2 is live");
    expect(text()).toContain("Version A is the declared winner");
    act(() => button("Approve")!.click());
    expect(onApproveChange).toHaveBeenCalledWith("p1", {});
    act(() => button("Undo")!.click());
    expect(onUndoVariant).toHaveBeenCalledWith(3);
    act(() => button("Clear winner")!.click());
    expect(onClearWinner).toHaveBeenCalledTimes(1);
    act(() => button("Reject")!.click());
    const area = container.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "Too pushy");
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => button("Reject")!.click());
    expect(onRejectChange).toHaveBeenCalledWith("p1", "Too pushy");
  });

  it("draws no panel on a completed campaign, or with nothing to decide or undo", () => {
    render(data("completed", STEPS, [PROPOSAL], "a"), actions());
    expect(text()).not.toContain("An agent proposes");
    expect(button("Undo")).toBeUndefined();
    render(data("active", STEPS.filter((s) => s.variant !== "b"), []), actions());
    expect(container.querySelector("section[aria-label='Changes on this running campaign']")).toBeNull();
  });
});

describe("CampaignDetail Emails tab labels B versions", () => {
  it("names a B version added while running with its start, and an undone one", () => {
    render(data("active", [...STEPS, { position: 1, delayDays: 0, subject: "Draft B", body: "B", variant: "b" }], []), actions(), "emails");
    expect(text()).toContain("Version B (undone: people already on it finish on it)");
    expect(text()).toMatch(/Version B \(since [^)]+, for people enrolled from then\)/);
    expect(text()).toContain("Version B (A/B test)");
  });
});
