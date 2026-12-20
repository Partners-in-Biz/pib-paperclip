import { useEffect, useRef } from "react";
import { ScheduleNoteHandoffDialog } from "@/components/ScheduleNoteHandoffDialog";
import { ConnectorsLayer, MarqueeOverlay } from "@/components/planning-canvas/canvas/CanvasOverlays";
import { useCanvasCulling } from "@/components/planning-canvas/canvas/useCanvasCulling";
import { CanvasRefsContext, useCanvasRefs } from "@/components/planning-canvas/nodes/canvas-refs";
import { CanvasRefContext } from "@/components/planning-canvas/nodes/canvas-context";
import { EngageOverlay } from "@/components/planning-canvas/panels/engage/EngageOverlay";
import { VariantBar } from "@/components/planning-canvas/panels/wireframe/VariantBar";
import { NodesLayer } from "@/components/planning-canvas/nodes/NodeView";
import { CursorChatInput } from "@/components/planning-canvas/realtime/CursorChatInput";
import { RealtimeOverlay } from "@/components/planning-canvas/realtime/RealtimeOverlay";
import { PartnerBoardView } from "@/components/planning-canvas/partner/PartnerBoardView";
import { PanelSlot } from "@/components/planning-canvas/panels/panel-slots";
import { useCanvasController } from "@/components/planning-canvas/state/useCanvasController";
import { useBoardTheme } from "@/components/planning-canvas/panels/theme/useBoardTheme";
import { canvasFontCssVars, canvasFontsToLoad, loadCanvasFont } from "@/lib/planning-canvas-fonts";
import { canvasThemeCssVars, themedCanvasTokens } from "@/lib/planning-canvas-theme";
import { cn } from "@/lib/utils";

/**
 * Planning Canvas page shell (PAR-13933). State lives in `components/planning-canvas/state`,
 * panels register in `panels/panel-slots.tsx` and node kinds in `nodes/node-renderers.tsx`.
 */
export function PlanningCanvas() {
  const c = useCanvasController();
  const latest = useRef(c);
  latest.current = c;
  const linkRefs = useCanvasRefs(c.selectedCompanyId, c.activeBoard?.id, c.opStore.linkMeta, c.opStore.saveState);
  const { palette } = useBoardTheme(c.selectedCompanyId, c.activeBoard?.id);
  const themeVars = { ...canvasThemeCssVars(palette), ...canvasFontCssVars(palette) };
  const fontKey = canvasFontsToLoad(palette).join(" ");
  // Fonts are fetched only when the theme names one; a board with no font theme loads no new file.
  useEffect(() => {
    for (const font of fontKey ? (fontKey.split(" ") as ReturnType<typeof canvasFontsToLoad>) : []) void loadCanvasFont(font);
  }, [fontKey]);
  const themedTokens = themedCanvasTokens(palette);
  const {
    selectedCompanyId,
    canvasRef,
    tool,
    spacePressed,
    viewport,
    handleCanvasPointerDown,
    scheduleNote,
    setScheduleNote,
    agents,
    projects,
  } = c;
  const culled = useCanvasCulling({
    canvasRef,
    mountKey: `${selectedCompanyId ?? ""}:${c.activeBoard?.id ?? ""}`,
    viewport,
    sortedNodes: c.sortedNodes,
    connectors: c.connectors,
    nodeById: c.nodeById,
    selectedNodeIds: c.selectedNodeIds,
    editingNodeId: c.editingNodeId,
    connectFromId: c.connectFromId,
  });

  if (!selectedCompanyId) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
        Select a company to open Canvases.
      </div>
    );
  }

  if (c.partnerBoard) {
    return (
      <div className="relative flex h-full min-h-0 flex-col overflow-hidden bg-background max-md:h-(--sz-canvas-mobile-h)">
        <PartnerBoardView companyId={selectedCompanyId} shared={c.partnerBoard} onOpen={c.setPartnerBoard} onClose={() => c.setPartnerBoard(null)} />
      </div>
    );
  }

  return (
    <CanvasRefContext.Provider value={latest}>
      <CanvasRefsContext.Provider value={linkRefs}>
      <div
        className="relative flex h-full min-h-0 flex-col overflow-hidden bg-background select-none max-md:h-(--sz-canvas-mobile-h)"
        data-canvas-themed={themedTokens.join(" ")}
        style={themeVars}
      >
        <PanelSlot id="top" c={c} />

        {/* Main Infinite Canvas Area */}
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          <PanelSlot id="left" c={c} />
          <PanelSlot id="floating" c={c} />

          {/* Infinite Canvas Viewport */}
          <div
            ref={canvasRef}
            data-testid="planning-canvas-viewport"
            data-node-count={c.nodes.length}
            onPointerDown={handleCanvasPointerDown}
            className={cn(
              "relative flex-1 touch-none overflow-hidden",
              tool === "hand" || spacePressed
                ? "cursor-grab active:cursor-grabbing"
                : tool === "select"
                  ? "cursor-default"
                  : "cursor-crosshair",
            )}
            style={{
              backgroundImage:
                "radial-gradient(circle, color-mix(in oklab, var(--border) 85%, transparent) 1.25px, transparent 1.25px)",
              backgroundSize: `${24 * viewport.zoom}px ${24 * viewport.zoom}px`,
              backgroundPosition: `${viewport.x}px ${viewport.y}px`,
            }}
          >
            {/* Transformed World Container: the one transformed layer; only culled items mount in it (C17) */}
            <div
              className="pointer-events-none absolute left-0 top-0 origin-top-left"
              style={{
                transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.zoom})`,
              }}
            >
              <ConnectorsLayer
                connectors={culled.visibleConnectors}
                strokes={c.strokes}
                setSelectedNodeIds={c.setSelectedNodeIds}
                selectedConnectorId={c.selectedConnectorId}
                setSelectedConnectorId={c.setSelectedConnectorId}
                dragConnect={c.dragConnect}
                activeStroke={c.activeStroke}
                nodeById={c.nodeById}
              />
              <MarqueeOverlay c={c} />
              <NodesLayer
                nodes={culled.visibleNodes}
                selectedNodeIds={c.selectedNodeIds}
                editingNodeId={c.editingNodeId}
                connectFromId={c.connectFromId}
                notesById={c.notesById}
                linkMeta={c.opStore.linkMeta}
                typedMeta={c.opStore.typedMeta}
                lowDetail={culled.lowDetail}
                allNodes={c.nodes}
              />
              <EngageOverlay c={c} />
              <VariantBar c={c} />
              <RealtimeOverlay c={c} />
            </div>
            <CursorChatInput c={c} />
          </div>

          {/* Side columns. From md up this box is the anchor for the Chat button and zoom controls
              (`md:right-full`), so they sit left of any open column instead of under it (PAR-14906). */}
          <div data-testid="planning-canvas-side" className="flex min-h-0 md:relative">
            <PanelSlot id="right" c={c} />
            <PanelSlot id="bottomRight" c={c} />
          </div>
        </div>

        {/* Schedule Handoff Dialog for linked Personal Notes on Canvas */}
        <ScheduleNoteHandoffDialog
          open={scheduleNote !== null}
          onOpenChange={(open) => {
            if (!open) setScheduleNote(null);
          }}
          companyId={selectedCompanyId}
          note={scheduleNote}
          agents={agents}
          projects={projects}
        />
      </div>
      </CanvasRefsContext.Provider>
    </CanvasRefContext.Provider>
  );
}
