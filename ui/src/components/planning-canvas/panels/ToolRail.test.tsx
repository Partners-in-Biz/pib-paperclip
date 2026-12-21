// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";

vi.mock("@/components/planning-canvas/panels/engage/engage-hooks", () => ({ useEngageBoard: () => ({ off: false }) }));

import { ToolRail } from "./ToolRail";

let host: HTMLDivElement;
let root: Root;
const c = {
  tool: "select",
  setTool: vi.fn(),
  setConnectFromId: vi.fn(),
  setNotesDrawerOpen: vi.fn(),
  setInsertPanelOpen: vi.fn(),
  setOutlineOpen: vi.fn(),
  setSlidesOpen: vi.fn(),
  insertTypedNode: vi.fn(),
  activeBoard: { id: "b1", scope: "project", memberAccess: "edit" },
  selectedCompanyId: "c1",
} as unknown as CanvasController;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(<ToolRail c={c} />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const group = (label: string) => host.querySelector<HTMLElement>(`[role="group"][aria-label="${label}"]`)!;
const click = (label: string) => act(async () => button(label).click());

describe("ToolRail menus", () => {
  it("keeps the rail short and opens one menu at a time", async () => {
    expect(host.querySelectorAll('[role="toolbar"] button')).toHaveLength(11);
    expect(group("Add to board").hidden).toBe(true);
    await click("Add to board");
    expect(group("Add to board").hidden).toBe(false);
    await click("Panels");
    expect(group("Add to board").hidden).toBe(true);
    expect(group("Panels").hidden).toBe(false);
  });

  it("closes the menu after a pick, and the file input stays mounted", async () => {
    await click("Add to board");
    await click("Add table");
    expect(c.insertTypedNode).toHaveBeenCalledWith("table");
    expect(group("Add to board").hidden).toBe(true);
    expect(host.querySelector('[data-testid="planning-canvas-file-input"]')).not.toBeNull();
  });
});
