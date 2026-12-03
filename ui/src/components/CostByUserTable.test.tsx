// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CostByUser, CostByUserReport } from "@paperclipai/shared";
import { CostByUserTable, NOTIONAL_TOOLTIP } from "./CostByUserTable";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function row(over: Partial<CostByUser>): CostByUser {
  return {
    userId: "u", userName: "User", userImage: null, eventCount: 1, estimatedEventCount: 0, unpricedEventCount: 0,
    costCents: 0, costCentsExact: "0", inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, runCount: 1,
    notionalCents: 0, notionalUnpricedRunCount: 0, externalCostCents: 0, externalEstimatedCents: 0, externalByBiller: [],
    totalBilledCents: 0, shareOfBilledPct: 0, shareOfTokensPct: 0, prevPeriodBilledCents: null, ...over,
  };
}

const report: CostByUserReport = {
  activeUserCount: 3,
  rows: [
    row({ userId: "a", userName: "Alice", runCount: 5, costCents: 1000, totalBilledCents: 1000, notionalCents: 90000, notionalUnpricedRunCount: 2, shareOfBilledPct: 50, prevPeriodBilledCents: 500 }),
    row({ userId: "b", userName: "Bob", runCount: 50, costCents: 500, externalCostCents: 500, externalByBiller: [{ biller: "higgsfield", netCents: 300, estimated: true }, { biller: "twilio", netCents: 200, estimated: false }], externalEstimatedCents: 300, totalBilledCents: 1000, shareOfBilledPct: 50, prevPeriodBilledCents: 2000 }),
    row({ userId: "c", userName: "Carol", runCount: 1, totalBilledCents: 0, eventCount: 0 }),
    row({ userId: null, userName: null, runCount: 9, costCents: 2000, totalBilledCents: 2000 }),
  ],
  team: { avgBilledCents: 800, medianBilledCents: 1000, avgNotionalCents: 30000, companyTotalBilledCents: 4000, companyTotalNotionalCents: 90000, notionalUnpricedRunCount: 2 },
};

describe("CostByUserTable", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
  afterEach(() => { act(() => root.unmount()); container.remove(); });

  const names = () => [...container.querySelectorAll("tbody tr th[scope=row]")].map(el => (el.textContent ?? "").replace(/^[A-Z]{2}(?=[A-Z][a-z])/, "").trim());
  const click = (label: string) => act(() => {
    [...container.querySelectorAll("thead button")].find(b => b.textContent?.startsWith(label))!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });

  it("shows the team strip and keeps notional out of billed totals", async () => {
    await act(async () => root.render(<CostByUserTable report={report} />));
    const strip = container.querySelector("[data-testid=by-user-summary]")!.textContent!;
    expect(strip).toContain("Top spender");
    expect(strip).toContain("Team avg billed$8.00");
    expect(strip).toContain("Median $10.00");
    expect(strip).toContain("Total billed$40.00");
    expect(strip).toContain("Total flat-plan (notional)$900.00");
    expect(strip).toContain("2 runs without a list price");
    const aliceTotal = container.querySelector("tbody tr:first-child td[data-col=total]")!.textContent;
    expect(aliceTotal).toBe("$10.00");
    expect(container.querySelector("tbody tr:first-child td[data-col=notional]")!.textContent).toContain("$900.00");
  });

  it("labels flat-plan with a tooltip and the unpriced count", async () => {
    await act(async () => root.render(<CostByUserTable report={report} />));
    expect(container.querySelector("th[title]")?.getAttribute("title")).toBe(NOTIONAL_TOOLTIP);
    expect(container.querySelector("td[data-col=notional]")!.textContent).toContain("2 runs without a list price");
  });

  it("sorts by column, toggles direction and keeps Unattributed last", async () => {
    await act(async () => root.render(<CostByUserTable report={report} />));
    click("Runs");
    expect(names()).toEqual(["Bob", "Alice", "Carol", "Unattributed"]);
    click("Runs");
    expect(names()).toEqual(["Carol", "Alice", "Bob", "Unattributed"]);
    click("User");
    expect(names()).toEqual(["Alice", "Bob", "Carol", "Unattributed"]);
    click("Flat-plan");
    expect(names()[0]).toBe("Alice");
    expect(container.querySelector("th[aria-sort=descending]")?.textContent).toContain("Flat-plan");
  });

  it("shows Studio & plugin breakdown by biller, share, vs team avg and vs prior", async () => {
    await act(async () => root.render(<CostByUserTable report={report} />));
    const bob = [...container.querySelectorAll("tbody tr")].find(r => r.textContent?.includes("Bob"))!;
    expect(bob.querySelector("td[data-col=external]")!.textContent).toContain("higgsfield $3.00 est.");
    expect(bob.querySelector("td[data-col=external]")!.textContent).toContain("twilio $2.00");
    expect(bob.querySelector("[data-col=share]")!.textContent).toBe("50% share");
    expect(bob.querySelector("[data-col=vs-avg]")!.textContent).toBe("+$2.00 vs avg");
    expect(bob.querySelector("[data-col=vs-prior]")!.textContent).toBe("−$10.00 vs prior");
    const segs = [...bob.querySelectorAll("[data-segment]")].map(s => (s as HTMLElement).style.width);
    expect(segs).toEqual(["50%", "30%", "20%"]);
  });

  it("keeps the Unattributed row and its note, with empty external columns", async () => {
    await act(async () => root.render(<CostByUserTable report={report} />));
    expect(names().at(-1)).toBe("Unattributed");
    expect(container.textContent).toContain("Unattributed costs have no recorded user");
    const carol = [...container.querySelectorAll("tbody tr")].find(r => r.textContent?.includes("Carol"))!;
    expect(carol.querySelector("td[data-col=external]")!.textContent).toBe("—");
  });
});
