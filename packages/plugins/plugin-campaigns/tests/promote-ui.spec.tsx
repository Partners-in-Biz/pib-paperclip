// @vitest-environment jsdom
/**
 * W1-22 (PAR-20840; S4, B1): the page side of promotion. The page sends the CRM import in the person's session, asks
 * again until the CRM's copy confirms it (reconcile), re-sends what is still pending, and stops when a round makes no
 * progress. The button shows only once the tranche is approved, and says nobody was enrolled.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CrmCall } from "../src/ui/add-people.js";
import { LeadsTab, promotionText, runPromotion, type LeadsApi, type PromoteApi, type PromoteOutcome } from "../src/ui/leads.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CALL: CrmCall = { plugin: "partnersinbiz.crm", action: "crm.import-contacts", params: { csv: "name,emails\nA,a@x.test" } };
const outcome = (over: Partial<PromoteOutcome>): PromoteOutcome => ({ tag: "outbound:icp1", icpName: "Dentists", total: 4, promoted: 0, droppedClients: 0, pendingTotal: 4, sending: 4, enrolled: 0, crm: CALL, ...over });
const noWait = async () => undefined;

/** A CRM whose copy confirms `perSend` contacts after each send; `pendingTotal` falls as it does. */
function fakeServer(total: number, perSend: number) {
  let confirmed = 0;
  let sent = 0;
  const promote = vi.fn(async () => {
    const pending = Math.max(0, total - confirmed);
    return outcome({ total, promoted: confirmed, pendingTotal: pending, sending: Math.min(pending, 500), crm: pending ? CALL : null });
  });
  const runCrm = vi.fn(async () => { sent += 1; confirmed = Math.min(total, confirmed + perSend); });
  return { api: { promote, runCrm } as PromoteApi, sends: () => sent };
}

describe("runPromotion (S4 reconcile on the page)", () => {
  it("sends, confirms and finishes: every lead promoted", async () => {
    const s = fakeServer(4, 4);
    const r = await runPromotion(s.api, noWait);
    expect(r).toMatchObject({ promoted: 4, pendingTotal: 0, crm: null });
    expect(s.sends()).toBe(1);
  });

  it("a send the CRM only half took (killed mid-batch) is sent again until all are confirmed; nothing is doubled by the page", async () => {
    const s = fakeServer(4, 2);
    const r = await runPromotion(s.api, noWait);
    expect(r).toMatchObject({ promoted: 4, pendingTotal: 0 });
    expect(s.sends()).toBe(2);
  });

  it("stops when a round makes no progress, and says what is left", async () => {
    const s = fakeServer(3, 0);
    const r = await runPromotion(s.api, noWait, 20, 2);
    expect(r).toMatchObject({ promoted: 0, pendingTotal: 3 });
    expect(s.sends()).toBe(1);
    expect(promotionText(r)).toMatch(/3 not confirmed by the CRM yet.*Nobody was enrolled and nothing was sent\./);
  });
});

describe("Add to the CRM on the Leads tab", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
  afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); });
  const settle = async () => { for (let i = 0; i < 3; i++) await act(async () => { for (let j = 0; j < 20; j++) await Promise.resolve(); }); };
  const leadsApi = (promotion?: PromoteApi): LeadsApi => ({
    list: vi.fn(async () => ({ ok: true, leads: [], nextCursor: null, counts: { scored: 0, accepted: 2, rejected: 0 }, icp: { id: "icp1", name: "Dentists", criteriaHash: "h" } })),
    reject: vi.fn(), accept: vi.fn(), promotion,
  }) as unknown as LeadsApi;

  it("is hidden before approval; after approval it adds the tranche and says nobody was enrolled", async () => {
    act(() => root.render(createElement(LeadsTab, { api: leadsApi() })));
    await settle();
    expect(container.textContent).not.toContain("Add to the CRM");
    const promote = vi.fn(async () => outcome({ total: 2, promoted: 1, droppedClients: 1, pendingTotal: 0, sending: 0, crm: null }));
    act(() => root.render(createElement(LeadsTab, { api: leadsApi({ promote, runCrm: vi.fn() }) })));
    await settle();
    const button = [...container.querySelectorAll("button")].find((b) => /Add to the CRM/.test(b.textContent ?? ""))!;
    await act(async () => { button.click(); });
    await settle();
    expect(promote).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("1 of 2 leads are in the CRM with the tag outbound:icp1. 1 left out: is or works at a client. Nobody was enrolled and nothing was sent.");
  });
});
