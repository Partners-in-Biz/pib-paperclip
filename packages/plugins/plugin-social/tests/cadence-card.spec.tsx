// @vitest-environment jsdom
/** The cadence card's account scope (PAR-19664): chips, the per-day total, the save payload, and no stale scope. */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

(globalThis as { __paperclipPluginBridge__?: unknown }).__paperclipPluginBridge__ = {
  react: { createElement },
  sdkUi: new Proxy({}, { get: () => () => null }),
};
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { CadenceCard } = await import("../src/ui/growth.js");

const account = (id: string, platform: string, displayName: string) => ({ id, platform, displayName, status: "connected" });
const snapshot = (accounts: unknown[]) => ({ space: "company", scope: null, client: null, accounts, viewer: { userId: "u1" } }) as Record<string, unknown>;
const cadence = (accountIds: string[]) => ({ postsPerDay: 8, perPlatform: {}, days: [0, 1, 2, 3, 4, 5, 6], windowStart: "08:00", windowEnd: "18:00", lookaheadDays: 1, accountIds });

let container: HTMLDivElement;
let root: Root;
let calls: Array<{ key: string; params: Record<string, unknown> }>;
let stored: ReturnType<typeof cadence> | null;
const run = async (key: string, params: Record<string, unknown>) => {
  calls.push({ key, params });
  if (key === "social.set-cadence") stored = cadence((params.accountIds as string[]) ?? []);
  return { cadence: stored, summary: "", days: [] };
};
beforeEach(() => {
  calls = [];
  stored = cadence([]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
const settle = async () => {
  for (let i = 0; i < 4; i++) await act(async () => { for (let j = 0; j < 20; j++) await Promise.resolve(); });
};
/** The account chips follow the seven day chips. */
const chips = () => [...container.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].slice(7);
const render = async (accounts: unknown[]) => {
  act(() => root.render(createElement(CadenceCard, { snapshot: snapshot(accounts) as never, run } as never)));
  await settle();
};
const five = [account("a1", "facebook", "PIB"), account("a2", "instagram", "IG"), account("a3", "linkedin", "LI"), account("x1", "instagram", "Other"), account("x2", "linkedin", "Peet")];

describe("CadenceCard account scope", () => {
  it("shows a chip per account and the total follows the picked accounts (24, not 40)", async () => {
    await render(five);
    expect(chips()).toHaveLength(5);
    expect(container.textContent).toContain("About 40 account-posts a day");
    for (const i of [0, 1, 2]) act(() => chips()[i]!.click());
    expect(chips().filter((c) => c.getAttribute("aria-pressed") === "true")).toHaveLength(3);
    expect(container.textContent).toContain("About 24 account-posts a day");
  });

  it("saves the picked ids with social.set-cadence", async () => {
    await render(five);
    act(() => chips()[0]!.click());
    act(() => chips()[2]!.click());
    const save = [...container.querySelectorAll("button")].find((b) => b.textContent === "Save cadence");
    act(() => save!.click());
    await settle();
    expect(calls.find((c) => c.key === "social.set-cadence")!.params.accountIds).toEqual(["a1", "a3"]);
  });

  it("loads a saved scope, and drops it when the next load has no cadence", async () => {
    stored = cadence(["a2"]);
    await render(five);
    expect(chips().map((c) => c.getAttribute("aria-pressed"))).toEqual(["false", "true", "false", "false", "false"]);
    stored = null;
    act(() => root.render(createElement(CadenceCard, { snapshot: { ...snapshot(five), scope: "company:other" } as never, run } as never)));
    await settle();
    expect(chips().every((c) => c.getAttribute("aria-pressed") === "false")).toBe(true);
  });

  it("hides the picker row when there are no accounts", async () => {
    await render([]);
    expect(container.textContent).not.toContain("Counts these accounts");
  });
});
