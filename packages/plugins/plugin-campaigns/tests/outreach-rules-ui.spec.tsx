// @vitest-environment jsdom
/**
 * W1-10 (PAR-20834): the rules editor shows controls to the owner only, says a looser choice waits for a card, and
 * shows an unreadable gate as unknown.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RulesView } from "../src/outreach-editor.js";
import { OutreachRulesEditor } from "../src/ui/outreach-rules.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VIEW: RulesView = {
  canEdit: true,
  gate: "warn",
  countries: [
    { country: "DE", defaultRegime: "blocked", override: null, effective: "blocked", hardBlocked: true },
    { country: "GB", defaultRegime: "corporate_only", override: "consent_required", effective: "consent_required", hardBlocked: false },
    { country: "ZA", defaultRegime: "consent_required", override: null, effective: "consent_required", hardBlocked: false },
  ],
  pending: [{ id: "oa_1", companyId: "c", actor: "u", change: { kind: "rule", country: "ZA", from: "consent_required", to: "opt_out" }, direction: "loosen", askRef: null, status: "pending", at: null }],
  recent: [],
};

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); });
const text = () => container.textContent ?? "";
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

describe("outreach rules editor", () => {
  it("owner: controls, DE always blocked, pending shown; a looser pick says it waits for a card", async () => {
    const change = vi.fn(async () => ({ status: "pending" as const, detail: "ZA: consent required to opt out waits for the owner's yes on a Cockpit card. Nothing changed yet." }));
    act(() => root.render(createElement(OutreachRulesEditor, { load: async () => VIEW, change })));
    await flush();
    expect(text()).toContain("A looser one waits for your yes");
    expect(text()).toContain("always blocked");
    expect(container.querySelector('select[aria-label="Rule for DE"]')).toBeNull();
    expect(text()).toContain("Waiting for the owner's yes (1)");
    const za = container.querySelector('select[aria-label="Rule for ZA"]') as HTMLSelectElement;
    await act(async () => { za.value = "opt_out"; za.dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
    expect(change).toHaveBeenCalledWith({ country: "ZA", regime: "opt_out" });
    expect(text()).toContain("A card is waiting in the Cockpit.");
  });

  it("not the owner: no controls; an unreadable gate is unknown", async () => {
    act(() => root.render(createElement(OutreachRulesEditor, { load: async () => ({ ...VIEW, canEdit: false, gate: null }), change: vi.fn() })));
    await flush();
    expect(text()).toContain("Only the company owner changes these rules.");
    expect(text()).toContain("unknown");
    expect(container.querySelectorAll("select")).toHaveLength(0);
    for (const b of container.querySelectorAll("button")) expect((b as HTMLButtonElement).disabled).toBe(true);
  });
});
