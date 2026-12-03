// @vitest-environment jsdom
/** Browser chip (PAR-16247): labels, visibility, refusal, and the three open paths (accepted, not accepted, unavailable). */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccessRefused } from "@partnersinbiz/pib-plugin-ui";

const h = vi.hoisted(() => ({
  calls: [] as string[],
  task: (() => ({})) as () => unknown,
  drawers: [] as Array<Record<string, unknown>>,
}));

vi.mock("../src/ui/actions.js", () => {
  const fns = new Map<string, (p?: unknown) => Promise<unknown>>();
  const f = (key: string) => async () => { h.calls.push(key); return h.task(); };
  return { useCockpitAction: (key: string) => fns.get(key) ?? fns.set(key, f(key)).get(key)! };
});
vi.mock("../src/ui/browser-live-drawer.js", () => ({
  BrowserLiveDrawer: (p: Record<string, unknown>) => { h.drawers.push(p); return p.open ? createElement("div", { id: "drawer" }, `${String(p.mode)}:${String(p.identity)}`) : null; },
}));

const { BrowserLiveChipBody, chipView, LIVE_CHIP_POLL_MS, LIVE_TAB_ID } = await import("../src/ui/browser-live-chip.js");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const state = (over: Record<string, unknown> = {}) => ({ visible: true, setting: "takeover", sessions: [], waiting: [], lease: null, ...over }) as never;
const expired = { identity: "pib:meta", reason: "session_expired", at: null };
const handoff = { identity: "pib:ads", reason: "handoff_open", at: null };
let container: HTMLDivElement;
let root: Root;
const flush = async (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function mount() {
  act(() => root.render(createElement(BrowserLiveChipBody, { context: { companyId: "c1", entityId: "i1", entityType: "issue" } as never })));
  await flush();
  await flush();
}
const chip = () => container.querySelector("button");
const drawerText = () => container.querySelector("#drawer")?.textContent ?? null;
let opens: Array<Record<string, unknown>>;
function listen(accept: boolean) {
  const on = (e: Event) => { const d = (e as CustomEvent).detail; opens.push({ ...d }); if (accept) d.accepted = true; };
  window.addEventListener("paperclip:task-side-panel:open", on);
  return () => window.removeEventListener("paperclip:task-side-panel:open", on);
}
const result = (outcome: string, tabId = LIVE_TAB_ID) => act(async () => { window.dispatchEvent(new CustomEvent("paperclip:task-side-panel:result", { detail: { tabId, outcome } })); });

beforeEach(() => {
  vi.useFakeTimers();
  h.calls.length = 0;
  h.drawers.length = 0;
  opens = [];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers(); });

describe("chipView (pure)", () => {
  it("picks the three labels", () => {
    expect(chipView(state({ waiting: [handoff, expired] }))).toMatchObject({ label: "Login needed (pib:meta) - Take over browser", mode: "control" });
    expect(chipView(state({ waiting: [handoff] }))?.label).toBe("Waiting for browser take-over (pib:ads)");
    expect(chipView(state({ sessions: [{ agentId: "a", identity: "pib:x" }] }))).toMatchObject({ label: "Watch live", mode: "view" });
  });
  it("is null when not visible, off or empty; view-only setting never asks for control", () => {
    expect(chipView(null)).toBeNull();
    expect(chipView(state({ visible: false, waiting: [expired] }))).toBeNull();
    expect(chipView(state({ setting: "off", waiting: [expired] }))).toBeNull();
    expect(chipView(state())).toBeNull();
    expect(chipView(state({ setting: "view", waiting: [expired] }))?.mode).toBe("view");
  });
});

describe("the chip", () => {
  it("renders only when visible", async () => {
    h.task = () => state({ visible: false, waiting: [expired] });
    await mount();
    expect(chip()).toBeNull();
    h.task = () => state({ waiting: [expired] });
    await flush(LIVE_CHIP_POLL_MS);
    expect(chip()?.textContent).toBe("Login needed (pib:meta) - Take over browser");
  });

  it("accepted: opens the tab and not the drawer; unavailable then opens the drawer once", async () => {
    h.task = () => state({ waiting: [expired] });
    await mount();
    const off = listen(true);
    await act(async () => { chip()!.click(); });
    expect(opens).toEqual([{ tabId: LIVE_TAB_ID, accepted: false }]);
    expect(drawerText()).toBeNull();
    await result("unavailable", "plugin-tab:other:tab");
    expect(drawerText()).toBeNull();
    await result("unavailable");
    expect(drawerText()).toBe("control:pib:meta");
    off();
  });

  it("accepted and opened: no drawer, ever", async () => {
    h.task = () => state({ waiting: [expired] });
    await mount();
    const off = listen(true);
    await act(async () => { chip()!.click(); });
    await result("opened");
    await result("unavailable");
    expect(drawerText()).toBeNull();
    off();
  });

  it("not accepted: the drawer opens at once, with view for a session", async () => {
    h.task = () => state({ sessions: [{ agentId: "a", identity: "pib:x" }] });
    await mount();
    const off = listen(false);
    await act(async () => { chip()!.click(); });
    expect(drawerText()).toBe("view:pib:x");
    await result("unavailable");
    expect(h.drawers.filter((d) => d.open === true).length).toBeGreaterThan(0);
    off();
  });

  it("a refused caller sees nothing and polling stops", async () => {
    h.task = () => { throw new AccessRefused("no"); };
    await mount();
    expect(chip()).toBeNull();
    const n = h.calls.length;
    await flush(LIVE_CHIP_POLL_MS * 3);
    expect(h.calls.length).toBe(n);
  });

  it("polls every 5 s while visible", async () => {
    h.task = () => state();
    await mount();
    const n = h.calls.length;
    await flush(LIVE_CHIP_POLL_MS);
    expect(h.calls.length).toBe(n + 1);
  });
});
