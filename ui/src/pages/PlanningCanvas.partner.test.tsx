// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ partnerBoard: null as unknown }));

vi.mock("@/components/planning-canvas/state/useCanvasController", () => ({
  useCanvasController: () =>
    new Proxy(
      { selectedCompanyId: "c1", partnerBoard: state.partnerBoard, activeBoard: null, nodes: [], connectors: [], viewport: { x: 0, y: 0, zoom: 1 }, opStore: {}, selectedNodeIds: [], strokes: [] } as Record<string, unknown>,
      { get: (t, k: string) => (k in t ? t[k] : () => {}) },
    ),
}));
vi.mock("@/components/planning-canvas/canvas/useCanvasCulling", () => ({ useCanvasCulling: () => ({ visibleNodes: [], visibleConnectors: [], lowDetail: false }) }));
vi.mock("@/components/planning-canvas/nodes/canvas-refs", () => ({ useCanvasRefs: () => ({}), CanvasRefsContext: { Provider: ({ children }: { children: unknown }) => children } }));
vi.mock("@/components/planning-canvas/partner/PartnerBoardView", () => ({ PartnerBoardView: () => <div data-testid="partner-board-view-stub" /> }));
vi.mock("@/components/planning-canvas/panels/panel-slots", () => ({ PanelSlot: ({ id }: { id: string }) => <div data-testid={`slot-${id}`} /> }));

vi.mock("@/components/planning-canvas/canvas/CanvasOverlays", () => ({ ConnectorsLayer: () => null, MarqueeOverlay: () => null }));
vi.mock("@/components/planning-canvas/nodes/NodeView", () => ({ NodesLayer: () => null }));
vi.mock("@/components/planning-canvas/realtime/RealtimeOverlay", () => ({ RealtimeOverlay: () => null }));
vi.mock("@/components/planning-canvas/panels/engage/EngageOverlay", () => ({ EngageOverlay: () => null }));
vi.mock("@/components/ScheduleNoteHandoffDialog", () => ({ ScheduleNoteHandoffDialog: () => null }));
vi.mock("@/components/planning-canvas/panels/theme/useBoardTheme", () => ({ useBoardTheme: () => ({ theme: null, palette: null, apply: () => undefined }) }));

import { PlanningCanvas } from "@/pages/PlanningCanvas";

describe("PlanningCanvas partner wiring", () => {
  it("shows the read-only partner view, not the editable board, when a shared board is open", () => {
    state.partnerBoard = { id: "b1", companyId: "host", companyName: "Host", title: "T", description: "", access: "view", updatedAt: "", sharedAt: "" };
    const html = renderToStaticMarkup(<PlanningCanvas />);
    expect(html).toContain("partner-board-view-stub");
    expect(html).not.toContain("planning-canvas-viewport");
  });

  it("shows the editable board when none is open", () => {
    state.partnerBoard = null;
    const html = renderToStaticMarkup(<PlanningCanvas />);
    expect(html).not.toContain("partner-board-view-stub");
    expect(html).toContain("planning-canvas-viewport");
  });
});
