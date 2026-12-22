// @vitest-environment jsdom
/**
 * W2-19 (PAR-21570): the lead sourcing panel. Read only without rights, the age of each terms check, unread parts with no
 * controls, and each control calling Prospecting's person-only action with the limits in force.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LeadSourcingPanel, toCents, type LeadSourcingView } from "../src/ui/lead-sourcing.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const source = { sourceKey: "native:site", status: "limited", globalStatus: "limited", allowed: true, reason: "", minIntervalMs: 5000, maxPages: 3, mayStoreFields: ["name"], termsCheckedOn: "2026-12-01", termsAgeDays: 21 } as const;
const VIEW: LeadSourcingView = {
  canEdit: true,
  canSetCap: true,
  termsMaxAgeDays: 90,
  maxNoticeDays: 30,
  policies: { ok: true, value: [{ ...source, mayStoreFields: ["name"] }] },
  nativeDiscovery: { ok: true, value: "off" },
  noticeWindowDays: { ok: true, value: 30 },
  vendors: { ok: true, value: [{ adapterKey: "provider:x", name: "Vendor X", installed: true, enabled: false, capCents: 0 }] },
  spend: { ok: true, value: { capCents: 95_000, spentCents: 3_000 } },
};

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); vi.stubGlobal("confirm", () => true); });
afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
const text = () => container.textContent ?? "";
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const click = async (label: string) => {
  const button = [...container.querySelectorAll("button")].find((b) => b.textContent === label)!;
  await act(async () => { button.click(); });
  await flush();
};
const mount = async (view: LeadSourcingView, answer: unknown = { ok: true }) => {
  const run = vi.fn(async (action: string, _params: Record<string, unknown>) => (action === "prospecting.settings-view" ? view : answer));
  act(() => root.render(createElement(LeadSourcingPanel, { run })));
  await flush();
  return run;
};

describe("lead sourcing panel", () => {
  it("shows the counter's total and cap and the age of the terms check", async () => {
    await mount(VIEW);
    expect(text()).toMatch(/R30[.,]00 used of a R950[.,]00 cap/);
    expect(text()).toContain("Terms checked 21 days ago");
  });

  it("a source whose terms lapsed reads as refused, not allowed", async () => {
    await mount({ ...VIEW, policies: { ok: true, value: [{ ...source, mayStoreFields: [], status: "allowed", allowed: false, termsAgeDays: 400, reason: "A person must check them again." }] }, canEdit: false });
    expect(text()).toContain("Refused now");
    expect(text()).not.toContain("Allowed");
  });

  it("without rights there are no controls", async () => {
    await mount({ ...VIEW, canEdit: false, canSetCap: false });
    expect(text()).toContain("Read only");
    expect(container.querySelectorAll("input, select")).toHaveLength(0);
    for (const b of container.querySelectorAll("button")) expect((b as HTMLButtonElement).disabled).toBe(true);
  });

  it("an admin who is not the owner cannot set the cap", async () => {
    await mount({ ...VIEW, canSetCap: false });
    expect(container.querySelector('input[aria-label="New spend cap in rand"]')).toBeNull();
  });

  it("an unread part shows its error and no controls; a failed load shows no panel values", async () => {
    const no = { ok: false as const, error: "This could not be read just now. Reload the page." };
    await mount({ ...VIEW, spend: no, policies: no, nativeDiscovery: no, vendors: no, noticeWindowDays: no });
    expect(text()).toContain("could not be read");
    expect(text()).not.toContain("cap.");
    expect(container.querySelectorAll("button, input, select")).toHaveLength(0);
    act(() => root.unmount());
    root = createRoot(container);
    act(() => root.render(createElement(LeadSourcingPanel, { run: async () => { throw new Error("refused by the guard"); } })));
    await flush();
    expect(text()).toContain("refused by the guard");
    expect(container.querySelectorAll("button")).toHaveLength(0);
  });

  it("each control calls its person-only action; a policy change keeps the limits in force", async () => {
    const run = await mount(VIEW);
    await click("Test data");
    expect(run).toHaveBeenCalledWith("prospecting.set-native-discovery", { mode: "fixtures" });
    await click("I checked the terms");
    expect(run).toHaveBeenCalledWith("prospecting.set-source-policy", { sourceKey: "native:site", status: "limited", minIntervalMs: 5000, maxPages: 3, mayStoreFields: ["name"], termsCheckedOn: new Date().toISOString().slice(0, 10) });
    await click("Turn on");
    expect(run).toHaveBeenCalledWith("prospecting.set-adapter-setting", { adapterKey: "provider:x", enabled: true });
    const options = [...container.querySelector('select[aria-label="Rule for native:site"]')!.querySelectorAll("option")].map((o) => o.value);
    expect(options).toEqual(["limited", "refused"]);
  });

  it("a refusal is shown, never read as saved", async () => {
    await mount(VIEW, { ok: false, error: "Only a signed-in person can do this." });
    await click("Live");
    expect(text()).toContain("Only a signed-in person can do this.");
    expect(text()).not.toContain("Native discovery is live");
  });

  it("keyed by company, a late answer for the old company is never shown", async () => {
    let answer: (v: LeadSourcingView) => void = () => undefined;
    act(() => root.render(createElement(LeadSourcingPanel, { key: "co-1", run: () => new Promise((r) => { answer = r; }) })));
    const late = answer;
    act(() => root.render(createElement(LeadSourcingPanel, { key: "co-2", run: async () => ({ ...VIEW, spend: { ok: true as const, value: { capCents: 200, spentCents: 100 } } }) })));
    await flush();
    await act(async () => { late(VIEW); });
    await flush();
    expect(text()).toMatch(/R1[.,]00 used of a R2[.,]00 cap/);
    expect(text()).not.toContain("950");
  });

  it("a refused save keeps what was typed and says why beside that control", async () => {
    await mount(VIEW, { ok: false, error: "Only the company owner can do this." });
    const input = (label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    const type = (label: string, value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(label), value);
      input(label).dispatchEvent(new Event("input", { bubbles: true }));
    });
    const forms = [
      { button: "Record a purchase", at: 0, fields: { "Source of the purchase": "native:cipc", "What was bought": "Extract", "Amount paid in rand": "450" } },
      { button: "Set cap", at: 0, fields: { "New spend cap in rand": "1200" } },
      { button: "Set cap", at: 1, fields: { "Cap per run for Vendor X in rand": "50" } },
    ];
    for (const form of forms) {
      for (const [label, value] of Object.entries(form.fields)) type(label, value);
      const button = [...container.querySelectorAll("button")].filter((b) => b.textContent === form.button)[form.at]!;
      await act(async () => { button.click(); });
      await flush();
      for (const [label, value] of Object.entries(form.fields)) expect(input(label).value).toBe(value);
      expect(button.parentElement!.nextElementSibling?.textContent).toBe("Only the company owner can do this.");
      expect(button.parentElement!.nextElementSibling?.getAttribute("role")).toBe("alert");
    }
  });

  it("a message scrolls into view once; the next save replaces it and never moves the page back to it", async () => {
    const scrolled: string[] = [];
    const proto = Element.prototype as { scrollIntoView?: unknown };
    const before = proto.scrollIntoView;
    proto.scrollIntoView = function (this: Element) { scrolled.push(this.textContent ?? ""); };
    try {
      const run = vi.fn(async (action: string, _params: Record<string, unknown>) =>
        action === "prospecting.settings-view" ? { ...VIEW } : action === "prospecting.set-adapter-setting" ? { ok: false, error: "Vendor refused." } : { ok: true });
      act(() => root.render(createElement(LeadSourcingPanel, { run })));
      await flush();
      await click("Turn on");
      expect(scrolled).toEqual(["Vendor refused."]);
      // A render of the panel while the message is still on screen.
      act(() => root.render(createElement(LeadSourcingPanel, { run })));
      expect(text()).toContain("Vendor refused.");
      expect(scrolled).toEqual(["Vendor refused."]);
      await click("Test data");
      expect(scrolled).toEqual(["Vendor refused.", "Native discovery is test data."]);
      expect(text()).not.toContain("Vendor refused.");
    } finally {
      proto.scrollIntoView = before;
    }
  });

  it("reads rand as whole cents", () => {
    expect([toCents("950"), toCents("R30,5"), toCents("-1"), toCents("1.999"), toCents("")]).toEqual([95_000, 3_050, null, null, null]);
  });
});
