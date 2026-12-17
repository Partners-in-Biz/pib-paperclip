// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const list = vi.fn();
const getAccess = vi.fn();
vi.mock("@/api/planning-canvas-sidekicks", () => ({
  planningCanvasSidekicksApi: { list: (...a: unknown[]) => list(...a), create: vi.fn(), update: vi.fn(), archive: vi.fn() },
}));
vi.mock("@/api/access", () => ({ accessApi: { getCurrentBoardAccess: () => getAccess() } }));

import { SidekickPicker } from "./SidekickPicker";

const MARKUP = '<img src=x onerror="window.__xss=1"><b>Bold</b>';
const sidekicks = [
  { id: "planner", builtIn: true, name: "Planner", icon: "compass", instruction: "plan", defaultFormat: "timeline", createdAt: null, updatedAt: null },
  { id: "11111111-1111-4111-8111-111111111111", builtIn: false, name: MARKUP, icon: "sparkles", instruction: MARKUP, defaultFormat: null, createdAt: "x", updatedAt: "x" },
];
const access = (role: string) => ({ source: "session", isInstanceAdmin: false, memberships: [{ companyId: "c1", status: "active", membershipRole: role }] });

let root: Root; let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  list.mockReset().mockResolvedValue({ sidekicks });
  getAccess.mockReset();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

async function mount(onChange = vi.fn(), value: string | null = null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(<QueryClientProvider client={client}><SidekickPicker companyId="c1" value={value} onChange={onChange} /></QueryClientProvider>);
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return onChange;
}
const manage = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Manage");

describe("SidekickPicker", () => {
  it("shows Manage to an admin", async () => {
    getAccess.mockResolvedValue(access("admin"));
    await mount();
    expect(manage()).toBeDefined();
  });

  it("does not show Manage to a member", async () => {
    getAccess.mockResolvedValue(access("member"));
    await mount();
    expect(container.querySelector('select[aria-label="Sidekick"]')).not.toBeNull();
    expect(manage()).toBeUndefined();
  });

  it("lists built-ins and company presets, and reports the pick", async () => {
    getAccess.mockResolvedValue(access("member"));
    const onChange = await mount();
    const select = container.querySelector("select") as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(["", "planner", "11111111-1111-4111-8111-111111111111"]);
    await act(async () => { select.value = "planner"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(onChange).toHaveBeenCalledWith("planner");
  });

  it("renders a name with markup as text", async () => {
    getAccess.mockResolvedValue(access("admin"));
    await mount();
    expect(container.querySelector("img, b")).toBeNull();
    expect(container.textContent).toContain(MARKUP);
    await act(async () => { manage()!.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const row = document.body.querySelector('[data-testid="canvas-sidekick-row"]')!;
    expect(row.querySelector("img, b")).toBeNull();
    expect(row.textContent).toContain(MARKUP);
    expect((window as unknown as { __xss?: number }).__xss).toBeUndefined();
  });
});
