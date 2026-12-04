import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Lock } from "lucide-react";
import type { PlanningCanvasItem, PlanningCanvasSharedWithUs } from "@paperclipai/shared";
import { planningCanvasesApi, type PlanningCanvasBoardWithItems } from "@/api/planningCanvases";
import { SharedWithUsMenu } from "@/components/planning-canvas/partner/SharedWithUsMenu";
import { Button } from "@/components/ui/button";
import { CANVAS_COLOR_THEMES } from "@/lib/planning-canvas-helpers";
import { queryKeys } from "@/lib/queryKeys";

const ACCESS_LABEL = { view: "View only", comment: "Can comment", edit: "Can edit" } as const;
const PAD = 32;

interface PartnerNode {
  key: string;
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex: number;
  color: string;
  title: string;
  content: string;
  redacted: boolean;
}

/** Partner-visible nodes. A redacted item (entity or plugin card, connector-fed table) is a private card, never an error. */
export function partnerNodes(items: PlanningCanvasItem[]): PartnerNode[] {
  const out: PartnerNode[] = [];
  for (const item of items) {
    if (item.itemType !== "node" || item.deletedAt) continue;
    const d = item.data as unknown as Record<string, unknown>;
    const typed = d.data && typeof d.data === "object" ? (d.data as Record<string, unknown>) : {};
    const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
    const title = typeof d.title === "string" ? d.title : "";
    const content = typeof d.content === "string" ? d.content : "";
    out.push({
      key: item.key,
      x: num(d.x, 0),
      y: num(d.y, 0),
      width: Math.max(num(d.width, 200), 40),
      height: Math.max(num(d.height, 120), 24),
      zIndex: num(d.zIndex, 0),
      color: typeof d.color === "string" ? d.color : "amber",
      title,
      content,
      redacted: typed.redacted === true,
    });
  }
  return out.sort((a, b) => a.zIndex - b.zIndex);
}

interface Pt { x: number; y: number }
interface PartnerLine { key: string; points: Pt[]; color: string; width: number; dashed: boolean }

/** Connectors (a line between two cards) and pen strokes, as the server keeps them for a partner. */
export function partnerLines(items: PlanningCanvasItem[], nodes: PartnerNode[]): PartnerLine[] {
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const out: PartnerLine[] = [];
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
        points: [{ x: a.x + a.width / 2, y: a.y + a.height / 2 }, { x: b.x + b.width / 2, y: b.y + b.height / 2 }],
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

/** One read-only card. Redacted cards show a neutral placeholder. */
export function PartnerNodeCard({ node }: { node: PartnerNode }) {
  const theme = CANVAS_COLOR_THEMES[node.color as keyof typeof CANVAS_COLOR_THEMES] ?? CANVAS_COLOR_THEMES.amber;
  return (
    <div
      data-testid={node.redacted ? "planning-canvas-partner-private-card" : "planning-canvas-partner-card"}
      className={`absolute overflow-hidden rounded-md border p-2 text-xs ${
        node.redacted ? "border-dashed border-border bg-muted text-muted-foreground" : `${theme.stickyBg} ${theme.stickyBorder} ${theme.stickyText}`
      }`}
      style={{ left: node.x, top: node.y, width: node.width, height: node.height, zIndex: node.zIndex }}
    >
      {node.redacted ? (
        <span className="flex items-center gap-1.5">
          <Lock className="size-3.5 shrink-0" />
          Private card
        </span>
      ) : (
        <>
          {node.title ? <div className="truncate font-semibold">{node.title}</div> : null}
          {node.content ? <div className="whitespace-pre-wrap break-words">{node.content}</div> : null}
        </>
      )}
    </div>
  );
}

/** The read-only world (scrolls both ways); split out so tests and the evidence harness render it without data loading. */
export function PartnerBoardCanvas({ items }: { items: PlanningCanvasItem[] }) {
  const nodes = partnerNodes(items);
  const lines = partnerLines(items, nodes);
  const xs = [...nodes.flatMap((n) => [n.x, n.x + n.width]), ...lines.flatMap((l) => l.points.map((p) => p.x)), 0];
  const ys = [...nodes.flatMap((n) => [n.y, n.y + n.height]), ...lines.flatMap((l) => l.points.map((p) => p.y)), 0];
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const width = Math.max(...xs) - minX + PAD * 2;
  const height = Math.max(...ys) - minY + PAD * 2;
  return (
    <div data-testid="planning-canvas-partner-viewport" data-node-count={nodes.length} className="min-h-0 flex-1 overflow-auto">
      {nodes.length === 0 ? <p className="p-4 text-sm text-muted-foreground">This board has nothing you can see yet.</p> : null}
      <div className="relative" style={{ width, height }}>
        <div className="absolute left-0 top-0" style={{ transform: `translate(${PAD - minX}px, ${PAD - minY}px)` }}>
          <svg className="pointer-events-none absolute left-0 top-0 overflow-visible" width={1} height={1} aria-hidden="true" data-testid="planning-canvas-partner-lines">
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
          </svg>
          {nodes.map((n) => (
            <PartnerNodeCard key={n.key} node={n} />
          ))}
        </div>
      </div>
    </div>
  );
}

/** A board another company shared with us: read-only until partner edits land (M5b). */
export function PartnerBoardView({
  companyId,
  shared,
  onOpen,
  onClose,
}: {
  companyId: string;
  shared: PlanningCanvasSharedWithUs;
  onOpen: (board: PlanningCanvasSharedWithUs) => void;
  onClose: () => void;
}) {
  const { data, isLoading, error } = useQuery<PlanningCanvasBoardWithItems>({
    queryKey: queryKeys.planningCanvases.detail(shared.companyId, shared.id),
    queryFn: () => planningCanvasesApi.get(shared.companyId, shared.id),
    retry: false,
    refetchOnWindowFocus: false,
  });
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="planning-canvas-partner-view">
      <div className="flex flex-wrap items-center gap-2 border-b border-border bg-background px-4 py-2 max-md:px-3">
        <Button type="button" size="xs" variant="outline" onClick={onClose}>
          <ArrowLeft className="size-3.5" />
          My boards
        </Button>
        <SharedWithUsMenu companyId={companyId} activeId={shared.id} onOpen={onOpen} />
        <span className="min-w-0 truncate text-xs font-medium text-foreground">{shared.title}</span>
        <span className="text-xs text-muted-foreground">
          Shared by {shared.companyName} · {ACCESS_LABEL[shared.access]} · read-only
        </span>
      </div>
      {isLoading ? <p className="p-4 text-sm text-muted-foreground">Loading…</p> : null}
      {error ? <p role="alert" className="p-4 text-sm text-destructive">This board is no longer shared with you.</p> : null}
      {data ? <PartnerBoardCanvas items={data.items} /> : null}
    </div>
  );
}
