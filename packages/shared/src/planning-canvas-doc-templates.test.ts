import { describe, expect, it } from "vitest";
import { PLANNING_CANVAS_DOC_TEMPLATES, PLANNING_CANVAS_DOC_TEMPLATE_IDS, getPlanningCanvasDocTemplate } from "./planning-canvas-doc-templates.js";
import { planningCanvasItemInputSchema } from "./validators/planning-canvas.js";

describe("planning canvas doc templates", () => {
  it("has the four built-in templates", () => {
    expect(PLANNING_CANVAS_DOC_TEMPLATES.map((t) => t.id)).toEqual([...PLANNING_CANVAS_DOC_TEMPLATE_IDS]);
    expect(PLANNING_CANVAS_DOC_TEMPLATES.map((t) => t.name)).toEqual(["Meeting notes", "One-pager", "PRD", "Retro summary"]);
  });

  it.each(PLANNING_CANVAS_DOC_TEMPLATES.map((t) => [t.id, t] as const))("%s passes the item validator", (_id, t) => {
    const parsed = planningCanvasItemInputSchema.safeParse({
      itemType: "node",
      key: `doc-${t.id}`,
      kind: "markdown",
      x: 0,
      y: 0,
      width: 420,
      height: 320,
      zIndex: 1,
      color: "slate",
      title: t.name,
      content: "",
      data: { markdown: t.markdown },
    });
    expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
  });

  it("holds no raw HTML", () => {
    for (const t of PLANNING_CANVAS_DOC_TEMPLATES) expect(t.markdown).not.toMatch(/<\/?[a-z][^>]*>/i);
  });

  it("looks a template up by id", () => {
    expect(getPlanningCanvasDocTemplate("prd")?.name).toBe("PRD");
    expect(getPlanningCanvasDocTemplate("nope")).toBeUndefined();
  });
});
