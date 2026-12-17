import type { ReactNode } from "react";
import type { CanvasConnector, PlanningCanvasConnectorEnd } from "@paperclipai/shared";

/**
 * Connector end markers (PAR-20554). A missing end keeps today's behaviour: the arrowhead at the
 * target and nothing at the source. Marker paint is `context-stroke`, so each end takes the
 * colour of its own connector.
 */

export const DEFAULT_ARROW_ID = "canvas-arrowhead";

type DrawnEnd = Exclude<PlanningCanvasConnectorEnd, "none" | "arrow">;

interface EndDef {
  /** Marker viewBox width; the height is always 10 and the line meets the marker at x = width. */
  vbW: number;
  draw: () => ReactNode;
}

const P = { stroke: "context-stroke", strokeWidth: 1.2, strokeLinejoin: "round", strokeLinecap: "round" } as const;
const HOLLOW = { ...P, fill: "var(--background)" } as const;
const SOLID = { ...P, fill: "context-stroke" } as const;
const OPEN = { ...P, fill: "none" } as const;

const FOOT = (x0: number, x1: number) => (
  <>
    <line x1={x0} y1={5} x2={x1} y2={0.8} {...OPEN} />
    <line x1={x0} y1={5} x2={x1} y2={5} {...OPEN} />
    <line x1={x0} y1={5} x2={x1} y2={9.2} {...OPEN} />
  </>
);

export const END_DEFS: Record<DrawnEnd, EndDef> = {
  open: { vbW: 10, draw: () => <polyline points="1,0.8 9.5,5 1,9.2" {...OPEN} /> },
  triangle: { vbW: 10, draw: () => <polygon points="1,0.8 9.5,5 1,9.2" {...HOLLOW} /> },
  diamond: { vbW: 14, draw: () => <polygon points="1,5 7,0.8 13,5 7,9.2" {...HOLLOW} /> },
  diamond_filled: { vbW: 14, draw: () => <polygon points="1,5 7,0.8 13,5 7,9.2" {...SOLID} /> },
  crow_one: { vbW: 10, draw: () => <line x1={6} y1={0.8} x2={6} y2={9.2} {...OPEN} /> },
  crow_many: { vbW: 10, draw: () => FOOT(0, 9.5) },
  crow_zero_many: {
    vbW: 20,
    draw: () => (
      <>
        {FOOT(8, 19.5)}
        <circle cx={4} cy={5} r={3} {...HOLLOW} />
      </>
    ),
  },
  crow_one_many: {
    vbW: 16,
    draw: () => (
      <>
        {FOOT(4, 15.5)}
        <line x1={2} y1={0.8} x2={2} y2={9.2} {...OPEN} />
      </>
    ),
  },
};

export const CONNECTOR_END_LABELS: Record<PlanningCanvasConnectorEnd, string> = {
  none: "None",
  arrow: "Arrow",
  open: "Open arrow",
  triangle: "Triangle",
  diamond: "Diamond",
  diamond_filled: "Filled diamond",
  crow_one: "One",
  crow_many: "Many",
  crow_zero_many: "Zero or many",
  crow_one_many: "One or many",
};

export const DRAWN_ENDS = Object.keys(END_DEFS) as DrawnEnd[];

export function connectorEndMarkerId(end: PlanningCanvasConnectorEnd | undefined, side: "start" | "end"): string | null {
  if (end === undefined) return side === "end" ? DEFAULT_ARROW_ID : null;
  if (end === "none") return null;
  if (end === "arrow") return DEFAULT_ARROW_ID;
  return Object.hasOwn(END_DEFS, end) ? `canvas-end-${end}` : side === "end" ? DEFAULT_ARROW_ID : null;
}

/** The `marker-start` / `marker-end` URLs for a connector. */
export function connectorMarkerRefs(conn: Pick<CanvasConnector, "startEnd" | "endEnd">): { start?: string; end?: string } {
  const start = connectorEndMarkerId(conn.startEnd, "start");
  const end = connectorEndMarkerId(conn.endEnd, "end");
  return { ...(start ? { start: `url(#${start})` } : {}), ...(end ? { end: `url(#${end})` } : {}) };
}

/** Marker definitions for the ends; render once inside the connector layer's `<defs>`. */
export function ConnectorEndDefs() {
  return (
    <>
      {DRAWN_ENDS.map((end) => {
        const def = END_DEFS[end];
        return (
          <marker
            key={end}
            id={`canvas-end-${end}`}
            data-connector-end={end}
            viewBox={`0 0 ${def.vbW} 10`}
            markerWidth={def.vbW * 0.8}
            markerHeight={8}
            refX={def.vbW}
            refY={5}
            orient="auto-start-reverse"
            markerUnits="strokeWidth"
          >
            {def.draw()}
          </marker>
        );
      })}
    </>
  );
}
