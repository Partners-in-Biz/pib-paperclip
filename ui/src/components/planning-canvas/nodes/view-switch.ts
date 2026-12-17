import type { CanvasNode, PlanningCanvasIssueQuery, PlanningCanvasKanbanData, PlanningCanvasTableData, PlanningCanvasTimelineData } from "@paperclipai/shared";
import type { NodeLinkMeta } from "@/components/planning-canvas/nodes/link-meta";
import type { TypedNodeMeta } from "@/components/planning-canvas/nodes/typed-meta";

/** The three views of one issue query (PAR-14257 D 16): kanban `source`, table `query`, timeline `source`. */
export type ViewKind = "kanban" | "table" | "timeline";
export const VIEW_KINDS: ViewKind[] = ["kanban", "table", "timeline"];
export type ViewData = PlanningCanvasKanbanData | PlanningCanvasTableData | PlanningCanvasTimelineData;

/** The issue query a node is bound to, or null when it has none (static or connector table, projects timeline, other kinds). */
export function viewQueryOf(meta: TypedNodeMeta | null | undefined): PlanningCanvasIssueQuery | null {
  if (!meta) return null;
  if (meta.kind === "kanban") return meta.data.source;
  if (meta.kind === "table") return meta.data.query ?? null;
  if (meta.kind === "timeline") return meta.data.source.kind === "issues" ? meta.data.source : null;
  return null;
}

/** The views a node can switch to: none unless it is bound to a query, and never its own kind. */
export function switchTargets(meta: TypedNodeMeta | null | undefined): ViewKind[] {
  return viewQueryOf(meta) ? VIEW_KINDS.filter((kind) => kind !== meta!.kind) : [];
}

/** Columns of a query-bound table. The node draws these four itself; the stored columns only keep the data valid. */
export const QUERY_TABLE_COLUMNS: PlanningCanvasTableData["columns"] = [
  { id: "title", name: "Title", type: "text" },
  { id: "status", name: "Status", type: "status" },
  { id: "assignee", name: "Assignee", type: "person" },
  { id: "priority", name: "Priority", type: "text" },
];

export const QUERY_TABLE_COLUMN_IDS: ReadonlySet<string> = new Set(QUERY_TABLE_COLUMNS.map((column) => column.id));

/** The `kind` and `data` of one update op that shows the same query as `to`. The query object is passed through untouched. */
export function switchView(meta: TypedNodeMeta, to: ViewKind): { kind: ViewKind; data: ViewData } | null {
  const query = viewQueryOf(meta);
  if (!query || meta.kind === to) return null;
  if (to === "kanban") return { kind: to, data: { source: query, groupBy: "status", collapsed: [] } };
  if (to === "timeline") return { kind: to, data: { source: query, scale: "week" } };
  return { kind: to, data: { columns: QUERY_TABLE_COLUMNS, rows: [], query } };
}

/** Stickies that carry a link to an issue, and the cards (issue nodes) of an issue, on one board. Nothing here is stored. */
export interface MadeFromIndex {
  /** issue id to the keys of the stickies linking it */
  from: ReadonlyMap<string, string[]>;
  /** issue id to the keys of the issue nodes showing it */
  cards: ReadonlyMap<string, string[]>;
  signature: string;
}

export function buildMadeFromIndex(nodes: readonly Pick<CanvasNode, "id" | "kind">[], linkMeta: ReadonlyMap<string, NodeLinkMeta>): MadeFromIndex {
  const from = new Map<string, string[]>();
  const cards = new Map<string, string[]>();
  const push = (map: Map<string, string[]>, id: string, key: string) => map.set(id, [...(map.get(id) ?? []), key]);
  for (const node of nodes) {
    const meta = linkMeta.get(node.id);
    if (!meta) continue;
    if (node.kind === "sticky") for (const id of new Set(meta.links)) push(from, id, node.id);
    else if (meta.refKind === "issue" && meta.refId) push(cards, meta.refId, node.id);
  }
  const signature = JSON.stringify([[...from], [...cards]]);
  return { from, cards, signature };
}

const EMPTY: string[] = [];
export const madeFromKeys = (index: MadeFromIndex | undefined, issueId: string) => index?.from.get(issueId) ?? EMPTY;
/** Cards a sticky was made into: the issue nodes for any issue it links. */
export function madeIntoKeys(index: MadeFromIndex | undefined, links: readonly string[]): string[] {
  return [...new Set(links.flatMap((id) => index?.cards.get(id) ?? EMPTY))];
}
