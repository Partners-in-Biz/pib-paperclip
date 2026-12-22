// @vitest-environment jsdom
/** The cold lane panel (PAR-22269): what a person sees per lane mailbox, pause and resume, and errors. */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ key: string; params: Record<string, unknown> }> = [];
let answer: (key: string) => Promise<unknown>;

vi.mock("../src/ui/actions.js", () => ({
  useMailboxAction: (key: string) => async (params: Record<string, unknown>) => {
    calls.push({ key, params });
    return answer(key);
  },
}));

const { ColdLanePanel } = await import("../src/ui/cold-lane-panel.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const box = (id: string, over: Record<string, unknown> = {}) => ({ id, address: `${id}@send.example`, status: "active", pauseReason: null, ceiling: 25, rampCap: 15, sendingDay: 7, capToday: 15, reservedToday: 4, ...over });
const lane = [box("a"), box("b", { status: "paused", pauseReason: "3 hard bounces in 7 days", ceiling: 5, capToday: 5 }), box("gone", { status: "removed" })];

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  calls.length = 0;
  answer = async (key) => (key === "mailbox.cold-lane" ? { mailboxes: lane } : {});
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = () => act(async () => root.render(createElement(ColdLanePanel, { companyId: "co-1" })));
const click = (label: string) => act(async () => (document.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement).click());
const row = (address: string) => document.querySelector(`[data-lane-mailbox="${address}"]`)?.textContent;

describe("the cold lane panel", () => {
  it("shows status, today against the cap, ramp day and pause reason, and leaves removed mailboxes out", async () => {
    await render();
    expect(row("a@send.example")).toContain("Active");
    expect(row("a@send.example")).toContain("Sent today 4 of 15 · Ramp day 7");
    expect(row("b@send.example")).toContain("Sent today 4 of 5 · Ramp day 7 · limited to 5 a day");
    expect(row("b@send.example")).toContain("Why paused: 3 hard bounces in 7 days");
    expect(row("gone@send.example")).toBeUndefined();
  });

  it("pauses and resumes with the S5-03 actions and reloads", async () => {
    await render();
    await click("Pause a@send.example");
    await click("Resume b@send.example");
    expect(calls.map((call) => [call.key, call.params])).toEqual([
      ["mailbox.cold-lane", {}], ["mailbox.cold-lane-pause", { id: "a" }], ["mailbox.cold-lane", {}], ["mailbox.cold-lane-resume", { id: "b" }], ["mailbox.cold-lane", {}],
    ]);
  });

  it("shows a load error instead of an empty lane, and loads again on Try again", async () => {
    answer = async () => { throw new Error("database is away"); };
    await render();
    expect(document.body.textContent).toContain("The cold lane could not load");
    expect(document.body.textContent).toContain("database is away");
    expect(document.body.textContent).not.toContain("No lane mailboxes");
    answer = async () => ({ mailboxes: [] });
    await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Try again")!.click());
    expect(document.body.textContent).toContain("No lane mailboxes");
  });

  it("shows why a change was refused", async () => {
    await render();
    answer = async (key) => { if (key === "mailbox.cold-lane") return { mailboxes: lane }; throw new Error("You may not change the sending settings"); };
    await click("Pause a@send.example");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("You may not change the sending settings");
  });
});
