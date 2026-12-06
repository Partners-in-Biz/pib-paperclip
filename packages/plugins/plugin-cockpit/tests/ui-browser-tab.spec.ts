// @vitest-environment jsdom
/**
 * Task side panel → "Live browser" (PAR-16238 T3). Renders the real tab and the real live view with the actions and
 * noVNC stubbed: the five states, when control starts (only from a click, or state 3 with no screen attached), the
 * confirm's words, Done sent once by itself on `logged_in`, and that leaving the tab sends neither Stop nor Done.
 * `browser.live.task` answers in T2's shape (plan rev 3, "One state function").
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccessRefused } from "@partnersinbiz/pib-plugin-ui";
import type { TaskBrowserState as WorkerTaskBrowserState } from "../src/browser-live.js";

const h = vi.hoisted(() => ({
  calls: [] as Array<{ key: string; params: Record<string, unknown> }>,
  answers: {} as Record<string, (params: Record<string, unknown>) => unknown>,
  screens: [] as Array<{ url: string; disconnected: boolean; viewOnly: boolean }>,
}));

// Stable functions per key, as the host's hook returns.
vi.mock("../src/ui/actions.js", () => {
  const fns = new Map<string, (params?: Record<string, unknown>) => Promise<unknown>>();
  const actionFor = (key: string) => async (params: Record<string, unknown> = {}) => {
    h.calls.push({ key, params });
    const answer = h.answers[key];
    return answer ? answer(params) : new Promise(() => {});
  };
  return {
    useCockpitAction: (key: string) => fns.get(key) ?? fns.set(key, actionFor(key)).get(key)!,
    useAccessMe: () => async () => ({ mode: "enforce", open: true, permissions: [] }),
  };
});

vi.mock("@novnc/novnc", () => ({
  default: class FakeRfb {
    private readonly rec: { url: string; disconnected: boolean; viewOnly: boolean };
    scaleViewport = false;
    background = "";
    constructor(_el: HTMLElement, url: string) {
      this.rec = { url, disconnected: false, viewOnly: false };
      h.screens.push(this.rec);
    }
    set viewOnly(v: boolean) { this.rec.viewOnly = v; }
    get viewOnly() { return this.rec.viewOnly; }
    addEventListener() {}
    focus() {}
    disconnect() { this.rec.disconnected = true; }
  },
}));

const { BrowserLiveTabBody, parseTaskBrowserState, tabView, TAKEOVER_CONFIRM, LIVE_TAB_POLL_MS } = await import("../src/ui/browser-live-tab.js");
const { BrowserLiveDrawer } = await import("../src/ui/browser-live-drawer.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY = "11111111-1111-4111-8111-111111111111";
const ISSUE = "22222222-2222-4222-8222-222222222222";
let container: HTMLDivElement;
let root: Root;

const state = (over: Record<string, unknown> = {}) => ({ visible: true, setting: "takeover", sessions: [], waiting: [], lease: null, ...over });
const lease = (identity: string, over: Record<string, unknown> = {}) => ({ identity, state: "live", mine: true, controlConnected: false, secondsLeft: 900, reason: null, ...over });

function answer(task: Record<string, unknown>, tasks: Array<{ identifier: string; title: string }> = [{ identifier: "PAR-77", title: "Post the ad" }]) {
  h.answers["browser.live.task"] = () => task;
  h.answers["browser.takeover.waiting"] = () => ({ tasks });
  h.answers["browser.live.ticket"] = () => ({ ticket: "t" });
  h.answers["browser.live.status"] = () => ({ status: { lease: null } });
  h.answers["browser.takeover.done"] = (p) => ({ ok: true, message: `The login for ${String(p.identity)} works. Woke PAR-77.` });
  h.answers["browser.takeover.stop"] = (p) => ({ ok: true, message: `Take-over for ${String(p.identity)} stopped. Nothing was woken.` });
}

const flush = async (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function mount() {
  act(() => root.render(createElement(BrowserLiveTabBody, { context: { companyId: COMPANY, entityId: ISSUE, entityType: "issue" } as never })));
  await flush();
  await flush();
}
const text = () => container.textContent ?? "";
const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label) ?? null;
async function click(label: string) {
  const b = button(label);
  expect(b, label).not.toBeNull();
  await act(async () => { b!.click(); });
  await flush();
  await flush();
}
const ofKey = (key: string) => h.calls.filter((c) => c.key === key);
const tickets = () => ofKey("browser.live.ticket").map((c) => c.params);

beforeEach(() => {
  vi.useFakeTimers();
  h.calls.length = 0;
  h.screens.length = 0;
  for (const k of Object.keys(h.answers)) delete h.answers[k];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe("the answer and the state it picks (pure)", () => {
  it("reads T2's shape and drops anything malformed", () => {
    expect(parseTaskBrowserState(null)).toEqual({ visible: false, setting: "off", sessions: [], waiting: [], lease: null });
    const s = parseTaskBrowserState({ visible: true, setting: "view", sessions: [{ agentId: "a", identity: "pib:x" }, 3], waiting: [{ identity: "pib:y", reason: "session_expired", at: "t" }, { reason: "x" }], lease: { identity: "pib:z", state: "live", mine: true, controlConnected: true, secondsLeft: 12.7, userId: "u-1" } });
    expect(s).toEqual({ visible: true, setting: "view", sessions: [{ agentId: "a", identity: "pib:x" }], waiting: [{ identity: "pib:y", reason: "session_expired", at: "t" }], lease: { identity: "pib:z", state: "live", mine: true, controlConnected: true, secondsLeft: 12, reason: null } });
    expect(JSON.stringify(s)).not.toContain("u-1");
  });

  it("reads the worker's own TaskBrowserState (T2), null fields included", () => {
    // Typed as the worker's answer: a change to T2's shape fails typecheck or this test.
    const fromWorker: WorkerTaskBrowserState = {
      visible: true,
      setting: "takeover",
      sessions: [{ agentId: "a", identity: "pib:x" }],
      waiting: [{ identity: "pib:y", reason: null, at: null }],
      lease: { identity: "pib:y", state: "ended", mine: true, controlConnected: false, secondsLeft: null, reason: "logged_in" },
    };
    const s = parseTaskBrowserState(fromWorker);
    expect(s).toEqual({ visible: true, setting: "takeover", sessions: [{ agentId: "a", identity: "pib:x" }], waiting: [{ identity: "pib:y", reason: "", at: null }], lease: { identity: "pib:y", state: "ended", mine: true, controlConnected: false, secondsLeft: 0, reason: "logged_in" } });
    expect(tabView(s)).toEqual({ kind: "confirm", identity: "pib:y", reason: "logged_in" });
  });

  it("orders my lease, someone else's live lease, waiting rows, then a session", () => {
    const s = (over: Record<string, unknown>) => tabView(parseTaskBrowserState(state(over)));
    expect(s({ visible: false, sessions: [{ agentId: "a", identity: "pib:x" }] })).toEqual({ kind: "nothing" });
    expect(s({ setting: "off", sessions: [{ agentId: "a", identity: "pib:x" }] })).toEqual({ kind: "nothing" });
    expect(s({ sessions: [{ agentId: "a", identity: "pib:x" }] })).toEqual({ kind: "session", identity: "pib:x" });
    expect(s({ sessions: [{ agentId: "a", identity: "pib:x" }], waiting: [{ identity: "pib:y", reason: "handoff_open" }, { identity: "pib:z", reason: "session_expired" }] })).toEqual({ kind: "login", rows: [{ identity: "pib:z", reason: "session_expired" }, { identity: "pib:y", reason: "handoff_open" }] });
    expect(s({ waiting: [{ identity: "pib:y", reason: "session_expired" }], lease: lease("pib:y") })).toEqual({ kind: "reattach", identity: "pib:y" });
    expect(s({ lease: lease("pib:y", { controlConnected: true }) })).toEqual({ kind: "elsewhere", identity: "pib:y" });
    expect(s({ lease: lease("pib:y", { state: "ended", reason: "logged_in" }) })).toEqual({ kind: "confirm", identity: "pib:y", reason: "logged_in" });
    expect(s({ waiting: [{ identity: "pib:y", reason: "session_expired" }], lease: lease("pib:o", { mine: false }) })).toEqual({ kind: "other", identity: "pib:o" });
    // Someone else's unconfirmed end blocks nothing here.
    expect(s({ waiting: [{ identity: "pib:y", reason: "session_expired" }], lease: lease("pib:o", { mine: false, state: "ended", reason: "time_limit" }) })).toEqual({ kind: "login", rows: [{ identity: "pib:y", reason: "session_expired" }] });
  });
});

describe("Live browser tab", () => {
  it("polls browser.live.task for this task every 5 s while shown", async () => {
    answer(state());
    await mount();
    expect(ofKey("browser.live.task")).toEqual([{ key: "browser.live.task", params: { issueId: ISSUE } }]);
    expect(text()).toContain("No live browser for this task right now.");
    await flush(LIVE_TAB_POLL_MS);
    expect(ofKey("browser.live.task")).toHaveLength(2);
  });

  it("state 1: Login needed per identity with the tasks Done wakes; Take over browser starts control only on a click", async () => {
    answer(state({ waiting: [{ identity: "client:ca:google", reason: "session_expired", at: null }, { identity: "pib:meta", reason: "session_expired", at: null }] }));
    await mount();
    expect(text()).toContain("Login needed: client:ca:google");
    expect(text()).toContain("Login needed: pib:meta");
    expect(text()).toContain("Done wakes:");
    expect(text()).toContain("PAR-77");
    expect(container.querySelectorAll("button")).toHaveLength(2);
    expect(tickets()).toEqual([]);
    await click("Take over browser");
    expect(tickets()).toEqual([{ mode: "control", identity: "client:ca:google" }]);
    expect(text()).toContain("Your typing and clicks go to the server browser.");
    expect(button("Stop")).not.toBeNull();
  });

  it("state 1 at setting view: says take over is off, no button", async () => {
    answer(state({ setting: "view", waiting: [{ identity: "pib:meta", reason: "session_expired", at: null }] }));
    await mount();
    expect(text()).toContain("Take over is off in Cockpit settings.");
    expect(button("Take over browser")).toBeNull();
  });

  it("state 2: the view stream starts; Take over asks first, naming every agent's browser and the tasks Done wakes", async () => {
    answer(state({ sessions: [{ agentId: "agent-1", identity: "pib:meta" }] }));
    await mount();
    expect(tickets()).toEqual([{ mode: "view", identity: "pib:meta" }]);
    expect(h.screens.at(-1)?.viewOnly).toBe(true);
    await click("Take over");
    expect(text()).toContain(TAKEOVER_CONFIRM);
    expect(TAKEOVER_CONFIRM).toContain("pauses every agent's browser on this server");
    expect(text()).toContain("Done wakes:");
    expect(text()).toContain("PAR-77 Post the ad");
    expect(tickets()).toHaveLength(1);
    await click("Cancel");
    expect(tickets()).toHaveLength(1);
    await click("Take over");
    await click("Take over"); // the confirm's button
    expect(tickets().at(-1)).toEqual({ mode: "control", identity: "pib:meta" });
    expect(h.screens.at(-1)?.viewOnly).toBe(false);
  });

  it("state 3 with no screen attached re-attaches in control by itself", async () => {
    answer(state({ lease: lease("pib:reattach") }));
    await mount();
    expect(tickets()).toEqual([{ mode: "control", identity: "pib:reattach" }]);
  });

  it("state 3 with a screen attached elsewhere waits for Continue here", async () => {
    answer(state({ lease: lease("pib:elsewhere", { controlConnected: true }) }));
    await mount();
    expect(text()).toContain("You are taking over pib:elsewhere in another window.");
    await flush(LIVE_TAB_POLL_MS * 2);
    expect(tickets()).toEqual([]);
    await click("Continue here");
    expect(tickets()).toEqual([{ mode: "control", identity: "pib:elsewhere" }]);
  });

  it("state 3: Close in this tab does not re-attach by itself; Continue here does", async () => {
    answer(state({ lease: lease("pib:closed") }));
    await mount();
    await click("Close");
    await flush(LIVE_TAB_POLL_MS * 2);
    expect(tickets()).toHaveLength(1);
    expect(text()).toContain("The screen is closed here.");
    expect(ofKey("browser.takeover.stop")).toEqual([]);
    await click("Continue here");
    expect(tickets()).toHaveLength(2);
  });

  it("state 4: logged_in sends Done once by itself, across polls and a remount", async () => {
    answer(state({ lease: lease("pib:auto", { state: "ended", reason: "logged_in" }) }));
    await mount();
    expect(ofKey("browser.takeover.done").map((c) => c.params)).toEqual([{ identity: "pib:auto" }]);
    expect(text()).toContain("The login for pib:auto works.");
    await flush(LIVE_TAB_POLL_MS * 3);
    act(() => root.unmount());
    root = createRoot(container);
    await mount();
    await flush(LIVE_TAB_POLL_MS);
    expect(ofKey("browser.takeover.done")).toHaveLength(1);
    expect(tickets()).toEqual([]);
  });

  it("state 4 for another reason waits for the Done button", async () => {
    answer(state({ lease: lease("pib:manual", { state: "ended", reason: "time_limit" }) }));
    await mount();
    expect(text()).toContain("Press Done to check the login for pib:manual");
    expect(text()).toContain("the 20 minutes ran out");
    await flush(LIVE_TAB_POLL_MS);
    expect(ofKey("browser.takeover.done")).toEqual([]);
    await click("Done - resume agent");
    expect(ofKey("browser.takeover.done")).toHaveLength(1);
  });

  it("state 4: a Done that throws leaves the button working, and a second click sends Done", async () => {
    answer(state({ lease: lease("pib:retry", { state: "ended", reason: "logged_in" }) }));
    let fail = true;
    h.answers["browser.takeover.done"] = (p) => {
      if (fail) { fail = false; throw new Error("Network down"); }
      return { ok: true, message: `The login for ${String(p.identity)} works.` };
    };
    await mount();
    // The automatic Done went out once and threw.
    expect(ofKey("browser.takeover.done")).toHaveLength(1);
    expect(text()).toContain("Network down");
    const b = button("Done - resume agent");
    expect(b?.disabled).toBe(false);
    await flush(LIVE_TAB_POLL_MS);
    expect(ofKey("browser.takeover.done")).toHaveLength(1);
    await click("Done - resume agent");
    expect(ofKey("browser.takeover.done")).toHaveLength(2);
    expect(text()).toContain("The login for pib:retry works.");
  });

  it("state 4: after an automatic Done that throws, coming back to the tab sends it again", async () => {
    answer(state({ lease: lease("pib:back", { state: "ended", reason: "logged_in" }) }));
    let fail = true;
    h.answers["browser.takeover.done"] = (p) => {
      if (fail) { fail = false; throw new Error("Network down"); }
      return { ok: true, message: `The login for ${String(p.identity)} works.` };
    };
    await mount();
    expect(ofKey("browser.takeover.done")).toHaveLength(1);
    act(() => root.unmount());
    root = createRoot(container);
    await mount();
    expect(ofKey("browser.takeover.done")).toHaveLength(2);
    expect(text()).toContain("The login for pib:back works.");
  });

  it("a Done that throws in the control screen does not hold back the tab's automatic Done", async () => {
    let task: Record<string, unknown> = state({ lease: lease("pib:screen") });
    answer(task);
    h.answers["browser.live.task"] = () => task;
    let fail = true;
    h.answers["browser.takeover.done"] = (p) => {
      if (fail) { fail = false; throw new Error("Network down"); }
      return { ok: true, message: `The login for ${String(p.identity)} works.` };
    };
    await mount();
    await click("Done - resume agent");
    expect(ofKey("browser.takeover.done")).toHaveLength(1);
    await click("Close");
    // The person logged in after all; the daemon ended the lease on it.
    task = state({ lease: lease("pib:screen", { state: "ended", reason: "logged_in" }) });
    await flush(LIVE_TAB_POLL_MS);
    await flush();
    expect(ofKey("browser.takeover.done")).toHaveLength(2);
  });

  it("state 5: someone else's take-over, no button", async () => {
    answer(state({ waiting: [{ identity: "pib:meta", reason: "session_expired", at: null }], lease: lease("pib:other", { mine: false }) }));
    await mount();
    expect(text()).toContain("Someone is taking over pib:other right now.");
    expect(container.querySelectorAll("button")).toHaveLength(0);
  });

  it("leaving the tab (unmount) detaches only: no Stop, no Done", async () => {
    answer(state({ lease: lease("pib:leave") }));
    await mount();
    expect(h.screens).toHaveLength(1);
    act(() => root.unmount());
    root = createRoot(container);
    expect(h.screens[0]!.disconnected).toBe(true);
    await flush(LIVE_TAB_POLL_MS * 2);
    expect(ofKey("browser.takeover.stop")).toEqual([]);
    expect(ofKey("browser.takeover.done")).toEqual([]);
  });

  it("a refusal shows one line and stops polling", async () => {
    answer(state());
    h.answers["browser.live.task"] = () => { throw new AccessRefused("Only owners or admins."); };
    await mount();
    expect(text()).toContain("Only the owner or an admin of the owner company can see the live browser.");
    await flush(LIVE_TAB_POLL_MS * 3);
    expect(ofKey("browser.live.task")).toHaveLength(1);
  });

  it("the panel content never sets a width wider than the panel", async () => {
    answer(state({ sessions: [{ agentId: "a", identity: "client:" + "x".repeat(90) }] }));
    await mount();
    const outer = container.firstElementChild as HTMLElement;
    expect(outer.style.overflowX).toBe("hidden");
    // The host's full-bleed body is overflow hidden: the tab scrolls itself.
    expect(outer.style.overflowY).toBe("auto");
    expect(outer.style.height).toBe("100%");
    expect(outer.style.minWidth).toBe("0px");
    const screen = container.querySelector('[aria-label="Server browser screen"]') as HTMLElement;
    expect(screen.style.width).toBe("100%");
  });

  it("idle state: offers Watch live and configured browser logins with Take over browser", async () => {
    answer(state());
    h.answers["browser.status"] = () => ({
      state: "read",
      live: "takeover",
      checkedAt: "2026-12-06T10:00:00.000Z",
      stale: false,
      identities: [
        { identity: "pib:paperclip", ok: true, reason: null },
        { identity: "pib:paperclip-qa", ok: false, reason: "session_expired" },
      ],
    });
    await mount();
    expect(text()).toContain("Browser logins");
    expect(text()).toContain("pib:paperclip");
    expect(text()).toContain("pib:paperclip-qa");
    expect(text()).toContain("Working");
    expect(text()).toContain("Expired");
    expect(tickets()).toEqual([]);

    // Watch live opens a view-only screen right in the tab.
    await click("Watch live");
    expect(tickets()).toEqual([{ mode: "view" }]);
    expect(h.screens).toHaveLength(1);
    expect(h.screens[0]!.viewOnly).toBe(true);
    await click("Close");

    // Take over browser opens a control screen for the chosen identity.
    const takeOvers = [...container.querySelectorAll("button")].filter((b) => b.textContent === "Take over browser");
    expect(takeOvers).toHaveLength(2);
    await act(async () => { takeOvers[1]!.click(); });
    await flush();
    await flush();
    expect(tickets().at(-1)).toEqual({ mode: "control", identity: "pib:paperclip-qa" });
    expect(h.screens.at(-1)!.viewOnly).toBe(false);
  });

  it("idle state at view setting: offers Watch live without Take over browser buttons", async () => {
    answer(state({ setting: "view" }));
    h.answers["browser.status"] = () => ({
      state: "read",
      live: "view",
      checkedAt: "2026-12-06T10:00:00.000Z",
      stale: false,
      identities: [{ identity: "pib:paperclip", ok: true, reason: null }],
    });
    await mount();
    expect(button("Watch live")).not.toBeNull();
    expect(button("Take over browser")).toBeNull();
  });

  it("switches between multiple active browser sessions on the same task", async () => {
    answer(state({
      sessions: [
        { agentId: "a1", identity: "pib:paperclip" },
        { agentId: "a2", identity: "pib:meta" },
      ],
    }));
    await mount();
    expect(tickets()).toEqual([{ mode: "view", identity: "pib:paperclip" }]);
    expect(button("pib:paperclip")).not.toBeNull();
    expect(button("pib:meta")).not.toBeNull();

    await click("pib:meta");
    expect(tickets()).toEqual([
      { mode: "view", identity: "pib:paperclip" },
      { mode: "view", identity: "pib:meta" },
    ]);
    expect(text()).toContain("An agent is using the browser for this task (pib:meta).");
  });
});

describe("Cockpit → Browser drawer (unchanged)", () => {
  it("is still a drawer with Close; closing it sends neither Stop nor Done", async () => {
    answer(state());
    act(() => root.render(createElement(BrowserLiveDrawer, { open: true, companyId: COMPANY, identity: "pib:drawer", mode: "control", onClose: () => undefined })));
    await flush();
    await flush();
    expect(document.body.textContent).toContain("Take over: pib:drawer");
    expect([...document.body.querySelectorAll("button")].some((b) => b.textContent === "Close")).toBe(true);
    act(() => root.render(createElement(BrowserLiveDrawer, { open: false, companyId: COMPANY, identity: "pib:drawer", mode: "control", onClose: () => undefined })));
    act(() => root.unmount());
    root = createRoot(container);
    await flush(5000);
    expect(ofKey("browser.takeover.stop")).toEqual([]);
    expect(ofKey("browser.takeover.done")).toEqual([]);
  });
});
