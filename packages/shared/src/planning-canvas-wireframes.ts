import { keysOf, node, type NodeOpts } from "./planning-canvas-blueprint-kit.js";
import type { PlanningCanvasBlueprint } from "./planning-canvas-blueprints.js";
import type { CanvasShapeVariant, PlanningCanvasItemInput } from "./types/planning-canvas.js";

/**
 * The three wireframe stencil blueprints (PAR-21345, plan PAR-14257 D 11), category `wireframe`.
 * They are built from the `wf_*` shape variants. The mobile app's buttons carry frame links, so
 * present mode clicks through its three screens.
 */

export const PLANNING_CANVAS_WIREFRAME_IDS = ["wireframe_web_page", "wireframe_mobile_app", "wireframe_component_sheet"] as const;

/** A grey wireframe shape; the label sits inside it. */
function wf(shape: CanvasShapeVariant, key: string, x: number, y: number, label: string, width: number, height: number, links?: string): PlanningCanvasItemInput {
  const opts: NodeOpts = { shape, color: "slate", width, height };
  const item = node("shape", key, x, y, label, "", opts);
  return links ? ({ ...item, links: [{ type: "frame", frameKey: links }] } as PlanningCanvasItemInput) : item;
}

const WEB_NOTES: Array<[string, string, string]> = [
  ["web-build", "Build the page", "Swap each grey block for the real content and check it at phone width."],
];
const MOBILE_NOTES: Array<[string, string, string]> = [
  ["app-build", "Build the three screens", "Present the board to click through the flow, then turn each screen into a task."],
];
const SHEET_NOTES: Array<[string, string, string]> = [
  ["sheet-build", "Build the components", "One task per component the team does not have yet."],
];

function screen(n: number, x: number, title: string, label: string, next: string | undefined): PlanningCanvasItemInput[] {
  const p = `app-s${n}`;
  return [
    node("frame", p, x, 0, title, "", { width: 360, height: 720 }),
    wf("wf_phone", `${p}-phone`, x + 20, 50, "", 320, 650),
    wf("wf_nav", `${p}-nav`, x + 40, 80, label, 280, 48),
    wf("wf_image", `${p}-image`, x + 40, 140, "Image", 280, 180),
    wf("wf_text_block", `${p}-text`, x + 40, 340, "Text", 280, 90),
    wf("wf_input", `${p}-input`, x + 40, 450, "Field", 280, 44),
    wf("wf_button", `${p}-button`, x + 40, 620, next ? "Next" : "Done", 280, 48, next),
  ];
}

const SHEET_PARTS: Array<[CanvasShapeVariant, string, number, number]> = [
  ["wf_button", "Button", 200, 48],
  ["wf_input", "Input", 240, 44],
  ["wf_checkbox", "Checkbox", 160, 32],
  ["wf_toggle", "Toggle", 100, 36],
  ["wf_dropdown", "Dropdown", 240, 44],
  ["wf_image", "Image", 200, 120],
  ["wf_card", "Card", 240, 160],
  ["wf_list", "List", 240, 160],
  ["wf_text_block", "Text block", 240, 100],
  // Last, and wider than a 260 px column: it sits in the short bottom row beside the text block.
  ["wf_nav", "Navigation", 320, 48],
];

export const PLANNING_CANVAS_WIREFRAMES: readonly PlanningCanvasBlueprint[] = [
  {
    id: "wireframe_web_page",
    category: "wireframe",
    title: "Web page wireframe",
    description: "A browser frame with navigation, a hero, three cards and a call to action, all in grey blocks.",
    items: [
      node("frame", "web-frame", 0, 0, "Web page", "", { width: 1100, height: 900 }),
      wf("wf_browser", "web-browser", 20, 60, "", 1060, 820),
      wf("wf_nav", "web-nav", 40, 130, "Navigation", 1020, 56),
      wf("wf_image", "web-hero", 40, 210, "Hero image", 1020, 220),
      wf("wf_text_block", "web-headline", 40, 450, "Headline and intro", 1020, 90),
      ...[0, 1, 2].map((i) => wf("wf_card", `web-card-${i + 1}`, 40 + i * 350, 570, `Card ${i + 1}`, 320, 170)),
      wf("wf_button", "web-cta", 40, 770, "Call to action", 240, 52),
      ...WEB_NOTES.map(([key, title, content]) => node("sticky", key, 1160, 0, title, content, { color: "yellow" })),
    ],
    issueKeys: keysOf(WEB_NOTES),
  },
  {
    id: "wireframe_mobile_app",
    category: "wireframe",
    title: "Mobile app wireframe",
    description: "Three phone screens in a row. The buttons are linked, so present mode clicks through them.",
    items: [
      ...screen(1, 0, "Screen 1: Welcome", "Welcome", "app-s2"),
      ...screen(2, 420, "Screen 2: Details", "Details", "app-s3"),
      ...screen(3, 840, "Screen 3: Confirm", "Confirm", undefined),
      ...MOBILE_NOTES.map(([key, title, content]) => node("sticky", key, 1260, 0, title, content, { color: "yellow" })),
    ],
    issueKeys: keysOf(MOBILE_NOTES),
  },
  {
    id: "wireframe_component_sheet",
    category: "wireframe",
    title: "Component sheet",
    description: "Every wireframe component on one sheet: buttons, inputs, toggles, cards, lists and more.",
    items: [
      node("frame", "sheet-frame", 0, 0, "Component sheet", "", { width: 1100, height: 660 }),
      ...SHEET_PARTS.map(([shape, label, w, h], i) => wf(shape, `sheet-${shape}`, 40 + (i % 4) * 260, 70 + Math.floor(i / 4) * 200, label, w, h)),
      ...SHEET_NOTES.map(([key, title, content]) => node("sticky", key, 1160, 0, title, content, { color: "yellow" })),
    ],
    issueKeys: keysOf(SHEET_NOTES),
  },
];
