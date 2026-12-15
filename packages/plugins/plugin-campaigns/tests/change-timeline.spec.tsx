// @vitest-environment jsdom
/**
 * Stage 6, PR 4 (PAR-9259; plan PAR-9192 rev. 2, 5.4): the Results tab lists change rows oldest first with reason and numbers.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CampaignChange } from "../src/db.js";
import { ChangeTimeline, ChangeTimelineLoader, describeChange } from "../src/ui/change-timeline.js";
import { ResultsTab } from "../src/ui/results.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function change(id: string, over: Partial<CampaignChange>): CampaignChange {
  return { id, campaignId: "c1", kind: "pause", state: "applied", proposedBy: "agent:a1", decidedBy: "agent:a1", reason: null, evidence: null, detail: {}, createdAt: "2026-11-03T09:00:00.000Z", decidedAt: null, ...over };
}
const ROWS: CampaignChange[] = [
  change("c", { kind: "winner", createdAt: "2026-11-17T09:00:00.000Z", reason: "B kept", proposedBy: "user:peet", detail: { winner: "b", before: null }, evidence: { replyRate: { a: 0.026, b: 0.041 } } }),
  change("a", { kind: "b_version", createdAt: "2026-11-03T09:00:00.000Z", reason: "shorter subject", detail: { step: 2 } }),
  change("b", { kind: "mode", createdAt: "2026-11-10T09:00:00.000Z", proposedBy: "user:peet", detail: { from: "safe", to: "full" } }),
];

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); });
const text = () => container.textContent ?? "";

describe("change timeline", () => {
  it("describes rows with reason and numbers", () => {
    expect(describeChange(ROWS[1]!)).toBe("agent added a B version of step 2: shorter subject");
    expect(describeChange(ROWS[0]!)).toBe("a person declared version B the winner: B kept. Reply rate 4.1% against 2.6%");
    expect(describeChange(ROWS[2]!)).toBe("a person changed the agent mode from Safe to Auto");
    expect(describeChange(change("x", { proposedBy: "auto", reason: "Bounce rate doubled" }))).toBe("campaign paused (automatic pause): Bounce rate doubled");
  });

  it("describes a B version added while running, its undo and a cleared winner (Stage 5b, PAR-9253)", () => {
    expect(describeChange(change("u0", { kind: "b_version", state: "undone", detail: { step: 2, subject: "Two B" } }))).toBe("agent added a B version of step 2 (undone)");
    expect(describeChange(change("u1", { kind: "b_version", state: "undone", reason: "Replies fell", detail: { step: 2, undoes: "u0" } }))).toBe("agent undid the B version of step 2: new people get A again. Replies fell");
    expect(describeChange(change("w", { kind: "winner", proposedBy: "user:peet", detail: { winner: null, before: "b" } }))).toBe("a person cleared the winner (was version B)");
  });

  it("lists the rows oldest first", () => {
    act(() => root.render(createElement(ChangeTimeline, { changes: ROWS })));
    const items = [...container.querySelectorAll("li")].map((li) => li.textContent ?? "");
    expect(items).toHaveLength(3);
    expect(items[0]).toContain("3 Nov 2026");
    expect(items[0]).toContain("B version of step 2");
    expect(items[1]).toContain("10 Nov 2026");
    expect(items[2]).toContain("17 Nov 2026");
    expect(items[2]).toContain("4.1% against 2.6%");
  });

  it("says so with no changes, and copes with 30", () => {
    act(() => root.render(createElement(ChangeTimeline, { changes: [] })));
    expect(text()).toContain("No changes yet");
    const many = Array.from({ length: 30 }, (_, i) => change(`r${i}`, { createdAt: `2026-11-${String(i + 1).padStart(2, "0")}T09:00:00.000Z` }));
    act(() => root.render(createElement(ChangeTimeline, { changes: many })));
    expect(container.querySelectorAll("li")).toHaveLength(30);
  });

  it("the Results tab reads the changes and shows them; a failed read says so", async () => {
    const results = { totals: { sent: 0, delivered: 0, opens: 0, clicks: 0, replies: 0, unsubscribes: 0, complaints: 0, bounces: 0, failed: 0 }, steps: [], tracked: false, providerReports: false } as never;
    await act(async () => { root.render(createElement(ResultsTab, { results, draft: false, delivery: "email", loadChanges: async () => ({ changes: ROWS }) })); });
    expect(container.querySelectorAll("li")).toHaveLength(3);
    await act(async () => { root.render(createElement(ChangeTimelineLoader, { load: async () => { throw new Error("x"); } })); });
    expect(text()).toContain("could not be read");
  });
});
