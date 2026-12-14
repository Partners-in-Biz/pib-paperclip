// PAR-13933: moved verbatim from pages/PlanningCanvas.tsx; no behaviour change.
import { useMemo, useRef, useState } from "react";
import { useSearchParams } from "@/lib/router";
import { type PlanningCanvasSharedWithUs, type CanvasConnector, type CanvasNode, type CanvasNodeColor, type CanvasStroke, type PersonalNote } from "@paperclipai/shared";
import { type ToolMode } from "@/components/planning-canvas/canvas-constants";
import { type WorldRect } from "@/lib/planning-canvas-helpers";
import type { CanvasData } from "@/components/planning-canvas/state/useCanvasData";

export function useCanvasState(ctx: CanvasData) {
  const {
    boards,
  } = ctx;

  const [searchParams] = useSearchParams();
  const [activeBoardId, setActiveBoardId] = useState<string | null>(searchParams.get("board"));
  const activeBoard = useMemo(
    () => boards.find((b) => b.id === activeBoardId) ?? boards[0] ?? null,
    [boards, activeBoardId],
  );

  /** A board a partner company shared with us, open read-only instead of the editable board (M5c). */
  const [partnerBoard, setPartnerBoard] = useState<PlanningCanvasSharedWithUs | null>(null);

  // Local canvas state for 60fps interaction
  const [boardTitle, setBoardTitle] = useState("Canvas");
  const [nodes, setNodes] = useState<CanvasNode[]>([]);
  const [connectors, setConnectors] = useState<CanvasConnector[]>([]);
  const [strokes, setStrokes] = useState<CanvasStroke[]>([]);
  const [viewport, setViewport] = useState({ x: 40, y: 40, zoom: 1 });
  /** The board title has unsaved edits. Items save through the op store (PAR-13934). */
  const [dirty, setDirty] = useState(false);

  // Tool & interaction state
  const [tool, setTool] = useState<ToolMode>("select");
  /** The open comment thread: a node key, or `null` for the board-level thread (PAR-13936). */
  const [commentThread, setCommentThread] = useState<{ key: string | null } | null>(null);
  const [penColor, setPenColor] = useState<CanvasNodeColor>("blue");
  const [penHighlighter, setPenHighlighter] = useState(false);
  const [spacePressed, setSpacePressed] = useState(false);
  const [snapEnabled, setSnapEnabled] = useState(true);
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [selectedConnectorId, setSelectedConnectorId] = useState<string | null>(null);
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [connectFromId, setConnectFromId] = useState<string | null>(null);
  const [marqueeRect, setMarqueeRect] = useState<WorldRect | null>(null);
  const [dragConnect, setDragConnect] = useState<{
    fromNodeId: string;
    startX: number;
    startY: number;
    currX: number;
    currY: number;
  } | null>(null);
  const [activeStroke, setActiveStroke] = useState<CanvasStroke | null>(null);
  const [notesDrawerOpen, setNotesDrawerOpen] = useState(false);
  const [insertPanelOpen, setInsertPanelOpen] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [blueprintsOpen, setBlueprintsOpen] = useState(false);
  const [cheatSheetOpen, setCheatSheetOpen] = useState(false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [slidesOpen, setSlidesOpen] = useState(false);
  const [presentOpen, setPresentOpen] = useState(false);
  /** Right-click or long-press menu (C19), in viewport client coordinates. */
  const [contextMenu, setContextMenu] = useState<{ nodeId: string; x: number; y: number } | null>(null);
  /** "Ask about selection / this frame" (PAR-14278): keys the chat opens with. `seq` re-fires an identical ask. */
  const [chatAsk, setChatAsk] = useState<{ itemKeys: string[]; frameKey?: string; seq: number } | null>(null);
  /** Node key the Related panel is open for (PAR-14418). */
  const [relatedFor, setRelatedFor] = useState<string | null>(null);
  const [notesSearch, setNotesSearch] = useState("");
  const [boardSearch, setBoardSearch] = useState("");
  const [scheduleNote, setScheduleNote] = useState<PersonalNote | null>(null);

  const canvasRef = useRef<HTMLDivElement | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoCreatedRef = useRef(false);

  // Dragging refs
  const panDragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const marqueeStartRef = useRef<{ x: number; y: number } | null>(null);
  const activeStrokeRef = useRef<CanvasStroke | null>(null);
  const dragConnectRef = useRef<{
    fromNodeId: string;
    startX: number;
    startY: number;
    currX: number;
    currY: number;
  } | null>(null);
  const nodeDragRef = useRef<{
    startClientX: number;
    startClientY: number;
    movingIds: string[];
    origPositions: Map<string, { x: number; y: number }>;
  } | null>(null);
  const resizeDragRef = useRef<{
    nodeId: string;
    startClientX: number;
    startClientY: number;
    origW: number;
    origH: number;
  } | null>(null);

  return {
    partnerBoard,
    setPartnerBoard,
    activeBoardId,
    setActiveBoardId,
    activeBoard,
    boardTitle,
    setBoardTitle,
    nodes,
    setNodes,
    connectors,
    setConnectors,
    strokes,
    setStrokes,
    viewport,
    setViewport,
    dirty,
    setDirty,
    tool,
    setTool,
    commentThread,
    setCommentThread,
    penColor,
    setPenColor,
    penHighlighter,
    setPenHighlighter,
    spacePressed,
    setSpacePressed,
    snapEnabled,
    setSnapEnabled,
    selectedNodeIds,
    setSelectedNodeIds,
    selectedConnectorId,
    setSelectedConnectorId,
    editingNodeId,
    setEditingNodeId,
    connectFromId,
    setConnectFromId,
    marqueeRect,
    setMarqueeRect,
    dragConnect,
    setDragConnect,
    activeStroke,
    setActiveStroke,
    notesDrawerOpen,
    setNotesDrawerOpen,
    insertPanelOpen,
    setInsertPanelOpen,
    handoffOpen,
    setHandoffOpen,
    templatesOpen,
    setTemplatesOpen,
    blueprintsOpen,
    setBlueprintsOpen,
    cheatSheetOpen,
    setCheatSheetOpen,
    outlineOpen,
    slidesOpen,
    setSlidesOpen,
    presentOpen,
    setPresentOpen,
    setOutlineOpen,
    contextMenu,
    setContextMenu,
    chatAsk,
    setChatAsk,
    relatedFor,
    setRelatedFor,
    notesSearch,
    setNotesSearch,
    boardSearch,
    setBoardSearch,
    scheduleNote,
    setScheduleNote,
    canvasRef,
    saveTimerRef,
    autoCreatedRef,
    panDragRef,
    marqueeStartRef,
    activeStrokeRef,
    dragConnectRef,
    nodeDragRef,
    resizeDragRef,
  };
}

export type CanvasState = ReturnType<typeof useCanvasState>;
