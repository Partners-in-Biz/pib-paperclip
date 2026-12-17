import { describe, expect, it } from "vitest";
import { planningCanvasToMermaid, type PlanningCanvasFormatItem } from "./planning-canvas-format.js";
import { importMermaidFlowchart } from "./planning-canvas-import.js";
import type { PlanningCanvasItemInput } from "./types/planning-canvas.js";

/** Wave 3 / 14b: the Mermaid actions "to shapes" and "to Mermaid" use these two functions (plan B.10, E 16 and 14). */

const BRACKETS: Array<[string, string, string]> = [
  ["stadium", "([", "])"], ["subroutine", "[[", "]]"], ["cylinder", "[(", ")]"], ["circle", "((", "))"],
  ["hexagon", "{{", "}}"], ["parallelogram", "[/", "/]"], ["diamond", "{", "}"], ["pill", "(", ")"], ["rect", "[", "]"],
];

function toFormat(items: PlanningCanvasItemInput[]): PlanningCanvasFormatItem[] {
  return items.map((item, index) => {
    const { itemType, key, ...data } = item;
    return { key, itemType, zIndex: index, data: data as never };
  });
}

/** Nodes, edges and labels in a form that ignores keys and positions. */
function digest(items: PlanningCanvasItemInput[]) {
  const label = new Map<string, string>();
  for (const item of items) if (item.itemType === "node") label.set(item.key, item.title);
  const frames = items.filter((i) => i.itemType === "node" && i.kind === "frame");
  const nodes = items
    .filter((i) => i.itemType === "node" && i.kind !== "frame")
    .map((i) => {
      const n = i as Extract<PlanningCanvasItemInput, { itemType: "node" }>;
      const parent = frames.find((f) => {
        const fr = f as typeof n;
        return n.x >= fr.x && n.x + n.width <= fr.x + fr.width && n.y >= fr.y && n.y + n.height <= fr.y + fr.height;
      }) as typeof n | undefined;
      return `${n.title}|${n.shape ?? "rect"}|${parent?.title ?? ""}`;
    })
    .sort();
  const edges = items
    .filter((i) => i.itemType === "connector")
    .map((i) => {
      const c = i as Extract<PlanningCanvasItemInput, { itemType: "connector" }>;
      return `${label.get(c.fromKey)}>${label.get(c.toKey)}|${c.label ?? ""}|${c.dashed ? "dashed" : ""}|${c.endEnd ?? "arrow"}`;
    })
    .sort();
  return { nodes, edges, frames: frames.map((f) => (f as { title: string }).title).sort() };
}

function bigFlowchart() {
  const lines = ["flowchart LR", "  subgraph G1[\"Group one\"]"];
  const ids: string[] = [];
  for (let i = 0; i < 50; i += 1) {
    const [, open, close] = BRACKETS[i % BRACKETS.length]!;
    const id = `N${i}`;
    ids.push(id);
    const text = `${id} label "${i}" #x`;
    const line = `${id}${open}"${text.replace(/"/g, "#quot;").replace(/#x/, "#35;x")}"${close}`;
    if (i === 10) lines.push("  end", "  subgraph G2[\"Group two\"]");
    lines.push(`    ${line}`);
    if (i === 20) lines.push("  end");
  }
  const arrows = ["-->", "---", "--o", "--x", "-.->", "-.-"];
  for (let i = 1; i < 50; i += 1) lines.push(`  ${ids[i - 1]} ${arrows[i % arrows.length]}${i % 3 === 0 ? `|step ${i}|` : ""} ${ids[i]}`);
  return lines.join("\n");
}

describe("mermaid shapes round trip (14b)", () => {
  it("imports every mapped variant to its shape", () => {
    const src = ["flowchart TD", ...BRACKETS.map(([name, open, close]) => `${name}${open}${name}${close}`)].join("\n");
    const shapes = importMermaidFlowchart(src, { keyPrefix: "t" })
      .filter((i) => i.itemType === "node")
      .map((i) => (i as { title: string; shape?: string }).shape ?? "rect");
    expect(shapes).toEqual(["stadium", "subroutine", "cylinder", "circle", "hexagon", "parallelogram", "diamond", "pill", "rect"]);
  });

  it("a 50-node flowchart with a subgraph and every variant survives import, export, import", () => {
    const first = importMermaidFlowchart(bigFlowchart(), { keyPrefix: "a" });
    expect(first.filter((i) => i.itemType === "node" && i.kind !== "frame")).toHaveLength(50);
    const exported = planningCanvasToMermaid(toFormat(first), {});
    const second = importMermaidFlowchart(exported, { keyPrefix: "b" });
    const a = digest(first);
    const b = digest(second);
    expect(b.nodes).toEqual(a.nodes);
    expect(b.edges).toEqual(a.edges);
    expect(b.frames).toEqual(["Group one", "Group two"]);
    expect(new Set(a.nodes.map((n) => n.split("|")[1]))).toEqual(new Set(BRACKETS.map(([n]) => n === "rect" ? "rect" : n)));
    expect(new Set(a.edges.map((e) => e.split("|")[3]))).toEqual(new Set(["arrow", "none", "open", "diamond_filled"]));
  });

  it("a variant Mermaid cannot draw exports as a rectangle with a comment naming it", () => {
    const items = toFormat([
      { itemType: "node", key: "d1", kind: "shape", shape: "document", x: 0, y: 0, width: 100, height: 60, zIndex: 1, color: "slate", title: "Spec", content: "" },
      { itemType: "node", key: "d2", kind: "shape", shape: "bpmn_task", x: 200, y: 0, width: 100, height: 60, zIndex: 1, color: "slate", title: "Task", content: "" },
      { itemType: "connector", key: "c1", fromKey: "d1", toKey: "d2", endEnd: "crow_many" },
    ]);
    const text = planningCanvasToMermaid(items, {});
    expect(text).toContain('d1["Spec"]\n  %% d1 is a document shape, drawn as a rectangle');
    expect(text).toContain("d1 --> d2");
    const back = digest(importMermaidFlowchart(text, { keyPrefix: "r" }));
    expect(back.nodes).toEqual(["Spec|rect|", "Task|rect|"]);
  });

  it("keeps a quoted label that holds the closing brackets", () => {
    const [node] = importMermaidFlowchart('graph TD\nA["a]b"]', { keyPrefix: "q" });
    expect((node as { title: string }).title).toBe("a]b");
  });
});
