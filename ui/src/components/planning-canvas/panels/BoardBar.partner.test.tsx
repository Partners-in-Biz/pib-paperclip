// @vitest-environment node
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { BoardBar } from "@/components/planning-canvas/panels/BoardBar";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";

vi.mock("@/components/planning-canvas/realtime/PresenceAvatars", () => ({ PresenceAvatars: () => null }));
vi.mock("@/components/planning-canvas/panels/sharing/useSessionUserId", () => ({ useSessionUserId: () => "u1" }));

/** A controller stub: the fields BoardBar reads as data are real, every callback is a no-op. */
function controller(over: Record<string, unknown> = {}) {
  const base: Record<string, unknown> = {
    selectedCompanyId: "c1", boards: [], personalNotes: [], projects: [], agents: [], nodes: [], activeBoard: null,
    boardSearch: "", boardTitle: "", dirty: false, snapEnabled: true, templatesOpen: false,
    opStore: { saveState: "saved", loaded: true }, ...over,
  };
  return new Proxy(base, { get: (t, k: string) => (k in t ? t[k] : () => {}) }) as unknown as CanvasController;
}

const render = (c: CanvasController) =>
  renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}><BoardBar c={c} /></QueryClientProvider>);

describe("BoardBar partner wiring", () => {
  it("shows the Shared with us menu for a selected company", () => {
    expect(render(controller())).toContain("Shared with us (0)");
  });

  it("hides it when no company is selected", () => {
    expect(render(controller({ selectedCompanyId: null }))).not.toContain("Shared with us");
  });
});
