import { X } from "lucide-react";
import { PLANNING_CANVAS_COMPUTED_FNS, PLANNING_CANVAS_TABLE_COLUMN_TYPES, type PlanningCanvasComputedFn, type PlanningCanvasTableData } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { COLUMN_NAME_MAX_LENGTH, computedInputs, removeColumn, renameColumn, setColumnType, setComputed } from "@/components/planning-canvas/nodes/table-edit";
import { COMPUTED_FN_LABELS, COMPUTED_HELP } from "@/components/planning-canvas/nodes/table-computed";

const FIELD = "w-full min-w-0 rounded-sm border border-border bg-background px-1.5 py-1 text-xs text-foreground";
const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
const titleCase = (key: string) => key.replace(/^\w/, (ch) => ch.toUpperCase());

/** Edits one extra column of a table: its name, type and, for a computed column, what it reads. */
export function TableColumnEditor({ data, colId, onChange, onClose }: { data: PlanningCanvasTableData; colId: string; onChange: (next: PlanningCanvasTableData) => void; onClose: () => void }) {
  const column = data.columns.find((c) => c.id === colId);
  if (!column) return null;
  const spec = column.computed;
  const inputs = computedInputs(data, colId);
  const patch = (next: Partial<NonNullable<typeof spec>>) => spec && onChange(setComputed(data, colId, { ...spec, ...next }));
  const toggle = (id: string) => {
    if (!spec) return;
    const has = spec.args.includes(id);
    if (has ? spec.args.length > 1 : spec.args.length < 4) patch({ args: has ? spec.args.filter((a) => a !== id) : [...spec.args, id] });
  };
  return (
    <section aria-label={`Edit column ${column.name}`} className="flex max-h-48 min-w-0 shrink-0 flex-col gap-1.5 overflow-auto rounded-sm border border-border bg-muted/30 p-1.5 text-xs" onPointerDown={stop} onDoubleClick={stop}>
      <div className="flex items-center gap-1">
        <input aria-label="Column name" className={FIELD} value={column.name} maxLength={COLUMN_NAME_MAX_LENGTH} onChange={(e) => onChange(renameColumn(data, colId, e.target.value))} />
        <select aria-label="Column type" className={FIELD} value={column.type} onChange={(e) => onChange(setColumnType(data, colId, e.target.value as typeof column.type))}>
          {PLANNING_CANVAS_TABLE_COLUMN_TYPES.map((type) => (
            <option key={type} value={type} disabled={type === "computed" && inputs.length === 0}>{titleCase(type)}</option>
          ))}
        </select>
        <Button type="button" size="xs" variant="ghost" aria-label="Close column editor" onClick={onClose}><X className="size-3" /></Button>
      </div>
      {spec ? (
        <div className="flex flex-col gap-1">
          <select aria-label="Computed function" className={FIELD} value={spec.fn} onChange={(e) => patch({ fn: e.target.value as PlanningCanvasComputedFn, weightColumnId: e.target.value === "weighted_sum" ? (spec.weightColumnId ?? (inputs.find((c) => !spec.args.includes(c.id)) ?? inputs[0])?.id) : undefined })}>
            {PLANNING_CANVAS_COMPUTED_FNS.map((fn) => <option key={fn} value={fn}>{COMPUTED_FN_LABELS[fn]}</option>)}
          </select>
          <fieldset className="flex flex-wrap gap-x-2 gap-y-0.5">
            <legend className="text-muted-foreground">Read 1 to 4 columns</legend>
            {inputs.map((c) => (
              <label key={c.id} className="flex items-center gap-1">
                <input type="checkbox" checked={spec.args.includes(c.id)} onChange={() => toggle(c.id)} />
                <span className="max-w-32 truncate">{c.name || "Untitled"}</span>
              </label>
            ))}
          </fieldset>
          {spec.fn === "weighted_sum" ? (
            <select aria-label="Weight column" className={FIELD} value={spec.weightColumnId ?? ""} onChange={(e) => patch({ weightColumnId: e.target.value })}>
              {inputs.map((c) => <option key={c.id} value={c.id}>Weight: {c.name || "Untitled"}</option>)}
            </select>
          ) : null}
        </div>
      ) : null}
      <p className="text-muted-foreground">{COMPUTED_HELP}</p>
      <Button type="button" size="xs" variant="ghost" className="self-start text-destructive" onClick={() => { onChange(removeColumn(data, colId)); onClose(); }}>Remove column</Button>
    </section>
  );
}
