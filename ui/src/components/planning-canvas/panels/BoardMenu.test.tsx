// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSearchableSelect, pickSearchableOption, stubSearchableSelectDom } from "@/test-utils/searchable-select";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";

const setSharing = vi.fn();
vi.mock("@/api/planningCanvases", () => ({
  planningCanvasesApi: { setSharing: (...args: unknown[]) => setSharing(...args) },
}));

import { BoardMenu } from "./BoardMenu";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  stubSearchableSelectDom();
  setSharing.mockReset();
  setSharing.mockResolvedValue({});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function makeController(queryClient: QueryClient, over: Record<string, unknown> = {}) {
  const base: Record<string, unknown> = {
    selectedCompanyId: "c1",
    activeBoard: { id: "b1", title: "Board 7", scope: "personal", projectId: null, memberAccess: null },
    boards: [
      { id: "b1", title: "Board 7", scope: "personal", projectId: null, memberAccess: null },
      { id: "b2", title: "Board 8", scope: "personal", projectId: null, memberAccess: null },
    ],
    projects: [
      { id: "p1", name: "Short Project" },
      { id: "p2", name: "A Very Long Project Name That Previously Overflowed The Board Menu Card" },
    ],
    boardTitle: "Board 7",
    setBoardTitle: vi.fn(),
    setDirty: vi.fn(),
    deleteBoardMutation: { mutate: vi.fn() },
    queryClient,
    pushToast: vi.fn(),
    ...over,
  };
  return base as unknown as CanvasController;
}

async function mountAndOpenMenu(over: Record<string, unknown> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const c = makeController(queryClient, over);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <BoardMenu c={c} />
      </QueryClientProvider>,
    );
  });
  const menuBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Board menu"]');
  if (!menuBtn) throw new Error("Board menu trigger not found");
  await act(async () => {
    menuBtn.click();
  });
  return c;
}

describe("BoardMenu", () => {
  it("uses the searchable OptionSelect for projects instead of a native select", async () => {
    await mountAndOpenMenu();

    expect(document.body.querySelector('select[aria-label="Board project"]')).toBeNull();
    const trigger = document.body.querySelector<HTMLElement>('[role="combobox"][aria-label="Board project"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.className).toContain("w-full");
    expect(trigger?.className).toContain("overflow-hidden");
    expect(trigger?.textContent).toContain("No project (only me)");

    await openSearchableSelect(document.body, "Board project");
    const searchInput = document.body.querySelector<HTMLInputElement>('input[placeholder="Search projects…"]');
    expect(searchInput).not.toBeNull();
    expect(document.body.textContent).toContain("A Very Long Project Name That Previously Overflowed The Board Menu Card");
  });

  it("updates board sharing when a project is selected", async () => {
    await mountAndOpenMenu();

    await pickSearchableOption(
      document.body,
      "Board project",
      "A Very Long Project Name That Previously Overflowed The Board Menu Card",
    );
    expect(setSharing).toHaveBeenCalledWith("c1", "b1", {
      scope: "project",
      projectId: "p2",
      memberAccess: "edit",
    });
  });

  it("resets board sharing to personal when No project is selected", async () => {
    await mountAndOpenMenu({
      activeBoard: { id: "b1", title: "Board 7", scope: "project", projectId: "p2", memberAccess: "edit" },
    });

    await pickSearchableOption(document.body, "Board project", "No project (only me)");
    expect(setSharing).toHaveBeenCalledWith("c1", "b1", { scope: "personal" });
  });

  it("offers frame save only when a frame is selected", async () => {
    await mountAndOpenMenu();
    expect(document.body.textContent).toContain("Save board as template");
    expect(document.body.textContent).not.toContain("Save selected frame as template");
  });

  it("offers frame save for a selected frame", async () => {
    await mountAndOpenMenu({ primarySelectedNode: { id: "f1", kind: "frame", title: "Phase" } });
    expect(document.body.textContent).toContain("Save selected frame as template");
  });
});
