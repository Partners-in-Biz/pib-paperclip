import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Hand,
  Lock,
  LogOut,
  Mic,
  MicOff,
  Minus,
  MousePointer2,
  PenLine,
  Plus,
  Square,
  StickyNote,
  Trash2,
  Type,
  WifiOff,
} from "lucide-react";
import type {
  PlanningCanvasGuestJoinResult,
  PlanningCanvasItem,
  PlanningCanvasOp,
} from "@paperclipai/shared";
import { planningCanvasGuestApi } from "@/api/planningCanvases";
import { CanvasRealtimeClient, type RealtimeStatus } from "@/components/planning-canvas/realtime/canvas-realtime-client";
import type {
  RealtimeActor,
  ServerMessage,
  VoicePresenceState,
  VoiceSignalKind,
} from "@/components/planning-canvas/realtime/realtime-protocol";
import {
  RealtimeView,
  initialsOf,
  peerColor,
  uniqueActors,
} from "@/components/planning-canvas/realtime/realtime-view";
import { CanvasVoiceControls } from "@/components/planning-canvas/voice/CanvasVoiceControls";
import { useCanvasVoice } from "@/components/planning-canvas/voice/useCanvasVoice";
import { Button } from "@/components/ui/button";
import { CANVAS_COLOR_THEMES } from "@/lib/planning-canvas-helpers";
import { cn } from "@/lib/utils";
import { buildSameOriginWebSocketUrl } from "@/lib/websocket-url";

type GuestTool = "select" | "hand" | "sticky" | "text" | "frame" | "pen";

interface GuestNode {
  key: string;
  kind: string;
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex: number;
  color: string;
  title: string;
  content: string;
  version: number;
  redacted: boolean;
}

interface Pt { x: number; y: number }
interface GuestLine { key: string; points: Pt[]; color: string; width: number; dashed: boolean }

const ACCESS_LABEL = { view: "View only", comment: "Can comment", edit: "Can edit" } as const;

export function parseGuestNodes(items: PlanningCanvasItem[]): GuestNode[] {
  const out: GuestNode[] = [];
  for (const item of items) {
    if (item.itemType !== "node" || item.deletedAt) continue;
    const d = item.data as unknown as Record<string, unknown>;
    const typed = d.data && typeof d.data === "object" ? (d.data as Record<string, unknown>) : {};
    const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
    out.push({
      key: item.key,
      kind: typeof d.kind === "string" ? d.kind : "sticky",
      x: num(d.x, 0),
      y: num(d.y, 0),
      width: Math.max(num(d.width, 220), 60),
      height: Math.max(num(d.height, 140), 36),
      zIndex: num(d.zIndex, 0),
      color: typeof d.color === "string" ? d.color : "amber",
      title: typeof d.title === "string" ? d.title : "",
      content: typeof d.content === "string" ? d.content : "",
      version: item.version,
      redacted: typed.redacted === true,
    });
  }
  return out.sort((a, b) => a.zIndex - b.zIndex);
}

function parseGuestLines(items: PlanningCanvasItem[], nodes: GuestNode[]): GuestLine[] {
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const out: GuestLine[] = [];
  for (const item of items) {
    if (item.deletedAt) continue;
    const d = item.data as unknown as Record<string, unknown>;
    const color = typeof d.color === "string" ? d.color : "amber";
    if (item.itemType === "connector") {
      const a = byKey.get(String(d.fromKey));
      const b = byKey.get(String(d.toKey));
      if (!a || !b) continue;
      out.push({
        key: item.key,
        points: [
          { x: a.x + a.width / 2, y: a.y + a.height / 2 },
          { x: b.x + b.width / 2, y: b.y + b.height / 2 },
        ],
        color: "",
        width: 2,
        dashed: d.dashed === true,
      });
    } else if (item.itemType === "stroke" && Array.isArray(d.points) && d.points.length > 1) {
      const points = (d.points as Pt[]).filter((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y));
      out.push({ key: item.key, points, color, width: typeof d.width === "number" ? d.width : 3, dashed: false });
    }
  }
  return out;
}

function guestLabelFor(actor: RealtimeActor): string {
  if (actor.label) return actor.label;
  if (actor.type === "agent") return "AI Agent";
  if (actor.type === "guest") return "Guest";
  return "Team member";
}

function makeGuestKey(prefix: string) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

interface GuestBoardViewProps {
  session: PlanningCanvasGuestJoinResult;
  onLeave: () => void;
}

export function GuestBoardView({ session, onLeave }: GuestBoardViewProps) {
  const canEdit = session.access === "edit";
  const [itemsByKey, setItemsByKey] = useState<Map<string, PlanningCanvasItem>>(() => new Map());
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [revoked, setRevoked] = useState(false);
  const [tool, setTool] = useState<GuestTool>(canEdit ? "select" : "hand");
  const [viewport, setViewport] = useState({ x: 80, y: 80, zoom: 1 });
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");
  const [draftContent, setDraftContent] = useState("");
  const [activeStroke, setActiveStroke] = useState<Pt[] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [status, setStatus] = useState<RealtimeStatus>("connecting");
  const [clientId, setClientId] = useState<string | null>(null);

  const canvasRef = useRef<HTMLDivElement | null>(null);
  const clientRef = useRef<CanvasRealtimeClient | null>(null);
  const signalListenersRef = useRef(new Set<(msg: Extract<ServerMessage, { type: "voice.signal" }>) => void>());
  const revisionRef = useRef(0);
  const dragStateRef = useRef<
    | { kind: "pan"; startX: number; startY: number; origX: number; origY: number }
    | { kind: "move"; key: string; startX: number; startY: number; origX: number; origY: number; lastX: number; lastY: number }
    | { kind: "pen"; points: Pt[] }
    | null
  >(null);

  const view = useMemo(() => new RealtimeView(), [session.boardId]);
  useEffect(() => () => view.dispose(), [view]);
  const { peers } = useSyncExternalStore(view.subscribe, view.getSnapshot, view.getSnapshot);

  const mergeItems = useCallback((incoming: PlanningCanvasItem[]) => {
    setItemsByKey((prev) => {
      const next = new Map(prev);
      for (const item of incoming) {
        if (item.deletedAt) next.delete(item.key);
        else next.set(item.key, item);
      }
      return next;
    });
  }, []);

  const loadBoard = useCallback(async () => {
    try {
      const data = await planningCanvasGuestApi.getBoard(session.guestToken);
      revisionRef.current = data.revision;
      const next = new Map<string, PlanningCanvasItem>();
      for (const item of data.items) {
        if (!item.deletedAt) next.set(item.key, item);
      }
      setItemsByKey(next);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not load board");
    } finally {
      setLoading(false);
    }
  }, [session.guestToken]);

  useEffect(() => {
    void loadBoard();
  }, [loadBoard]);

  const sendOps = useCallback(
    async (ops: PlanningCanvasOp[]) => {
      if (!canEdit || ops.length === 0) return;
      try {
        const res = await planningCanvasGuestApi.applyOps(session.guestToken, { ops });
        revisionRef.current = Math.max(revisionRef.current, res.revision);
        for (const r of res.results) {
          if (r.status === "conflict") {
            mergeItems([r.current]);
          }
        }
      } catch (err) {
        setNotice(err instanceof Error ? err.message : "Could not save change");
        void loadBoard();
      }
    },
    [canEdit, session.guestToken, mergeItems, loadBoard],
  );

  // Realtime WebSocket for live cursors, selections, edits, and WebRTC voice signaling.
  useEffect(() => {
    const wsUrl = buildSameOriginWebSocketUrl(`/api/canvas-guest/ws?token=${encodeURIComponent(session.guestToken)}`);
    const client = new CanvasRealtimeClient({
      url: wsUrl,
      onStatus: (next) => {
        setStatus(next);
        if (next !== "live") {
          setClientId(null);
          view.clearPeers();
        }
      },
      onMessage: (message) => {
        if (message.type === "ops.applied") {
          revisionRef.current = Math.max(revisionRef.current, message.revision);
          if (message.truncated) void loadBoard();
          else mergeItems(message.items);
        } else if (message.type === "resync") {
          void loadBoard();
        } else if (message.type === "access.revoked") {
          setRevoked(true);
        } else if (message.type === "voice.signal") {
          for (const listener of signalListenersRef.current) listener(message);
        } else {
          if (message.type === "presence.snapshot") setClientId(message.clientId);
          view.applyPresence(message);
        }
      },
    });
    clientRef.current = client;
    client.start();
    return () => {
      client.stop();
      if (clientRef.current === client) clientRef.current = null;
    };
  }, [session.guestToken, view, mergeItems, loadBoard]);

  // Send selection & viewport presence.
  useEffect(() => {
    clientRef.current?.setPresence({
      selection: selectedKey ? [selectedKey] : [],
      viewport,
    });
  }, [selectedKey, viewport]);

  // Voice huddle hook.
  const sendSignal = useCallback((toClientId: string, kind: VoiceSignalKind, payload: unknown) => {
    return clientRef.current?.sendSignal(toClientId, kind, payload) ?? false;
  }, []);
  const subscribeSignal = useCallback((listener: (msg: Extract<ServerMessage, { type: "voice.signal" }>) => void) => {
    signalListenersRef.current.add(listener);
    return () => {
      signalListenersRef.current.delete(listener);
    };
  }, []);
  const setVoicePresence = useCallback((voice: VoicePresenceState | undefined) => {
    clientRef.current?.setPresence({ voice });
  }, []);

  const voice = useCanvasVoice({
    enabled: session.allowVoice && !revoked,
    clientId,
    peers,
    iceServers: session.iceServers,
    sendSignal,
    subscribeSignal,
    setVoicePresence,
    onError: (msg) => setNotice(msg),
  });

  const handleLeave = useCallback(() => {
    voice.leaveVoice();
    void planningCanvasGuestApi.leave(session.guestToken);
    onLeave();
  }, [voice, session.guestToken, onLeave]);

  const items = useMemo(() => [...itemsByKey.values()], [itemsByKey]);
  const nodes = useMemo(() => parseGuestNodes(items), [items]);
  const lines = useMemo(() => parseGuestLines(items, nodes), [items, nodes]);
  const nodeByKey = useMemo(() => new Map(nodes.map((n) => [n.key, n])), [nodes]);
  const actors = useMemo(() => uniqueActors(peers), [peers]);
  const remoteRecording = useMemo(() => peers.some((p) => p.recording === true), [peers]);

  const screenToWorld = useCallback(
    (clientX: number, clientY: number): Pt => {
      const rect = canvasRef.current?.getBoundingClientRect();
      const left = rect?.left ?? 0;
      const top = rect?.top ?? 0;
      return {
        x: (clientX - left - viewport.x) / viewport.zoom,
        y: (clientY - top - viewport.y) / viewport.zoom,
      };
    },
    [viewport],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const world = screenToWorld(e.clientX, e.clientY);
      clientRef.current?.setPresence({ cursor: world });

      const drag = dragStateRef.current;
      if (!drag) return;
      if (drag.kind === "pan") {
        setViewport((vp) => ({
          ...vp,
          x: drag.origX + (e.clientX - drag.startX),
          y: drag.origY + (e.clientY - drag.startY),
        }));
      } else if (drag.kind === "move") {
        const dx = (e.clientX - drag.startX) / viewport.zoom;
        const dy = (e.clientY - drag.startY) / viewport.zoom;
        drag.lastX = Math.round(drag.origX + dx);
        drag.lastY = Math.round(drag.origY + dy);
        setItemsByKey((prev) => {
          const item = prev.get(drag.key);
          if (!item) return prev;
          const next = new Map(prev);
          next.set(drag.key, {
            ...item,
            data: { ...(item.data as unknown as Record<string, unknown>), x: drag.lastX, y: drag.lastY } as PlanningCanvasItem["data"],
          });
          return next;
        });
      } else if (drag.kind === "pen") {
        drag.points.push(world);
        setActiveStroke([...drag.points]);
      }
    },
    [screenToWorld, viewport.zoom],
  );

  const handlePointerUp = useCallback(() => {
    const drag = dragStateRef.current;
    dragStateRef.current = null;
    if (!drag) return;
    if (drag.kind === "move" && (drag.lastX !== drag.origX || drag.lastY !== drag.origY)) {
      void sendOps([{ op: "update", key: drag.key, set: { x: drag.lastX, y: drag.lastY } }]);
    } else if (drag.kind === "pen" && drag.points.length > 1) {
      const key = makeGuestKey("stroke");
      const strokeData = { points: drag.points, color: "blue", width: 3 };
      const nowIso = new Date().toISOString();
      const optimistic: PlanningCanvasItem = {
        key,
        itemType: "stroke",
        kind: null,
        data: strokeData as unknown as PlanningCanvasItem["data"],
        zIndex: 0,
        version: 1,
        fieldVersions: {},
        revision: revisionRef.current,
        deletedAt: null,
        deletedWithKey: null,
        createdAt: nowIso,
        updatedAt: nowIso,
        updatedByAgentId: null,
        updatedByUserId: null,
      };
      mergeItems([optimistic]);
      setActiveStroke(null);
      void sendOps([{ op: "add", item: { key, itemType: "stroke", ...strokeData } as unknown as PlanningCanvasOp & { op: "add" } extends { item: infer I } ? I : never }]);
    } else {
      setActiveStroke(null);
    }
  }, [sendOps, mergeItems]);

  const handleCanvasPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button === 1 || tool === "hand" || !canEdit) {
        dragStateRef.current = { kind: "pan", startX: e.clientX, startY: e.clientY, origX: viewport.x, origY: viewport.y };
        return;
      }
      if (tool === "pen") {
        const pt = screenToWorld(e.clientX, e.clientY);
        dragStateRef.current = { kind: "pen", points: [pt] };
        setActiveStroke([pt]);
        return;
      }
      if (tool === "sticky" || tool === "text" || tool === "frame") {
        const pt = screenToWorld(e.clientX, e.clientY);
        const key = makeGuestKey(tool);
        const width = tool === "frame" ? 360 : 220;
        const height = tool === "frame" ? 240 : tool === "text" ? 80 : 140;
        const maxZ = nodes.reduce((m, n) => Math.max(m, n.zIndex), 0) + 1;
        const fields = {
          key,
          itemType: "node" as const,
          kind: tool,
          x: Math.round(pt.x - width / 2),
          y: Math.round(pt.y - height / 2),
          width,
          height,
          zIndex: maxZ,
          color: tool === "sticky" ? "amber" : tool === "frame" ? "slate" : "blue",
          title: tool === "frame" ? "Section" : "",
          content: tool === "sticky" ? "New note" : tool === "text" ? "Text" : "",
        };
        const nowIso = new Date().toISOString();
        const optimistic: PlanningCanvasItem = {
          key,
          itemType: "node",
          kind: tool,
          data: fields as unknown as PlanningCanvasItem["data"],
          zIndex: maxZ,
          version: 1,
          fieldVersions: {},
          revision: revisionRef.current,
          deletedAt: null,
          deletedWithKey: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          updatedByAgentId: null,
          updatedByUserId: null,
        };
        mergeItems([optimistic]);
        setSelectedKey(key);
        setTool("select");
        void sendOps([{ op: "add", item: fields as unknown as Extract<PlanningCanvasOp, { op: "add" }>["item"] }]);
        return;
      }
      setSelectedKey(null);
      setEditingKey(null);
      dragStateRef.current = { kind: "pan", startX: e.clientX, startY: e.clientY, origX: viewport.x, origY: viewport.y };
    },
    [tool, canEdit, viewport, screenToWorld, nodes, mergeItems, sendOps],
  );

  const commitEdit = useCallback(() => {
    if (!editingKey) return;
    const node = nodeByKey.get(editingKey);
    const key = editingKey;
    setEditingKey(null);
    if (!node || node.redacted) return;
    if (draftTitle === node.title && draftContent === node.content) return;
    setItemsByKey((prev) => {
      const item = prev.get(key);
      if (!item) return prev;
      const next = new Map(prev);
      next.set(key, {
        ...item,
        data: { ...(item.data as unknown as Record<string, unknown>), title: draftTitle, content: draftContent } as PlanningCanvasItem["data"],
      });
      return next;
    });
    void sendOps([{ op: "update", key, baseVersion: node.version, set: { title: draftTitle, content: draftContent } }]);
  }, [editingKey, nodeByKey, draftTitle, draftContent, sendOps]);

  const deleteSelected = useCallback(() => {
    if (!selectedKey || !canEdit) return;
    const node = nodeByKey.get(selectedKey);
    if (!node || node.redacted) return;
    const key = selectedKey;
    setSelectedKey(null);
    setItemsByKey((prev) => {
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
    void sendOps([{ op: "delete", key }]);
  }, [selectedKey, canEdit, nodeByKey, sendOps]);

  const inverse = 1 / viewport.zoom;

  if (revoked) {
    return (
      <div className="flex h-screen flex-col items-center justify-center bg-background p-6 text-center">
        <div className="max-w-md rounded-xl border border-border bg-card p-6 shadow-sm">
          <Lock className="mx-auto mb-3 size-8 text-muted-foreground" />
          <h1 className="text-base font-semibold text-foreground">Session link ended</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            This invite link was revoked or expired by the host. You can close this window now.
          </p>
          <Button type="button" variant="outline" className="mt-4" onClick={onLeave}>
            Back to join screen
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background select-none" data-testid="planning-canvas-guest-view">
      {/* Guest Top Bar */}
      <header className="z-20 flex flex-wrap items-center justify-between gap-2 border-b border-border bg-background/95 px-3 py-1.5 backdrop-blur-xs">
        <div className="flex min-w-0 items-center gap-2">
          <span className="rounded-md bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary">
            {session.companyName}
          </span>
          <h1 className="truncate text-sm font-semibold text-foreground">{session.boardTitle}</h1>
          <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
            {ACCESS_LABEL[session.access]}
          </span>
        </div>

        <div className="flex items-center gap-2">
          {status === "reconnecting" ? (
            <span className="inline-flex items-center gap-1 text-xs text-amber-500">
              <WifiOff className="size-3.5" /> Reconnecting…
            </span>
          ) : null}

          <CanvasVoiceControls
            voice={voice}
            allowVoice={session.allowVoice}
            remoteRecording={remoteRecording}
          />

          {/* Presence avatars */}
          {actors.length > 0 ? (
            <div className="flex -space-x-1.5" data-testid="guest-presence-avatars">
              {actors.slice(0, 5).map((actor) => {
                const label = guestLabelFor(actor);
                const actorPeers = peers.filter((p) => p.actor.type === actor.type && p.actor.id === actor.id);
                const inVoice = actorPeers.some((p) => p.voice?.joined);
                const speaking = actorPeers.some((p) => p.voice?.joined && p.voice.speaking && !p.voice.muted);
                const muted = inVoice && actorPeers.every((p) => !p.voice?.joined || p.voice.muted);
                return (
                  <span
                    key={`${actor.type}:${actor.id}`}
                    title={label}
                    className={cn(
                      "relative inline-flex size-6 items-center justify-center rounded-full text-xs font-semibold text-white ring-2",
                      peerColor(actor).solid,
                      speaking ? "ring-emerald-400" : "ring-background",
                    )}
                  >
                    {initialsOf(label)}
                    {inVoice ? (
                      <span
                        className={cn(
                          "absolute -bottom-0.5 -right-0.5 flex size-3 items-center justify-center rounded-full border border-background",
                          muted ? "bg-muted text-muted-foreground" : "bg-emerald-500 text-white",
                        )}
                      >
                        {muted ? <MicOff className="size-2" /> : <Mic className="size-2" />}
                      </span>
                    ) : null}
                  </span>
                );
              })}
            </div>
          ) : null}

          <span className="hidden text-xs text-muted-foreground sm:inline">
            Joined as <strong className="font-medium text-foreground">{session.guestName}</strong>
          </span>

          <Button type="button" size="xs" variant="outline" onClick={handleLeave}>
            <LogOut className="size-3.5" />
            <span className="max-sm:sr-only">Leave</span>
          </Button>
        </div>
      </header>

      {notice ? (
        <div className="flex items-center justify-between bg-amber-500/15 px-3 py-1.5 text-xs text-amber-700 dark:text-amber-300">
          <span>{notice}</span>
          <button type="button" className="underline" onClick={() => setNotice(null)}>
            Dismiss
          </button>
        </div>
      ) : null}

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {/* Focused Guest Toolbar (Edit mode only) */}
        {canEdit ? (
          <div className="z-20 m-2 flex flex-col gap-1 self-start rounded-xl border border-border bg-background/95 p-1 shadow-sm backdrop-blur-xs">
            {(
              [
                ["select", MousePointer2, "Select & move"],
                ["hand", Hand, "Pan canvas"],
                ["sticky", StickyNote, "Add sticky note"],
                ["text", Type, "Add text"],
                ["frame", Square, "Add frame"],
                ["pen", PenLine, "Freehand pen"],
              ] as const
            ).map(([id, Icon, label]) => (
              <Button
                key={id}
                type="button"
                size="icon-sm"
                variant={tool === id ? "secondary" : "ghost"}
                title={label}
                aria-label={label}
                onClick={() => setTool(id)}
              >
                <Icon className="size-4" />
              </Button>
            ))}
            {selectedKey && !nodeByKey.get(selectedKey)?.redacted ? (
              <>
                <div className="my-0.5 h-px bg-border" />
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  className="text-destructive hover:text-destructive"
                  title="Delete selected item"
                  aria-label="Delete selected item"
                  onClick={deleteSelected}
                >
                  <Trash2 className="size-4" />
                </Button>
              </>
            ) : null}
          </div>
        ) : null}

        {/* Infinite Canvas */}
        <div
          ref={canvasRef}
          data-testid="planning-canvas-guest-viewport"
          onPointerDown={handleCanvasPointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={() => {
            clientRef.current?.setPresence({ cursor: null });
            handlePointerUp();
          }}
          onWheel={(e) => {
            if (e.ctrlKey || e.metaKey) {
              e.preventDefault();
              const factor = e.deltaY < 0 ? 1.08 : 0.92;
              setViewport((vp) => ({ ...vp, zoom: Math.min(3, Math.max(0.25, vp.zoom * factor)) }));
            } else {
              setViewport((vp) => ({ ...vp, x: vp.x - e.deltaX, y: vp.y - e.deltaY }));
            }
          }}
          className={cn(
            "relative flex-1 touch-none overflow-hidden",
            tool === "hand" || !canEdit ? "cursor-grab active:cursor-grabbing" : tool === "select" ? "cursor-default" : "cursor-crosshair",
          )}
          style={{
            backgroundImage:
              "radial-gradient(circle, color-mix(in oklab, var(--border) 85%, transparent) 1.25px, transparent 1.25px)",
            backgroundSize: `${24 * viewport.zoom}px ${24 * viewport.zoom}px`,
            backgroundPosition: `${viewport.x}px ${viewport.y}px`,
          }}
        >
          {loading ? (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">Loading canvas…</div>
          ) : loadError ? (
            <div className="flex h-full items-center justify-center text-sm text-destructive">{loadError}</div>
          ) : (
            <div
              className="pointer-events-none absolute left-0 top-0 origin-top-left"
              style={{ transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.zoom})` }}
            >
              {/* Connectors and strokes */}
              <svg className="pointer-events-none absolute left-0 top-0 overflow-visible" width={1} height={1} aria-hidden="true">
                {lines.map((l) => {
                  const theme = l.color ? (CANVAS_COLOR_THEMES[l.color as keyof typeof CANVAS_COLOR_THEMES] ?? CANVAS_COLOR_THEMES.amber) : null;
                  return (
                    <polyline
                      key={l.key}
                      points={l.points.map((p) => `${p.x},${p.y}`).join(" ")}
                      fill="none"
                      strokeWidth={l.width}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeDasharray={l.dashed ? "6 4" : undefined}
                      className={theme ? undefined : "stroke-muted-foreground"}
                      style={theme ? { stroke: theme.strokeHex } : undefined}
                    />
                  );
                })}
                {activeStroke && activeStroke.length > 1 ? (
                  <polyline
                    points={activeStroke.map((p) => `${p.x},${p.y}`).join(" ")}
                    fill="none"
                    strokeWidth={3}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    style={{ stroke: CANVAS_COLOR_THEMES.blue.strokeHex }}
                  />
                ) : null}
              </svg>

              {/* Nodes */}
              {nodes.map((node) => {
                const theme = CANVAS_COLOR_THEMES[node.color as keyof typeof CANVAS_COLOR_THEMES] ?? CANVAS_COLOR_THEMES.amber;
                const isSelected = selectedKey === node.key;
                const isEditing = editingKey === node.key;
                return (
                  <div
                    key={node.key}
                    data-testid={node.redacted ? "planning-canvas-guest-private-card" : "planning-canvas-guest-card"}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      if (isEditing) return;
                      setSelectedKey(node.key);
                      if (canEdit && tool === "select" && !node.redacted) {
                        dragStateRef.current = {
                          kind: "move",
                          key: node.key,
                          startX: e.clientX,
                          startY: e.clientY,
                          origX: node.x,
                          origY: node.y,
                          lastX: node.x,
                          lastY: node.y,
                        };
                      }
                    }}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      if (!canEdit || node.redacted) return;
                      setEditingKey(node.key);
                      setDraftTitle(node.title);
                      setDraftContent(node.content);
                    }}
                    className={cn(
                      "pointer-events-auto absolute overflow-hidden rounded-lg border p-2.5 text-xs shadow-xs",
                      node.redacted
                        ? "border-dashed border-border bg-muted/80 text-muted-foreground"
                        : `${theme.stickyBg} ${theme.stickyBorder} ${theme.stickyText}`,
                      isSelected && "ring-2 ring-primary ring-offset-1 ring-offset-background",
                    )}
                    style={{ left: node.x, top: node.y, width: node.width, height: node.height, zIndex: node.zIndex }}
                  >
                    {node.redacted ? (
                      <span className="flex items-center gap-1.5">
                        <Lock className="size-3.5 shrink-0" />
                        Private card
                      </span>
                    ) : isEditing ? (
                      <div className="flex h-full flex-col gap-1" onPointerDown={(e) => e.stopPropagation()}>
                        <input
                          type="text"
                          value={draftTitle}
                          onChange={(e) => setDraftTitle(e.target.value)}
                          placeholder="Title"
                          className="w-full rounded bg-background/60 px-1.5 py-0.5 text-xs font-semibold outline-none"
                          autoFocus
                          onKeyDown={(e) => {
                            if (e.key === "Escape") commitEdit();
                          }}
                        />
                        <textarea
                          value={draftContent}
                          onChange={(e) => setDraftContent(e.target.value)}
                          placeholder="Write here…"
                          className="min-h-0 flex-1 resize-none rounded bg-background/60 p-1.5 text-xs outline-none"
                          onBlur={commitEdit}
                        />
                      </div>
                    ) : (
                      <>
                        {node.kind === "poll" || node.kind === "timer" ? (
                          <div data-testid="guest-engage-card" className="text-muted-foreground">{node.kind === "poll" ? "Sign in to answer" : "Timer"}</div>
                        ) : null}
                        {node.title ? <div className="truncate font-semibold">{node.title}</div> : null}
                        {node.content ? <div className="mt-0.5 whitespace-pre-wrap break-words">{node.content}</div> : null}
                      </>
                    )}
                  </div>
                );
              })}

              {/* Remote selections + cursors */}
              <div className="pointer-events-none absolute left-0 top-0" style={{ zIndex: 1_000_000 }}>
                {peers.flatMap((peer) =>
                  peer.selection.map((key) => {
                    const node = nodeByKey.get(key);
                    if (!node) return null;
                    return (
                      <div
                        key={`sel:${peer.clientId}:${key}`}
                        className={cn("absolute rounded-lg ring-2 ring-offset-2 ring-offset-background", peerColor(peer.actor).ring)}
                        style={{ left: node.x, top: node.y, width: node.width, height: node.height }}
                      />
                    );
                  }),
                )}
                {peers.map((peer) => {
                  if (!peer.cursor) return null;
                  const color = peerColor(peer.actor);
                  const inVoice = Boolean(peer.voice?.joined);
                  const speaking = inVoice && Boolean(peer.voice?.speaking) && !peer.voice?.muted;
                  const muted = inVoice && Boolean(peer.voice?.muted);
                  return (
                    <div
                      key={`cursor:${peer.clientId}`}
                      data-testid="planning-canvas-remote-cursor"
                      className="absolute left-0 top-0 origin-top-left transition-transform duration-75 ease-linear"
                      style={{ transform: `translate3d(${peer.cursor.x}px, ${peer.cursor.y}px, 0) scale(${inverse})` }}
                    >
                      <MousePointer2 aria-hidden className={cn("size-4 fill-current", color.text)} />
                      <span
                        className={cn(
                          "ml-3 inline-flex max-w-48 items-center gap-1 truncate whitespace-nowrap rounded-md px-1.5 py-0.5 text-xs font-medium text-white shadow-sm",
                          color.solid,
                          speaking && "ring-2 ring-emerald-300",
                        )}
                      >
                        {inVoice ? (muted ? <MicOff className="size-3 shrink-0 opacity-80" /> : <Mic className="size-3 shrink-0" />) : null}
                        <span className="truncate">{guestLabelFor(peer.actor)}</span>
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Zoom Controls */}
          <div className="absolute bottom-3 right-3 z-20 flex items-center gap-1 rounded-lg border border-border bg-background/95 p-1 shadow-sm">
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="Zoom out"
              onClick={() => setViewport((vp) => ({ ...vp, zoom: Math.max(0.25, vp.zoom / 1.15) }))}
            >
              <Minus className="size-3.5" />
            </Button>
            <span className="w-10 text-center text-xs tabular-nums text-muted-foreground">
              {Math.round(viewport.zoom * 100)}%
            </span>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="Zoom in"
              onClick={() => setViewport((vp) => ({ ...vp, zoom: Math.min(3, vp.zoom * 1.15) }))}
            >
              <Plus className="size-3.5" />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
