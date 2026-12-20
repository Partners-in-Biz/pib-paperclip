import type { CanvasNode } from "@paperclipai/shared";
import { cn } from "@/lib/utils";
import { shapeDef, splitCompartments } from "@/components/planning-canvas/nodes/shapes/shape-defs";

interface ShapeBodyProps {
  node: CanvasNode;
  isEditing: boolean;
  /** Stroke colour of the node's theme; the fill is the same colour, faint. */
  strokeHex: string;
  onTitleChange: (title: string) => void;
  onDone: () => void;
}

/** The drawing for a node's shape variant plus its text. The SVG fills the node and scales with it. */
export function ShapeBody({ node, isEditing, strokeHex, onTitleChange, onDone }: ShapeBodyProps) {
  const def = shapeDef(node.shape);
  const w = Math.max(1, node.width);
  const h = Math.max(1, node.height);
  const wireframe = def.group === "Wireframe";
  const compartments = def.text ? splitCompartments(node.title, def.text) : null;

  return (
    <div data-shape-variant={node.shape ?? "rect"} className="relative h-full w-full">
      <svg
        className="absolute inset-0 h-full w-full overflow-visible"
        viewBox={`0 0 ${w} ${h}`}
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        <g
          stroke={wireframe ? "currentColor" : strokeHex}
          fill={wireframe ? "currentColor" : strokeHex}
          fillOpacity={wireframe ? 0.06 : 0.15}
          strokeWidth={wireframe ? 1.5 : 2}
          strokeLinejoin="round"
          strokeLinecap="round"
          className={wireframe ? "text-muted-foreground" : undefined}
        >
          {def.draw(w, h)}
        </g>
      </svg>
      {isEditing ? (
        compartments ? (
          <textarea
            autoFocus
            value={node.title}
            aria-label="Shape text, one line per row"
            onPointerDown={(e) => e.stopPropagation()}
            onChange={(e) => onTitleChange(e.target.value)}
            onBlur={onDone}
            onKeyDown={(e) => {
              if (e.key === "Escape") onDone();
            }}
            className="absolute inset-0 resize-none bg-transparent px-2 py-1 text-xs text-foreground outline-none"
          />
        ) : (
          <input
            type="text"
            autoFocus
            value={node.title}
            onPointerDown={(e) => e.stopPropagation()}
            onChange={(e) => onTitleChange(e.target.value)}
            onBlur={onDone}
            className="absolute inset-0 w-full bg-transparent px-3 text-center text-sm font-semibold text-foreground outline-none"
          />
        )
      ) : compartments ? (
        <div className="absolute inset-0 flex flex-col overflow-hidden text-xs text-foreground">
          {compartments.map((rows, i) => (
            <div
              key={i}
              data-shape-compartment={i}
              className={cn(
                "min-h-0 px-2 py-1",
                i === 0 ? "text-center text-sm font-semibold" : "flex-1 border-t border-border",
              )}
            >
              {rows.map((row, j) => (
                <div key={j} className="truncate">
                  {row || "\u00a0"}
                </div>
              ))}
            </div>
          ))}
        </div>
      ) : (
        <span
          className={cn(
            "absolute inset-0 flex items-center justify-center px-3 text-center text-sm font-semibold text-foreground",
            wireframe && "text-xs font-medium",
            node.shape === "bpmn_pool" && "pl-9",
          )}
        >
          <span className="max-h-full min-w-0 max-w-full overflow-hidden wrap-anywhere">{node.title || (wireframe ? "" : "Shape")}</span>
        </span>
      )}
    </div>
  );
}
