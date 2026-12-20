import { memo, useMemo, useRef } from "react";
import { CANVAS_COLOR_THEMES } from "@/lib/planning-canvas-helpers";
import { cn } from "@/lib/utils";
import type { CanvasNode, PersonalNote } from "@paperclipai/shared";
import { useLatestCanvas } from "@/components/planning-canvas/nodes/canvas-context";
import { NodeHandles } from "@/components/planning-canvas/nodes/NodeHandles";
import { nodeRenderer } from "@/components/planning-canvas/nodes/node-renderers";
import { REF_CARD_CLASS } from "@/components/planning-canvas/nodes/RefCard";
import { AgentNode } from "@/components/planning-canvas/nodes/AgentNode";
import { GoalNode } from "@/components/planning-canvas/nodes/GoalNode";
import { IssueNode } from "@/components/planning-canvas/nodes/IssueNode";
import { ProjectNode } from "@/components/planning-canvas/nodes/ProjectNode";
import { MadeFromButton } from "@/components/planning-canvas/nodes/MadeFromButton";
import { buildMadeFromIndex, madeFromKeys, madeIntoKeys, type MadeFromIndex } from "@/components/planning-canvas/nodes/view-switch";
import { FrameLinkBadge } from "@/components/planning-canvas/nodes/FrameLinkBadge";
import { NodeLinks } from "@/components/planning-canvas/nodes/NodeLinks";
import { TableNode } from "@/components/planning-canvas/nodes/TableNode";
import { EmbedNode } from "@/components/planning-canvas/nodes/EmbedNode";
import { MarkdownNode } from "@/components/planning-canvas/nodes/MarkdownNode";
import { KanbanNode } from "@/components/planning-canvas/nodes/KanbanNode";
import { TimelineNode } from "@/components/planning-canvas/nodes/TimelineNode";
import { WebLinkNode } from "@/components/planning-canvas/nodes/WebLinkNode";
import { FileNode } from "@/components/planning-canvas/nodes/FileNode";
import { FlowNode } from "@/components/planning-canvas/nodes/FlowNode";
import { PollNode } from "@/components/planning-canvas/nodes/PollNode";
import { TimerNode } from "@/components/planning-canvas/nodes/TimerNode";
import { ChartNode } from "@/components/planning-canvas/nodes/ChartNode";
import type { PlanningCanvasTableData } from "@paperclipai/shared";
import { cardTitle, type TypedNodeMeta } from "@/components/planning-canvas/nodes/typed-meta";
import type { NodeLinkMeta } from "@/components/planning-canvas/nodes/link-meta";
import { nodeAriaLabel } from "@/components/planning-canvas/panels/outline/outline-order";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";

/** Hold this long on touch to open the node menu (C19). */
const LONG_PRESS_MS = 500;
/** A finger that moves further than this is a drag, not a press. */
const LONG_PRESS_SLOP = 8;

/** Handlers shared by both detail levels: right-click and long-press open the node menu. */
export function useNodeMenu(node: CanvasNode) {
  const latest = useLatestCanvas();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const origin = useRef<{ x: number; y: number } | null>(null);
  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  // A node already in the selection keeps the whole selection; otherwise it becomes the selection.
  const keepSelection = () => {
    if (!latest.current.selectedNodeIds.includes(node.id)) latest.current.setSelectedNodeIds([node.id]);
  };
  return {
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      cancel();
      keepSelection();
      latest.current.setContextMenu({ nodeId: node.id, x: e.clientX, y: e.clientY });
    },
    onPointerDownCapture: (e: React.PointerEvent) => {
      if (e.pointerType !== "touch" || !e.isPrimary) return;
      origin.current = { x: e.clientX, y: e.clientY };
      cancel();
      const { clientX: x, clientY: y } = e;
      timer.current = setTimeout(() => {
        timer.current = null;
        keepSelection();
        latest.current.setContextMenu({ nodeId: node.id, x, y });
      }, LONG_PRESS_MS);
    },
    onPointerMoveCapture: (e: React.PointerEvent) => {
      const o = origin.current;
      if (timer.current && o && Math.hypot(e.clientX - o.x, e.clientY - o.y) > LONG_PRESS_SLOP) cancel();
    },
    onPointerUpCapture: cancel,
    onPointerCancelCapture: cancel,
  };
}

/** Every node is a focusable, labelled group (C19); the focus ring uses the ring token. */
function nodeA11y(node: CanvasNode, isSelected: boolean) {
  return {
    role: "group" as const,
    tabIndex: isSelected ? 0 : -1,
    "aria-label": nodeAriaLabel(node),
  };
}

const REF_NODES = { issue: IssueNode, agent: AgentNode, project: ProjectNode, goal: GoalNode } as const;

type NodeViewProps = {
  node: CanvasNode;
  isSelected: boolean;
  isEditing: boolean;
  isConnectFrom: boolean;
  showConnectHandles: boolean;
  linkedNote: PersonalNote | null | undefined;
  /** Ref and link ids of a linked-entity node, or of any node handed to agents (C10). */
  link: NodeLinkMeta | undefined;
  /** Typed data of a table or markdown node (C16). */
  typed: TypedNodeMeta | undefined;
  /** The table a chart node draws from, when it exists (wave 2 / 12b-1). */
  chartTable?: PlanningCanvasTableData;
  /** Below zoom 0.4 (C17): a plain card in the node's colours, no content, handles or queries. */
  lowDetail: boolean;
  /** Stickies and cards linked on this board; only given to an issue card, a kanban or a sticky. */
  made?: MadeFromIndex;
  /** Title of the frame this node links to; null when that frame is gone; undefined without a frame link (PAR-21345). */
  frameTitle?: string | null;
};

/**
 * One canvas node. Memoized so a pan or zoom (viewport-only change) does not re-render every node;
 * it re-renders only when its own node, selection, editing or link state changes.
 */
const NodeView = memo(function NodeView({
  node,
  isSelected,
  isEditing,
  isConnectFrom,
  showConnectHandles,
  linkedNote,
  link,
  typed,
  chartTable,
  lowDetail,
  made,
  frameTitle,
}: NodeViewProps) {
  const latest = useLatestCanvas();
  const theme = CANVAS_COLOR_THEMES[node.color] ?? CANVAS_COLOR_THEMES.yellow;
  const { containerClass, Render } = nodeRenderer(node.kind);
  const RefRender = link?.refKind ? REF_NODES[link.refKind] : null;
  const menu = useNodeMenu(node);
  const box = { left: node.x, top: node.y, width: node.width, height: node.height, zIndex: node.kind === "frame" ? 1 : node.zIndex };

  if (lowDetail) {
    return (
      <div
        data-canvas-item={node.id}
        data-canvas-lod="low"
        {...nodeA11y(node, isSelected)}
        {...menu}
        onPointerDown={(e) => latest.current.handleNodePointerDown(e, node)}
        style={box}
        className={cn(
          "pointer-events-auto absolute overflow-hidden focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
          isSelected && "ring-2 ring-blue-500 ring-offset-2 ring-offset-background",
          RefRender || typed ? REF_CARD_CLASS : containerClass(node, theme),
        )}
      />
    );
  }
  // A legacy node already shows its first link as a chip when the reader can see its identifier.
  const extraLinks = link ? (RefRender || !node.handedOffIssueIdentifier ? link.links : link.links.slice(1)) : [];

  return (
    <div
      data-canvas-item={node.id}
      data-canvas-lod="full"
      data-canvas-color={node.color}
      data-canvas-kind={node.kind}
      {...nodeA11y(node, isSelected)}
      {...menu}
      onPointerDown={(e) => latest.current.handleNodePointerDown(e, node)}
      onDoubleClick={(e) => {
        e.stopPropagation();
        if (node.kind !== "note") latest.current.setEditingNodeId(node.id);
      }}
      style={box}
      className={cn(
        "pointer-events-auto absolute transition-shadow focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        isSelected && "ring-2 ring-blue-500 ring-offset-2 ring-offset-background",
        isConnectFrom && "ring-2 ring-amber-500",
        RefRender || typed ? REF_CARD_CLASS : containerClass(node, theme),
      )}
    >
      {RefRender ? (
        <RefRender refId={link!.refId} />
      ) : typed?.kind === "table" ? (
        <TableNode nodeKey={node.id} data={typed.data} title={cardTitle(node.title)} />
      ) : typed?.kind === "markdown" ? (
        <MarkdownNode nodeKey={node.id} data={typed.data} title={cardTitle(node.title)} />
      ) : typed?.kind === "kanban" ? (
        <KanbanNode nodeKey={node.id} data={typed.data} title={cardTitle(node.title)} made={made} />
      ) : typed?.kind === "embed" ? (
        <EmbedNode nodeKey={node.id} data={typed.data} isSelected={isSelected} />
      ) : typed?.kind === "timeline" ? (
        <TimelineNode nodeKey={node.id} data={typed.data} title={cardTitle(node.title)} />
      ) : typed?.kind === "weblink" ? (
        <WebLinkNode nodeKey={node.id} data={typed.data} />
      ) : typed?.kind === "file" ? (
        <FileNode nodeKey={node.id} data={typed.data} />
      ) : typed?.kind === "chart" ? (
        <ChartNode nodeKey={node.id} data={typed.data} table={chartTable} />
      ) : typed?.kind === "flow" ? (
        <FlowNode nodeKey={node.id} data={typed.data} title={cardTitle(node.title)} />
      ) : typed?.kind === "poll" ? (
        <PollNode nodeKey={node.id} data={typed.data} />
      ) : typed?.kind === "timer" ? (
        <TimerNode nodeKey={node.id} data={typed.data} />
      ) : (
        <Render node={node} isEditing={isEditing} theme={theme} linkedNote={linkedNote} c={latest.current} />
      )}
      <NodeLinks issueIds={extraLinks} />
      {frameTitle !== undefined ? <div className="pointer-events-none absolute bottom-full right-0 mb-0.5 max-w-2/3"><FrameLinkBadge title={frameTitle} /></div> : null}
      {RefRender && link?.refKind === "issue" && link.refId ? (
        <div className="pointer-events-auto absolute bottom-full right-0 mb-1"><MadeFromButton keys={madeFromKeys(made, link.refId)} label="from" /></div>
      ) : node.kind === "sticky" && link ? (
        <div className="pointer-events-auto absolute bottom-full right-0 mb-1"><MadeFromButton keys={madeIntoKeys(made, link.links)} label="into" /></div>
      ) : null}
      <NodeHandles node={node} isSelected={isSelected} isEditing={isEditing} showConnectHandles={showConnectHandles} />
    </div>
  );
});

type NodesLayerProps = Pick<CanvasController, "selectedNodeIds" | "editingNodeId" | "connectFromId" | "notesById"> & {
  /** The culled nodes in paint order (C17). */
  nodes: CanvasNode[];
  linkMeta: CanvasController["opStore"]["linkMeta"];
  typedMeta: CanvasController["opStore"]["typedMeta"];
  lowDetail: boolean;
  /** Every node on the board (not just the culled ones), for "made from". */
  allNodes: CanvasNode[];
};

/** undefined: no frame link; null: the linked frame is gone; else its title. */
export function frameTitleOf(frameKey: string | null | undefined, nodes: readonly CanvasNode[]): string | null | undefined {
  if (!frameKey) return undefined;
  const frame = nodes.find((n) => n.id === frameKey && n.kind === "frame");
  return frame ? frame.title : null;
}

/** Memoized: a pan that keeps the same culled set re-renders nothing here. */
export const NodesLayer = memo(function NodesLayer({ nodes, selectedNodeIds, editingNodeId, connectFromId, notesById, linkMeta, typedMeta, lowDetail, allNodes }: NodesLayerProps) {
  const indexed = allNodes;
  const built = useMemo(() => buildMadeFromIndex(indexed, linkMeta), [indexed, linkMeta]);
  // Keep one identity while the links are unchanged, so a drag does not re-render every card.
  const stable = useRef(built);
  if (stable.current.signature !== built.signature) stable.current = built;
  const made = stable.current;
  return (
    <>
      {nodes.map((node) => {
        const isSelected = selectedNodeIds.includes(node.id);
        const isEditing = editingNodeId === node.id;
        const typed = typedMeta?.get(node.id);
        const source = typed?.kind === "chart" ? typedMeta?.get(typed.data.tableKey) : undefined;
        return (
          <NodeView
            key={node.id}
            node={node}
            isSelected={isSelected}
            isEditing={isEditing}
            isConnectFrom={connectFromId === node.id}
            showConnectHandles={isSelected && selectedNodeIds.length === 1 && !isEditing}
            linkedNote={node.noteId ? notesById.get(node.noteId) : null}
            link={linkMeta.get(node.id)}
            typed={typed}
            chartTable={source?.kind === "table" ? source.data : undefined}
            lowDetail={lowDetail && !isEditing}
            frameTitle={frameTitleOf(linkMeta.get(node.id)?.frameKey, allNodes)}
            made={node.kind === "sticky" || typed?.kind === "kanban" || linkMeta.get(node.id)?.refKind === "issue" ? made : undefined}
          />
        );
      })}
    </>
  );
});
