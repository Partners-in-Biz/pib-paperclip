import type { ReactNode } from "react";
import type { CanvasShapeVariant } from "@paperclipai/shared";

/**
 * In-house SVG drawings for the diagram shape variants (PAR-20554, wave 3 / 14a). Each draw
 * function works in node pixels (`viewBox="0 0 w h"`), so a resize redraws it exactly and the
 * stroke never stretches. No third-party icon set.
 */

export type ShapeGroup = "Flowchart" | "BPMN" | "UML" | "ERD" | "Wireframe";

/** How a node's text is laid out: one centred label, or lines split into compartments / rows. */
export type ShapeTextMode = "label" | "uml_class" | "erd_entity";

export interface ShapeDef {
  group: ShapeGroup;
  label: string;
  /** Drawn inside a `<g>` that already carries stroke, fill and fill opacity. */
  draw: (w: number, h: number) => ReactNode;
  text?: ShapeTextMode;
}

const I = 1.5; // inset so the stroke is not clipped by the viewBox
const NONE = { fill: "none" } as const;

function poly(points: Array<[number, number]>) {
  return <polygon points={points.map((p) => p.join(",")).join(" ")} />;
}

function rr(w: number, h: number, r: number) {
  return <rect x={I} y={I} width={Math.max(0, w - 2 * I)} height={Math.max(0, h - 2 * I)} rx={r} ry={r} />;
}

function ellipse(w: number, h: number) {
  return <ellipse cx={w / 2} cy={h / 2} rx={Math.max(0, w / 2 - I)} ry={Math.max(0, h / 2 - I)} />;
}

function circleOf(cx: number, cy: number, r: number, extra?: object) {
  return <circle cx={cx} cy={cy} r={Math.max(0, r)} {...extra} />;
}

function line(x1: number, y1: number, x2: number, y2: number) {
  return <line x1={x1} y1={y1} x2={x2} y2={y2} {...NONE} />;
}

/** A square-ish glyph centred in the node (events, gateways, actor). */
function box(w: number, h: number) {
  const s = Math.max(0, Math.min(w, h) - 2 * I);
  return { s, x: w / 2 - s / 2, y: h / 2 - s / 2, cx: w / 2, cy: h / 2 };
}

const hexagon = (w: number, h: number) => {
  const k = Math.min(w * 0.2, h * 0.5);
  return poly([[I + k, I], [w - I - k, I], [w - I, h / 2], [w - I - k, h - I], [I + k, h - I], [I, h / 2]]);
};

const cylinder = (w: number, h: number) => {
  const ry = Math.min(h * 0.14, 14);
  const rx = Math.max(0, w / 2 - I);
  return (
    <>
      <path d={`M${I},${I + ry} A${rx},${ry} 0 0 1 ${w - I},${I + ry} V${h - I - ry} A${rx},${ry} 0 0 1 ${I},${h - I - ry} Z`} />
      <path d={`M${I},${I + ry} A${rx},${ry} 0 0 0 ${w - I},${I + ry}`} {...NONE} />
    </>
  );
};

const documentShape = (w: number, h: number) => {
  const wave = Math.min(h * 0.12, 12);
  const base = h - I - wave;
  return (
    <path
      d={`M${I},${I} H${w - I} V${base} C${w * 0.75},${base - wave * 1.6} ${w * 0.6},${base + wave * 1.6} ${w / 2},${base} S${w * 0.25},${base - wave * 1.6} ${I},${base + wave * 0.4} Z`}
    />
  );
};

const folderTab = (w: number, h: number) => {
  const tabW = Math.min(w * 0.4, 70);
  const tabH = Math.min(h * 0.14, 16);
  return poly([[I, I], [I + tabW, I], [I + tabW, I + tabH], [w - I, I + tabH], [w - I, h - I], [I, h - I]]);
};

const gateway = (w: number, h: number, inner: ReactNode) => {
  const b = box(w, h);
  return (
    <>
      {poly([[b.cx, b.y + I], [b.x + b.s - I, b.cy], [b.cx, b.y + b.s - I], [b.x + I, b.cy]])}
      {inner}
    </>
  );
};

const event = (w: number, h: number, ring: "single" | "double" | "thick") => {
  const b = box(w, h);
  const r = b.s / 2 - I;
  return (
    <>
      {circleOf(b.cx, b.cy, r, ring === "thick" ? { strokeWidth: 4 } : undefined)}
      {ring === "double" ? circleOf(b.cx, b.cy, r - 4) : null}
    </>
  );
};

const entity = (w: number, h: number, double: boolean) => (
  <>
    {rr(w, h, 0)}
    {double ? <rect x={I + 5} y={I + 5} width={Math.max(0, w - 2 * I - 10)} height={Math.max(0, h - 2 * I - 10)} {...NONE} /> : null}
  </>
);

function wfBrowser(w: number, h: number) {
  const bar = Math.min(h * 0.18, 26);
  return (
    <>
      {rr(w, h, 6)}
      {line(I, bar, w - I, bar)}
      {circleOf(14, bar / 2, 3)}
      {circleOf(26, bar / 2, 3)}
      <rect x={40} y={bar * 0.3} width={Math.max(0, w - 54)} height={bar * 0.4} rx={3} />
    </>
  );
}

function wfPhone(w: number, h: number) {
  const top = Math.min(h * 0.07, 18);
  return (
    <>
      {rr(w, h, Math.min(w * 0.12, 16))}
      {line(w * 0.38, top, w * 0.62, top)}
      {line(w * 0.4, h - top, w * 0.6, h - top)}
    </>
  );
}

function wfCheckbox(w: number, h: number) {
  const s = Math.max(0, Math.min(h - 2 * I, 20));
  return (
    <>
      <rect x={I} y={h / 2 - s / 2} width={s} height={s} rx={3} />
      <path d={`M${I + s * 0.2},${h / 2} l${s * 0.25},${s * 0.25} l${s * 0.35},-${s * 0.45}`} {...NONE} />
    </>
  );
}

function wfToggle(w: number, h: number) {
  const r = Math.max(0, h / 2 - I);
  return (
    <>
      <rect x={I} y={I} width={Math.max(0, w - 2 * I)} height={Math.max(0, h - 2 * I)} rx={r} ry={r} />
      {circleOf(w - I - r, h / 2, Math.max(0, r - 3))}
    </>
  );
}

function wfNav(w: number, h: number) {
  return (
    <>
      {rr(w, h, 4)}
      {[0.72, 0.8, 0.88].map((f) => line(w * f, h * 0.5, w * (f + 0.05), h * 0.5))}
    </>
  );
}

function wfList(w: number, h: number) {
  return (
    <>
      {rr(w, h, 4)}
      {[1, 2, 3].map((i) => line(I, (h * i) / 4, w - I, (h * i) / 4))}
    </>
  );
}

function wfTextBlock(w: number, h: number) {
  return (
    <>
      {[0.12, 0.27, 0.73].map((f) => line(I, h * f, w - I, h * f))}
      {line(I, h * 0.88, w * 0.6, h * 0.88)}
    </>
  );
}

export const SHAPE_DEFS: Record<Exclude<CanvasShapeVariant, "rect" | "pill">, ShapeDef> & Record<"rect" | "pill", ShapeDef> = {
  rect: { group: "Flowchart", label: "Process", draw: (w, h) => rr(w, h, 6) },
  pill: { group: "Flowchart", label: "Terminator", draw: (w, h) => rr(w, h, h / 2) },
  diamond: { group: "Flowchart", label: "Decision", draw: (w, h) => poly([[w / 2, I], [w - I, h / 2], [w / 2, h - I], [I, h / 2]]) },
  parallelogram: {
    group: "Flowchart",
    label: "Input / output",
    draw: (w, h) => {
      const k = Math.min(w * 0.18, 40);
      return poly([[I + k, I], [w - I, I], [w - I - k, h - I], [I, h - I]]);
    },
  },
  document: { group: "Flowchart", label: "Document", draw: documentShape },
  cylinder: { group: "Flowchart", label: "Database", draw: cylinder },
  hexagon: { group: "Flowchart", label: "Preparation", draw: hexagon },
  circle: { group: "Flowchart", label: "Connector", draw: ellipse },
  subroutine: {
    group: "Flowchart",
    label: "Subroutine",
    draw: (w, h) => {
      const k = Math.min(w * 0.08, 14);
      return (
        <>
          {rr(w, h, 0)}
          {line(I + k, I, I + k, h - I)}
          {line(w - I - k, I, w - I - k, h - I)}
        </>
      );
    },
  },
  stadium: { group: "Flowchart", label: "Stadium", draw: (w, h) => rr(w, h, Math.min(h / 2, w / 2)) },
  bpmn_task: { group: "BPMN", label: "Task", draw: (w, h) => rr(w, h, 10) },
  bpmn_event_start: { group: "BPMN", label: "Start event", draw: (w, h) => event(w, h, "single") },
  bpmn_event_end: { group: "BPMN", label: "End event", draw: (w, h) => event(w, h, "thick") },
  bpmn_event_intermediate: { group: "BPMN", label: "Intermediate event", draw: (w, h) => event(w, h, "double") },
  bpmn_gateway_exclusive: {
    group: "BPMN",
    label: "Exclusive gateway",
    draw: (w, h) => {
      const b = box(w, h);
      const d = b.s * 0.16;
      return gateway(w, h, (
        <>
          {line(b.cx - d, b.cy - d, b.cx + d, b.cy + d)}
          {line(b.cx - d, b.cy + d, b.cx + d, b.cy - d)}
        </>
      ));
    },
  },
  bpmn_gateway_parallel: {
    group: "BPMN",
    label: "Parallel gateway",
    draw: (w, h) => {
      const b = box(w, h);
      const d = b.s * 0.2;
      return gateway(w, h, (
        <>
          {line(b.cx - d, b.cy, b.cx + d, b.cy)}
          {line(b.cx, b.cy - d, b.cx, b.cy + d)}
        </>
      ));
    },
  },
  bpmn_pool: {
    group: "BPMN",
    label: "Pool / lane",
    draw: (w, h) => (
      <>
        {rr(w, h, 0)}
        {line(I + 28, I, I + 28, h - I)}
      </>
    ),
  },
  uml_class: { group: "UML", label: "Class", text: "uml_class", draw: (w, h) => rr(w, h, 0) },
  uml_actor: {
    group: "UML",
    label: "Actor",
    draw: (w, h) => {
      const cx = w / 2;
      const head = Math.min(w, h) * 0.12;
      const top = I + head * 2 + 2;
      const hip = h * 0.62;
      return (
        <>
          {circleOf(cx, I + head, head)}
          {line(cx, I + head * 2, cx, hip)}
          {line(cx - w * 0.22, top + (hip - top) * 0.25, cx + w * 0.22, top + (hip - top) * 0.25)}
          {line(cx, hip, cx - w * 0.2, h - I)}
          {line(cx, hip, cx + w * 0.2, h - I)}
        </>
      );
    },
  },
  uml_usecase: { group: "UML", label: "Use case", draw: ellipse },
  uml_package: { group: "UML", label: "Package", draw: folderTab },
  uml_component: {
    group: "UML",
    label: "Component",
    draw: (w, h) => {
      const tw = Math.min(w * 0.1, 18);
      const th = Math.min(h * 0.14, 12);
      return (
        <>
          {rr(w - tw / 2, h, 0)}
          <rect x={I - tw / 2 + 1} y={h * 0.25} width={tw} height={th} />
          <rect x={I - tw / 2 + 1} y={h * 0.55} width={tw} height={th} />
        </>
      );
    },
  },
  uml_note: {
    group: "UML",
    label: "Note",
    draw: (w, h) => {
      const k = Math.min(w * 0.14, 18);
      return (
        <>
          {poly([[I, I], [w - I - k, I], [w - I, I + k], [w - I, h - I], [I, h - I]])}
          <path d={`M${w - I - k},${I} V${I + k} H${w - I}`} {...NONE} />
        </>
      );
    },
  },
  erd_entity: { group: "ERD", label: "Entity", text: "erd_entity", draw: (w, h) => entity(w, h, false) },
  erd_weak_entity: { group: "ERD", label: "Weak entity", draw: (w, h) => entity(w, h, true) },
  erd_relationship: { group: "ERD", label: "Relationship", draw: (w, h) => poly([[w / 2, I], [w - I, h / 2], [w / 2, h - I], [I, h / 2]]) },
  erd_attribute: { group: "ERD", label: "Attribute", draw: ellipse },
  // Wireframe stencils (PAR-21345, 11a): grey line drawings, the label sits inside.
  wf_browser: { group: "Wireframe", label: "Browser", draw: (w, h) => wfBrowser(w, h) },
  wf_phone: { group: "Wireframe", label: "Phone", draw: (w, h) => wfPhone(w, h) },
  wf_button: { group: "Wireframe", label: "Button", draw: (w, h) => rr(w, h, Math.min(h / 2, 8)) },
  wf_input: { group: "Wireframe", label: "Input", draw: (w, h) => <>{rr(w, h, 4)}{line(w - 14, h * 0.3, w - 14, h * 0.7)}</> },
  wf_checkbox: { group: "Wireframe", label: "Checkbox", draw: (w, h) => wfCheckbox(w, h) },
  wf_toggle: { group: "Wireframe", label: "Toggle", draw: (w, h) => wfToggle(w, h) },
  wf_dropdown: { group: "Wireframe", label: "Dropdown", draw: (w, h) => <>{rr(w, h, 4)}<path d={`M${w - 22},${h * 0.42} l6,${h * 0.16} l6,-${h * 0.16}`} {...NONE} /></> },
  wf_image: { group: "Wireframe", label: "Image", draw: (w, h) => <>{rr(w, h, 2)}{line(I, I, w - I, h - I)}{line(w - I, I, I, h - I)}</> },
  wf_nav: { group: "Wireframe", label: "Navigation", draw: (w, h) => wfNav(w, h) },
  wf_card: { group: "Wireframe", label: "Card", draw: (w, h) => <>{rr(w, h, 6)}{line(I, h * 0.4, w - I, h * 0.4)}</> },
  wf_list: { group: "Wireframe", label: "List", draw: (w, h) => wfList(w, h) },
  wf_text_block: { group: "Wireframe", label: "Text block", draw: (w, h) => wfTextBlock(w, h) },
};

export const SHAPE_GROUPS: ShapeGroup[] = ["Flowchart", "BPMN", "UML", "ERD", "Wireframe"];

/** The definition for a stored variant string; an unknown or missing one falls back to a rectangle. */
export function shapeDef(shape: string | undefined): ShapeDef {
  return shape !== undefined && Object.hasOwn(SHAPE_DEFS, shape) ? SHAPE_DEFS[shape as CanvasShapeVariant] : SHAPE_DEFS.rect;
}

export function isKnownShape(shape: string | undefined): shape is CanvasShapeVariant {
  return shape !== undefined && Object.hasOwn(SHAPE_DEFS, shape);
}

/** Variants drawn by SVG; rect and pill keep their CSS box. */
export function drawsAsSvg(shape: string | undefined): boolean {
  return isKnownShape(shape) && shape !== "rect" && shape !== "pill";
}

/** Picker entries matching `query` (name, label or group), grouped in library order. */
export function searchShapes(query: string): Array<{ group: ShapeGroup; items: Array<{ id: CanvasShapeVariant; def: ShapeDef }> }> {
  const q = query.trim().toLowerCase();
  return SHAPE_GROUPS.map((group) => ({
    group,
    items: (Object.keys(SHAPE_DEFS) as CanvasShapeVariant[])
      .map((id) => ({ id, def: SHAPE_DEFS[id] }))
      .filter(({ id, def }) => def.group === group && (!q || `${id} ${def.label} ${group}`.toLowerCase().replace(/_/g, " ").includes(q))),
  })).filter((g) => g.items.length > 0);
}

/** Splits node text into compartments for a class (name / attributes / methods) or rows for an entity. */
export function splitCompartments(text: string, mode: ShapeTextMode): string[][] {
  const lines = text.split("\n");
  if (mode === "erd_entity") return [[lines[0] ?? ""], lines.slice(1)];
  const [name = "", ...rest] = lines;
  const sep = rest.findIndex((l) => l.trim() === "---");
  return sep === -1 ? [[name], rest] : [[name], rest.slice(0, sep), rest.slice(sep + 1)];
}
