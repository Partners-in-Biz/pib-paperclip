import type { PlanningCanvasComputedSpec, PlanningCanvasTableCellValue, PlanningCanvasTableColumn } from "@paperclipai/shared";
import { formatTick } from "@/components/planning-canvas/nodes/chart/chart-data";

/**
 * Computed table columns (PAR-14257 D 16). Pure and never stored: the table worked out on every draw.
 * Only a real finite number counts. Text such as `=1+1`, `<b>`, `5` or `1e309` is a skipped cell: it is
 * never parsed or evaluated, and it renders as plain text.
 */

export interface ComputedCellResult {
  /** The number to show, or null when there is nothing to show (an empty cell). */
  value: number | null;
  /** Cells that held something that is not a number and were left out. */
  skipped: number;
}

export interface ComputedColumnResult {
  /** One result per row, in row order. */
  cells: ComputedCellResult[];
  skipped: number;
}

type Cells = Record<string, PlanningCanvasTableCellValue>;

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isBlank = (v: unknown) => v === null || v === undefined || v === "";

/** Stays finite: a sum that overflows is shown as empty rather than as Infinity. */
const finite = (v: number): number | null => (Number.isFinite(v) ? v : null);

export function computeCell(cells: Cells, spec: PlanningCanvasComputedSpec): ComputedCellResult {
  let skipped = 0;
  const numbers: number[] = [];
  for (const id of spec.args) {
    const v = cells[id];
    if (isNum(v)) numbers.push(v);
    else if (!isBlank(v)) skipped += 1;
  }
  if (spec.fn === "weighted_sum") {
    const weight = spec.weightColumnId ? cells[spec.weightColumnId] : undefined;
    if (!isNum(weight)) return { value: null, skipped: skipped + (isBlank(weight) ? 0 : 1) };
    if (numbers.length === 0) return { value: null, skipped };
    return { value: finite(numbers.reduce((total, n) => total + n, 0) * weight), skipped };
  }
  if (numbers.length === 0) return { value: null, skipped };
  const total = numbers.reduce((sum, n) => sum + n, 0);
  if (spec.fn === "count") return { value: numbers.length, skipped };
  if (spec.fn === "average") return { value: finite(total / numbers.length), skipped };
  return { value: finite(total), skipped };
}

/** A computed column over every row. `cellsOfRows` holds the stored cells of each row; a computed column is never stored, so one computed column never feeds another. */
export function computeColumn(column: PlanningCanvasTableColumn, cellsOfRows: Cells[]): ComputedColumnResult {
  const spec = column.type === "computed" ? column.computed : undefined;
  if (!spec) return { cells: cellsOfRows.map(() => ({ value: null, skipped: 0 })), skipped: 0 };
  const cells = cellsOfRows.map((cells) => computeCell(cells, spec));
  return { cells, skipped: cells.reduce((total, c) => total + c.skipped, 0) };
}

/** What a computed cell shows: the number, or nothing. */
export function formatComputed(result: ComputedCellResult): string {
  return result.value === null ? "" : formatTick(result.value);
}

export const COMPUTED_FN_LABELS: Record<PlanningCanvasComputedSpec["fn"], string> = {
  sum: "Sum",
  average: "Average",
  weighted_sum: "Weighted sum",
  count: "Count of numbers",
};

export const COMPUTED_HELP =
  "A computed column is worked out on every draw and never saved. Only numbers count; text is skipped and the skipped count shows. " +
  "Scoring grid: add number columns Impact and Effort, a number column Weight, then a computed column using Weighted sum over Impact and Effort with Weight as the weight. " +
  "Each row shows (Impact + Effort) x Weight.";
