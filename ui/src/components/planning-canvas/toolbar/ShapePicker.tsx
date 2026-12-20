import { useState } from "react";
import type { CanvasShapeVariant } from "@paperclipai/shared";
import { cn } from "@/lib/utils";
import { SHAPE_DEFS, searchShapes } from "@/components/planning-canvas/nodes/shapes/shape-defs";

/** Small preview of a variant, drawn by the same code as the node. */
export function ShapePreview({ shape }: { shape: CanvasShapeVariant }) {
  return (
    <svg viewBox="0 0 48 32" className="h-8 w-12" aria-hidden="true">
      <g stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" fill="currentColor" fillOpacity={0.12}>
        {SHAPE_DEFS[shape].draw(48, 32)}
      </g>
    </svg>
  );
}

/** Searchable shape library grouped Flowchart, BPMN, UML, ERD and Wireframe. */
export function ShapePicker({ value, onPick }: { value?: string; onPick: (shape: CanvasShapeVariant) => void }) {
  const [query, setQuery] = useState("");
  const groups = searchShapes(query);
  return (
    <div data-testid="planning-canvas-shape-picker" className="flex w-72 max-w-full flex-col gap-2">
      <input
        type="search"
        autoFocus
        value={query}
        placeholder="Search shapes…"
        aria-label="Search shapes"
        onChange={(e) => setQuery(e.target.value)}
        className="h-7 rounded border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
      />
      <div className="flex max-h-72 flex-col gap-2 overflow-y-auto pr-1">
        {groups.length === 0 ? <p className="py-2 text-center text-xs text-muted-foreground">No shapes match.</p> : null}
        {groups.map(({ group, items }) => (
          <section key={group} aria-label={group}>
            <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{group}</h4>
            <div className="grid grid-cols-3 gap-1">
              {items.map(({ id, def }) => (
                <button
                  key={id}
                  type="button"
                  title={def.label}
                  aria-label={`${group}: ${def.label}`}
                  aria-pressed={(value ?? "rect") === id}
                  onClick={() => onPick(id)}
                  className={cn(
                    "flex flex-col items-center gap-0.5 rounded-md p-1 text-foreground transition-colors hover:bg-accent",
                    (value ?? "rect") === id && "bg-accent ring-1 ring-ring",
                  )}
                >
                  <ShapePreview shape={id} />
                  <span className="w-full truncate text-center text-xs text-muted-foreground">{def.label}</span>
                </button>
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
