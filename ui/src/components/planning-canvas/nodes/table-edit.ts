import { PLANNING_CANVAS_LIMITS, type PlanningCanvasComputedSpec, type PlanningCanvasTableCellValue, type PlanningCanvasTableColumn, type PlanningCanvasTableColumnType, type PlanningCanvasTableData } from "@paperclipai/shared";
import { createCanvasId } from "@/lib/planning-canvas-helpers";

/** Pure edits of a table node's data. Each returns `data` itself when the edit is refused (cap reached, unknown id). */

export const CELL_MAX_LENGTH = 10_000;
export const COLUMN_NAME_MAX_LENGTH = 200;

export function newTable(): PlanningCanvasTableData {
  const columns = ["Item", "Owner", "Status"].map((name) => ({ id: createCanvasId("col"), name, type: "text" as const }));
  return { columns, rows: [{ id: createCanvasId("row"), cells: {} }, { id: createCanvasId("row"), cells: {} }] };
}

export function canAddRow(data: PlanningCanvasTableData) {
  return data.rows.length < PLANNING_CANVAS_LIMITS.tableRowsMax;
}

export function canAddColumn(data: PlanningCanvasTableData) {
  return data.columns.length < PLANNING_CANVAS_LIMITS.tableColumnsMax;
}

export function addRow(data: PlanningCanvasTableData): PlanningCanvasTableData {
  if (!canAddRow(data)) return data;
  return { ...data, rows: [...data.rows, { id: createCanvasId("row"), cells: {} }] };
}

export function removeRow(data: PlanningCanvasTableData, rowId: string): PlanningCanvasTableData {
  if (!data.rows.some((row) => row.id === rowId)) return data;
  return { ...data, rows: data.rows.filter((row) => row.id !== rowId) };
}

export function addColumn(data: PlanningCanvasTableData): PlanningCanvasTableData {
  if (!canAddColumn(data)) return data;
  return { ...data, columns: [...data.columns, { id: createCanvasId("col"), name: `Column ${data.columns.length + 1}`, type: "text" }] };
}

export function removeColumn(data: PlanningCanvasTableData, colId: string): PlanningCanvasTableData {
  if (!data.columns.some((column) => column.id === colId)) return data;
  return {
    ...data,
    // A computed column that read the removed one loses that input; with none left it becomes a text column, so the data stays valid.
    columns: data.columns
      .filter((column) => column.id !== colId)
      .map((column) => {
        const spec = column.computed;
        if (!spec || (!spec.args.includes(colId) && spec.weightColumnId !== colId)) return column;
        const args = spec.args.filter((id) => id !== colId);
        if (args.length === 0 || (spec.fn === "weighted_sum" && spec.weightColumnId === colId)) return { id: column.id, name: column.name, type: "text" as const };
        return { ...column, computed: { ...spec, args } };
      }),
    rows: data.rows.map((row) => {
      const { [colId]: _gone, ...cells } = row.cells;
      return { ...row, cells };
    }),
  };
}

export function renameColumn(data: PlanningCanvasTableData, colId: string, name: string): PlanningCanvasTableData {
  return { ...data, columns: data.columns.map((column) => (column.id === colId ? { ...column, name: name.slice(0, COLUMN_NAME_MAX_LENGTH) } : column)) };
}

/** A number column keeps a finite number (or text while it is not one); an empty cell is null. */
export function parseCell(type: string, raw: string): PlanningCanvasTableCellValue {
  const text = raw.slice(0, CELL_MAX_LENGTH);
  if (text === "") return null;
  if (type === "number") {
    const value = Number(text);
    return Number.isFinite(value) && text.trim() !== "" ? value : text;
  }
  return text;
}

export function setCell(data: PlanningCanvasTableData, rowId: string, colId: string, raw: string): PlanningCanvasTableData {
  const column = data.columns.find((c) => c.id === colId);
  if (!column || column.type === "computed") return data;
  const value = parseCell(column.type, raw);
  return { ...data, rows: data.rows.map((row) => (row.id === rowId ? { ...row, cells: { ...row.cells, [colId]: value } } : row)) };
}

/** Columns a computed column may read: every column but computed ones. */
export const computedInputs = (data: PlanningCanvasTableData, selfId: string) => data.columns.filter((column) => column.id !== selfId && column.type !== "computed");

/** Retype a column. To `computed` it starts as a sum of the first other column; refused when there is none. */
export function setColumnType(data: PlanningCanvasTableData, colId: string, type: PlanningCanvasTableColumnType): PlanningCanvasTableData {
  const column = data.columns.find((c) => c.id === colId);
  if (!column || column.type === type) return data;
  let next: PlanningCanvasTableColumn = { id: column.id, name: column.name, type };
  if (type === "computed") {
    const first = computedInputs(data, colId)[0];
    if (!first) return data;
    next = { ...next, computed: { fn: "sum", args: [first.id] } };
  }
  return { ...data, columns: data.columns.map((c) => (c.id === colId ? next : c)) };
}

/** Change what a computed column reads. 1 to 4 inputs from other plain columns; `weighted_sum` needs a weight column and no other function has one. */
export function setComputed(data: PlanningCanvasTableData, colId: string, spec: PlanningCanvasComputedSpec): PlanningCanvasTableData {
  const column = data.columns.find((c) => c.id === colId);
  if (!column || column.type !== "computed") return data;
  const valid = new Set(computedInputs(data, colId).map((c) => c.id));
  const args = [...new Set(spec.args)].filter((id) => valid.has(id)).slice(0, 4);
  if (args.length === 0) return data;
  const weight = spec.fn === "weighted_sum" && spec.weightColumnId && valid.has(spec.weightColumnId) ? spec.weightColumnId : undefined;
  if (spec.fn === "weighted_sum" && !weight) return data;
  const computed: PlanningCanvasComputedSpec = weight ? { fn: spec.fn, args, weightColumnId: weight } : { fn: spec.fn, args };
  return { ...data, columns: data.columns.map((c) => (c.id === colId ? { ...c, computed } : c)) };
}

/**
 * Set a custom value of an issue row of a query table. The value lives on a row keyed by `issueId`;
 * the issue itself is never written. The row stays when the issue leaves the query, so its values come back.
 */
export function setIssueCell(data: PlanningCanvasTableData, issueId: string, colId: string, raw: string): PlanningCanvasTableData {
  const column = data.columns.find((c) => c.id === colId);
  if (!column || column.type === "computed") return data;
  const value = parseCell(column.type, raw);
  const row = data.rows.find((r) => r.issueId === issueId);
  if (!row) {
    if (value === null || !canAddRow(data)) return data;
    return { ...data, rows: [...data.rows, { id: createCanvasId("row"), issueId, cells: { [colId]: value } }] };
  }
  return { ...data, rows: data.rows.map((r) => (r === row ? { ...r, cells: { ...r.cells, [colId]: value } } : r)) };
}
