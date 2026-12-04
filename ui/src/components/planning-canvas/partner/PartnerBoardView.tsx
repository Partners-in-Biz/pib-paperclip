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
      redacted: typed.redacted === true || (title === "" && content === "" && d.kind !== "frame" && !d.data),
    });
  }
  return out.sort((a, b) => a.zIndex - b.zIndex);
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
  const minX = Math.min(0, ...nodes.map((n) => n.x));
  const minY = Math.min(0, ...nodes.map((n) => n.y));
  const width = Math.max(0, ...nodes.map((n) => n.x + n.width)) - minX + PAD * 2;
  const height = Math.max(0, ...nodes.map((n) => n.y + n.height)) - minY + PAD * 2;
  return (
    <div data-testid="planning-canvas-partner-viewport" data-node-count={nodes.length} className="min-h-0 flex-1 overflow-auto">
      {nodes.length === 0 ? <p className="p-4 text-sm text-muted-foreground">This board has nothing you can see yet.</p> : null}
      <div className="relative" style={{ width, height }}>
        <div className="absolute left-0 top-0" style={{ transform: `translate(${PAD - minX}px, ${PAD - minY}px)` }}>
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
