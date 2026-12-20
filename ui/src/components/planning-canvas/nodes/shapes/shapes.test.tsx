// @vitest-environment node
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { CANVAS_SHAPE_VARIANTS, type CanvasNode } from "@paperclipai/shared";
import { ShapeBody } from "./ShapeBody";
import { SHAPE_DEFS, SHAPE_GROUPS, drawsAsSvg, searchShapes, shapeDef, splitCompartments } from "./shape-defs";
import { ConnectorEndDefs, DRAWN_ENDS, connectorMarkerRefs } from "../../canvas/connector-ends";

const node = (shape: string | undefined, title = "Name\nid: int\n---\nsave()"): CanvasNode =>
  ({ id: "n", kind: "shape", x: 0, y: 0, width: 200, height: 100, zIndex: 1, color: "violet", title, content: "", shape }) as unknown as CanvasNode;
const render = (n: CanvasNode) => renderToStaticMarkup(<ShapeBody node={n} isEditing={false} strokeHex="currentColor" onTitleChange={() => {}} onDone={() => {}} />);

describe("shape variants", () => {
  it("defines every variant of the seam and draws each without error", () => {
    expect(Object.keys(SHAPE_DEFS).sort()).toEqual([...CANVAS_SHAPE_VARIANTS].sort());
    for (const v of CANVAS_SHAPE_VARIANTS) {
      const html = render(node(v));
      expect(html).toContain(`data-shape-variant="${v}"`);
      expect(html).toContain("<svg");
    }
  });
  it("draws at tiny sizes without error", () => {
    for (const v of CANVAS_SHAPE_VARIANTS) expect(() => renderToStaticMarkup(<svg>{SHAPE_DEFS[v].draw(1, 1)}</svg>)).not.toThrow();
  });
  it("falls back to a rectangle for an unknown string", () => {
    expect(shapeDef("hologram")).toBe(SHAPE_DEFS.rect);
    expect(shapeDef("constructor")).toBe(SHAPE_DEFS.rect);
    expect(drawsAsSvg("hologram")).toBe(false);
    expect(render(node("hologram"))).toContain("<rect");
  });
  it("splits class text into name, attributes and methods", () => {
    expect(splitCompartments("A\nx\n---\nm()", "uml_class")).toEqual([["A"], ["x"], ["m()"]]);
    expect(splitCompartments("E\nid\nname", "erd_entity")).toEqual([["E"], ["id", "name"]]);
    const html = render(node("uml_class"));
    expect(html).toContain('data-shape-compartment="2"');
    expect(html).toContain("save()");
  });
  it("lists the twelve wireframe stencils in a Wireframe library, drawn in grey", () => {
    const wf = searchShapes("").find((g) => g.group === "Wireframe")!;
    expect(wf.items).toHaveLength(12);
    expect(searchShapes("button").flatMap((g) => g.items.map((i) => i.id))).toContain("wf_button");
    const html = render(node("wf_card", "Pricing"));
    expect(html).toContain("text-muted-foreground");
    expect(html).toContain("Pricing");
  });
  it("groups and searches the picker", () => {
    expect(searchShapes("").map((g) => g.group)).toEqual(SHAPE_GROUPS);
    expect(searchShapes("gateway").flatMap((g) => g.items.map((i) => i.id)).sort()).toEqual(["bpmn_gateway_exclusive", "bpmn_gateway_parallel"]);
    expect(searchShapes("erd").map((g) => g.group)).toEqual(["ERD"]);
    expect(searchShapes("zzz")).toEqual([]);
  });
});

describe("connector ends", () => {
  it("keeps today's arrow when an end is missing", () => {
    expect(connectorMarkerRefs({})).toEqual({ end: "url(#canvas-arrowhead)" });
    expect(connectorMarkerRefs({ endEnd: "none" })).toEqual({});
  });
  it.each(DRAWN_ENDS)("draws marker %s and references it", (end) => {
    const html = renderToStaticMarkup(<svg><defs><ConnectorEndDefs /></defs></svg>);
    expect(html).toContain(`data-connector-end="${end}"`);
    expect(connectorMarkerRefs({ startEnd: end, endEnd: end })).toEqual({ start: `url(#canvas-end-${end})`, end: `url(#canvas-end-${end})` });
  });
  it("crow's foot has three prongs, a filled diamond is filled, a triangle is hollow", () => {
    const html = renderToStaticMarkup(<svg><defs><ConnectorEndDefs /></defs></svg>);
    const marker = (id: string) => html.match(new RegExp(`<marker[^>]*data-connector-end="${id}".*?</marker>`))![0];
    expect(marker("crow_many").match(/<line/g)).toHaveLength(3);
    expect(marker("diamond_filled")).toContain('fill="context-stroke"');
    expect(marker("triangle")).toContain("var(--background)");
  });
  it("an unknown end falls back like a missing one", () => {
    expect(connectorMarkerRefs({ endEnd: "bogus" as never })).toEqual({ end: "url(#canvas-arrowhead)" });
  });
});

describe("50-node BPMN board", () => {
  it("draws 50 mixed BPMN nodes well inside a frame budget", () => {
    const kinds = ["bpmn_task", "bpmn_event_start", "bpmn_event_end", "bpmn_gateway_exclusive", "bpmn_gateway_parallel", "bpmn_pool"];
    const start = performance.now();
    for (let i = 0; i < 50; i++) render(node(kinds[i % kinds.length], `Step ${i}`));
    expect(performance.now() - start).toBeLessThan(500);
  });
});
