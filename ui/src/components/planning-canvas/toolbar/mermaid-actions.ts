import {
  importMermaidFlowchart,
  planningCanvasToMermaid,
  PlanningCanvasImportError,
  type PlanningCanvasFormatItem,
  type PlanningCanvasItemInput,
} from "@paperclipai/shared";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";
import { createCanvasId } from "@/lib/planning-canvas-helpers";

/**
 * Wave 3 / 14b (plan B.10): two explicit actions, no live binding. "To shapes" reads the first
 * ```mermaid flowchart of a markdown node and adds it beside the node as one undo step; "To Mermaid"
 * writes the selected shapes, frames and connectors into a new markdown node beside them.
 */

const GAP = 80;
const FENCE = /```mermaid[^\n]*\n([\s\S]*?)```/;
/** Node kinds a flowchart can draw. Cards of other kinds are left out of "To Mermaid". */
const DRAWABLE = new Set(["sticky", "shape", "frame", "text"]);
const MD_SIZE = { width: 360, height: 280 };

export type MermaidActionResult = { ok: true; count: number } | { ok: false; message: string };

type Ctl = Pick<CanvasController, "opStore" | "nodes" | "selectedNodeIds" | "selectedConnectorId" | "setSelectedNodeIds">;

/** The first mermaid fence of a markdown node and the 1-based line of its first source line. */
export function mermaidFenceOf(markdown: string): { source: string; startLine: number } | null {
  const match = FENCE.exec(markdown);
  if (!match) return null;
  return { source: match[1]!, startLine: markdown.slice(0, match.index + match[0].indexOf("\n") + 1).split("\n").length };
}

/** The mermaid source of a markdown node, or null when the node holds none. */
export function mermaidSourceOf(c: Pick<CanvasController, "opStore">, nodeId: string): string | null {
  const meta = c.opStore.typedMeta.get(nodeId);
  return meta?.kind === "markdown" ? (mermaidFenceOf(meta.data.markdown)?.source ?? null) : null;
}

export function mermaidToShapes(c: Ctl, nodeId: string): MermaidActionResult {
  const meta = c.opStore.typedMeta.get(nodeId);
  const node = c.nodes.find((n) => n.id === nodeId);
  const fence = meta?.kind === "markdown" ? mermaidFenceOf(meta.data.markdown) : null;
  if (!node || !fence) return { ok: false, message: "This card holds no Mermaid flowchart." };
  let items: PlanningCanvasItemInput[];
  try {
    items = importMermaidFlowchart(fence.source, { at: { x: node.x + node.width + GAP, y: node.y }, keyPrefix: createCanvasId("mmd") });
  } catch (error) {
    if (error instanceof PlanningCanvasImportError) return { ok: false, message: `Line ${fence.startLine + error.line - 1}: ${error.reason}` };
    throw error;
  }
  const top = c.nodes.reduce((max, n) => Math.max(max, n.zIndex), 0);
  c.opStore.addItems(items.map((item) => (item.itemType === "node" ? { ...item, zIndex: item.zIndex + top } : item)));
  return { ok: true, count: items.length };
}

/** Whether "To Mermaid" has anything to write for the current selection. */
export function mermaidSelectionKeys(c: Pick<Ctl, "opStore" | "selectedNodeIds" | "selectedConnectorId">): string[] {
  const items = c.opStore.getItems();
  const keys = new Set(c.selectedNodeIds);
  const picked = c.selectedConnectorId ? items.get(c.selectedConnectorId) : undefined;
  if (picked?.itemType === "connector") {
    keys.add(String(picked.fields.fromKey));
    keys.add(String(picked.fields.toKey));
  }
  return [...keys].filter((key) => {
    const item = items.get(key);
    return item?.itemType === "node" && DRAWABLE.has(String(item.fields.kind));
  });
}

export function selectionToMermaid(c: Ctl): MermaidActionResult {
  const keys = mermaidSelectionKeys(c);
  if (keys.length === 0) return { ok: false, message: "Select shapes, frames or connectors first." };
  const store = c.opStore.getItems();
  const inside = new Set(keys);
  const format: PlanningCanvasFormatItem[] = [];
  let right = -Infinity;
  let top = Infinity;
  for (const key of keys) {
    const fields = store.get(key)!.fields as { x: number; y: number; width: number; zIndex?: number };
    right = Math.max(right, fields.x + fields.width);
    top = Math.min(top, fields.y);
    format.push({ key, itemType: "node", zIndex: fields.zIndex ?? 0, data: fields as never });
  }
  for (const [key, item] of store) {
    if (item.itemType === "connector" && inside.has(String(item.fields.fromKey)) && inside.has(String(item.fields.toKey))) {
      format.push({ key, itemType: "connector", zIndex: Number(item.fields.zIndex ?? 0), data: item.fields as never });
    }
  }
  const mermaid = planningCanvasToMermaid(format, {}).trimEnd();
  const key = createCanvasId("markdown");
  const topZ = c.nodes.reduce((max, n) => Math.max(max, n.zIndex), 0);
  c.opStore.addItem(key, {
    kind: "markdown",
    data: { markdown: `\`\`\`mermaid\n${mermaid}\n\`\`\`\n` },
    x: right + GAP, y: top, ...MD_SIZE, zIndex: topZ + 1, color: "slate", title: "Mermaid", content: "",
  });
  c.setSelectedNodeIds([key]);
  return { ok: true, count: format.length };
}
