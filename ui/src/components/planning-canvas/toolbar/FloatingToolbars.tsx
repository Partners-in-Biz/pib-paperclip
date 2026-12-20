import { CANVAS_NODE_COLORS, PLANNING_CANVAS_CONNECTOR_ENDS, type PlanningCanvasConnectorEnd } from "@paperclipai/shared";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ShapePicker } from "@/components/planning-canvas/toolbar/ShapePicker";
import { shapeDef } from "@/components/planning-canvas/nodes/shapes/shape-defs";
import { CONNECTOR_END_LABELS } from "@/components/planning-canvas/canvas/connector-ends";
import { AlignHorizontalJustifyStart, AlignVerticalJustifyStart, CalendarClock, Copy, Eraser, Highlighter, LayoutGrid, Link2, ListTree, MessageSquareText, Send, Sparkles, Trash2 } from "lucide-react";
import { type CanvasController } from "@/components/planning-canvas/state/useCanvasController";
import { canEditBoard } from "@/components/planning-canvas/panels/related/related-source";
import { RelatedButton } from "@/components/planning-canvas/panels/related/RelatedPanel";
import { Button } from "@/components/ui/button";
import { switchTargets, switchView } from "@/components/planning-canvas/nodes/view-switch";
import { CANVAS_COLOR_THEMES } from "@/lib/planning-canvas-helpers";
import { cn } from "@/lib/utils";

/** "Link to frame": pick the frame a node jumps to in present mode (PAR-21345). */
function FrameLinkButton({ c, nodeId }: { c: CanvasController; nodeId: string }) {
  const frames = c.nodes.filter((n) => n.kind === "frame" && n.id !== nodeId);
  const current = c.opStore.linkMeta.get(nodeId)?.frameKey ?? null;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" size="xs" variant="outline">
          <Link2 className="size-3" />
          Link to frame
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="flex max-h-64 w-56 max-w-full flex-col gap-1 overflow-y-auto p-2" aria-label="Frames to link to">
        {frames.length === 0 ? <p className="py-2 text-center text-xs text-muted-foreground">No frames on this board.</p> : null}
        {frames.map((f) => (
          <Button key={f.id} type="button" size="xs" variant={current === f.id ? "secondary" : "ghost"} aria-pressed={current === f.id} className="justify-start" onClick={() => c.opStore.setFrameLink(nodeId, f.id)}>
            <span className="truncate">{f.title || "Untitled frame"}</span>
          </Button>
        ))}
        {current ? (
          <Button type="button" size="xs" variant="outline" onClick={() => c.opStore.setFrameLink(nodeId, null)}>
            Remove link
          </Button>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

export function PenToolbar({ c }: { c: CanvasController }) {
  const {
    nodes,
    connectors,
    strokes,
    tool,
    penColor,
    setPenColor,
    penHighlighter,
    setPenHighlighter,
    commitCanvasChange,
  } = c;
  return (
    tool === "pen" ? (
      <div className="pointer-events-auto absolute left-1/2 top-3 z-30 flex -translate-x-1/2 items-center gap-2 rounded-xl border border-border bg-popover/95 px-3 py-1.5 shadow-lg backdrop-blur-xs">
        <div className="flex items-center gap-1">
          {CANVAS_NODE_COLORS.map((c) => {
            const theme = CANVAS_COLOR_THEMES[c];
            return (
              <button
                key={c}
                type="button"
                aria-label={`Pen color ${theme.label}`}
                onClick={() => setPenColor(c)}
                className={cn(
                  "size-4 rounded-full transition-transform",
                  theme.swatch,
                  penColor === c
                    ? "scale-110 ring-2 ring-foreground/60 ring-offset-1 ring-offset-background"
                    : "opacity-75 hover:opacity-100",
                )}
              />
            );
          })}
        </div>
        <div className="h-4 w-px bg-border" />
        <Button
          type="button"
          size="xs"
          variant={penHighlighter ? "secondary" : "ghost"}
          onClick={() => setPenHighlighter((h) => !h)}
        >
          <Highlighter className="size-3.5" />
          {penHighlighter ? "Highlighter" : "Pen"}
        </Button>
        {strokes.length > 0 ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => commitCanvasChange(nodes, connectors, [])}
          >
            <Eraser className="size-3.5" />
            Clear ink ({strokes.length})
          </Button>
        ) : null}
      </div>
    ) : null
  );
}

export function MultiSelectToolbar({ c }: { c: CanvasController }) {
  const {
    selectedNodeIds,
    deleteSelection,
    duplicateSelection,
    handleAlignSelection,
    handleDelegateMultiSelection,
    setHandoffOpen,
  } = c;
  return (
    selectedNodeIds.length > 1 ? (
      <div className="pointer-events-auto absolute left-1/2 top-3 z-30 flex -translate-x-1/2 flex-wrap items-center gap-1.5 rounded-xl border border-border bg-popover/95 px-2.5 py-1.5 shadow-lg backdrop-blur-xs">
        <span className="px-1 text-xs font-semibold text-foreground">
          {selectedNodeIds.length} selected
        </span>
        <div className="h-4 w-px bg-border" />
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          title="Align left"
          aria-label="Align left"
          onClick={() => handleAlignSelection("left")}
        >
          <AlignHorizontalJustifyStart className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          title="Align top"
          aria-label="Align top"
          onClick={() => handleAlignSelection("top")}
        >
          <AlignVerticalJustifyStart className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          title="Distribute horizontally"
          onClick={() => handleAlignSelection("distribute-h")}
        >
          Row
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          title="Tidy into grid"
          onClick={() => handleAlignSelection("tidy-grid")}
        >
          <LayoutGrid className="size-3.5" />
          Tidy
        </Button>
        <div className="h-4 w-px bg-border" />
        <Button type="button" size="xs" onClick={handleDelegateMultiSelection}>
          <Send className="size-3" />
          Give {selectedNodeIds.length} to agent
        </Button>
        <Button type="button" size="xs" variant="outline" onClick={() => setHandoffOpen(true)}>
          <ListTree className="size-3" />
          Hand off…
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => c.setChatAsk((p) => ({ itemKeys: [...selectedNodeIds], seq: (p?.seq ?? 0) + 1 }))}
        >
          <MessageSquareText className="size-3" />
          Ask about selection
        </Button>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          title="Duplicate (⌘D)"
          aria-label="Duplicate selection"
          onClick={duplicateSelection}
        >
          <Copy className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          title="Delete (⌫)"
          aria-label="Delete selection"
          onClick={deleteSelection}
        >
          <Trash2 className="size-3.5 text-muted-foreground hover:text-destructive" />
        </Button>
      </div>
    ) : null
  );
}

export function ConnectHint({ c }: { c: CanvasController }) {
  const {
    tool,
    connectFromId,
  } = c;
  return (
    tool === "connect" ? (
      <div className="pointer-events-none absolute left-1/2 top-3 z-30 -translate-x-1/2 rounded-full border border-border bg-popover/95 px-3.5 py-1 text-xs font-medium text-foreground shadow-md">
        {connectFromId
          ? "Click a target card to complete the arrow (Esc to cancel)"
          : "Click a source card to start drawing a connector arrow"}
      </div>
    ) : null
  );
}

export function ContextToolbar({ c }: { c: CanvasController }) {
  const {
    notesById,
    nodes,
    connectors,
    setConnectors,
    selectedConnectorId,
    setScheduleNote,
    promoteStickyToNoteMutation,
    commitCanvasChange,
    deleteSelection,
    duplicateSelection,
    handleGiveNodeToAgent,
    primarySelectedNode,
  } = c;
  const typedMeta = primarySelectedNode ? c.opStore.typedMeta.get(primarySelectedNode.id) : undefined;
  const viewTargets = canEditBoard(c.activeBoard) ? switchTargets(typedMeta) : [];
  return (
    primarySelectedNode ? (
      <div className="pointer-events-auto absolute left-1/2 top-3 z-30 flex -translate-x-1/2 flex-wrap items-center gap-1.5 rounded-xl border border-border bg-popover/95 px-2.5 py-1.5 shadow-lg backdrop-blur-xs">
        <div className="flex items-center gap-1">
          {CANVAS_NODE_COLORS.map((c) => {
            const theme = CANVAS_COLOR_THEMES[c];
            return (
              <button
                key={c}
                type="button"
                aria-label={`Color ${theme.label}`}
                title={theme.label}
                onClick={() =>
                  commitCanvasChange(
                    nodes.map((n) => (n.id === primarySelectedNode.id ? { ...n, color: c } : n)),
                    connectors,
                  )
                }
                className={cn(
                  "size-4 rounded-full transition-transform",
                  theme.swatch,
                  primarySelectedNode.color === c
                    ? "scale-110 ring-2 ring-foreground/60 ring-offset-1 ring-offset-background"
                    : "opacity-75 hover:opacity-100",
                )}
              />
            );
          })}
        </div>

        {primarySelectedNode.kind === "shape" ? (
          <>
            <div className="h-4 w-px bg-border" />
            <Popover>
              <PopoverTrigger asChild>
                <Button type="button" size="xs" variant="ghost" aria-label="Shape library">
                  {shapeDef(primarySelectedNode.shape).label}
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-auto p-2">
                <ShapePicker
                  value={primarySelectedNode.shape}
                  onPick={(variant) =>
                    commitCanvasChange(
                      nodes.map((n) => (n.id === primarySelectedNode.id ? { ...n, shape: variant } : n)),
                      connectors,
                    )
                  }
                />
              </PopoverContent>
            </Popover>
          </>
        ) : null}

        <div className="h-4 w-px bg-border" />

        <Button
          type="button"
          size="xs"
          onClick={() => handleGiveNodeToAgent(primarySelectedNode)}
        >
          <Send className="size-3" />
          {primarySelectedNode.kind === "frame" ? "Delegate frame" : "Give to agent"}
        </Button>

        <Button type="button" size="xs" variant="outline" onClick={() => c.setHandoffOpen(true)}>
          <ListTree className="size-3" />
          Hand off…
        </Button>

        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() =>
            c.setChatAsk((p) =>
              primarySelectedNode.kind === "frame"
                ? { itemKeys: [], frameKey: primarySelectedNode.id, seq: (p?.seq ?? 0) + 1 }
                : { itemKeys: [primarySelectedNode.id], seq: (p?.seq ?? 0) + 1 },
            )
          }
        >
          <MessageSquareText className="size-3" />
          {primarySelectedNode.kind === "frame" ? "Ask about this frame" : "Ask about this"}
        </Button>

        {canEditBoard(c.activeBoard) && primarySelectedNode.kind !== "frame" ? <FrameLinkButton c={c} nodeId={primarySelectedNode.id} /> : null}

        <RelatedButton c={c} nodeId={primarySelectedNode.id} />

        {viewTargets.map((to) => (
          <Button
            key={to}
            type="button"
            size="xs"
            variant="outline"
            onClick={() => {
              const next = typedMeta && switchView(typedMeta, to);
              if (next) c.opStore.setNodeKind(primarySelectedNode.id, next.kind, next.data);
            }}
          >
            Show as {to}
          </Button>
        ))}

        {primarySelectedNode.kind === "note" && primarySelectedNode.noteId && notesById.get(primarySelectedNode.noteId) ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => setScheduleNote(notesById.get(primarySelectedNode.noteId!) ?? null)}
          >
            <CalendarClock className="size-3 text-amber-500" />
            Schedule
          </Button>
        ) : null}

        {primarySelectedNode.kind === "sticky" ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={promoteStickyToNoteMutation.isPending}
            onClick={() => promoteStickyToNoteMutation.mutate(primarySelectedNode)}
            title="Save this sticky as a full Personal Note"
          >
            <Sparkles className="size-3 text-violet-500" />
            Promote to Note
          </Button>
        ) : null}

        <div className="h-4 w-px bg-border" />

        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          title="Duplicate (⌘D)"
          aria-label="Duplicate"
          onClick={duplicateSelection}
        >
          <Copy className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          title="Delete (⌫)"
          aria-label="Delete"
          onClick={deleteSelection}
        >
          <Trash2 className="size-3.5 text-muted-foreground hover:text-destructive" />
        </Button>
      </div>
    ) : selectedConnectorId ? (
      <div className="pointer-events-auto absolute left-1/2 top-3 z-30 flex -translate-x-1/2 items-center gap-2 rounded-xl border border-border bg-popover/95 px-3 py-1.5 shadow-lg">
        <input
          type="text"
          placeholder="Arrow label…"
          value={connectors.find((c) => c.id === selectedConnectorId)?.label ?? ""}
          onChange={(e) => {
            const label = e.target.value;
            setConnectors((prev) =>
              prev.map((c) => (c.id === selectedConnectorId ? { ...c, label } : c)),
            );
          }}
          className="h-6 w-36 rounded border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
        />
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => {
            commitCanvasChange(
              nodes,
              connectors.map((c) =>
                c.id === selectedConnectorId ? { ...c, dashed: !c.dashed } : c,
              ),
            );
          }}
        >
          Dashed
        </Button>
        {(["startEnd", "endEnd"] as const).map((side) => (
          <label key={side} className="flex items-center gap-1 text-xs text-muted-foreground">
            {side === "startEnd" ? "From" : "To"}
            <select
              aria-label={side === "startEnd" ? "Start end" : "End end"}
              value={connectors.find((c) => c.id === selectedConnectorId)?.[side] ?? (side === "endEnd" ? "arrow" : "none")}
              onChange={(e) => {
                const end = e.target.value as PlanningCanvasConnectorEnd;
                commitCanvasChange(
                  nodes,
                  connectors.map((c) => (c.id === selectedConnectorId ? { ...c, [side]: end } : c)),
                );
              }}
              className="h-6 rounded border border-border bg-background px-1 text-xs text-foreground outline-none focus:border-ring"
            >
              {PLANNING_CANVAS_CONNECTOR_ENDS.map((end) => (
                <option key={end} value={end}>
                  {CONNECTOR_END_LABELS[end]}
                </option>
              ))}
            </select>
          </label>
        ))}
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label="Delete connector"
          onClick={deleteSelection}
        >
          <Trash2 className="size-3.5 text-destructive" />
        </Button>
      </div>
    ) : null
  );
}
