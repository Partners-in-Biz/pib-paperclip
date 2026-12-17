import { describe, expect, it } from "vitest";
import { planningCanvasTableDataSchema, type PlanningCanvasComputedSpec, type PlanningCanvasTableData } from "@paperclipai/shared";
import { computeCell, computeColumn, formatComputed } from "@/components/planning-canvas/nodes/table-computed";
import { addColumn, removeColumn, setCell, setColumnType, setComputed, setIssueCell } from "@/components/planning-canvas/nodes/table-edit";

const ISSUE = "11111111-1111-4111-8111-111111111111";
const spec = (fn: PlanningCanvasComputedSpec["fn"], args = ["a", "b"], weightColumnId?: string): PlanningCanvasComputedSpec => ({ fn, args, ...(weightColumnId ? { weightColumnId } : {}) });

describe("computeCell", () => {
  it("sum, average, count and weighted_sum over numbers", () => {
    expect(computeCell({ a: 2, b: 4 }, spec("sum"))).toEqual({ value: 6, skipped: 0 });
    expect(computeCell({ a: 2, b: 4 }, spec("average"))).toEqual({ value: 3, skipped: 0 });
    expect(computeCell({ a: 2, b: 4 }, spec("count"))).toEqual({ value: 2, skipped: 0 });
    expect(computeCell({ a: 2, b: 4, w: 3 }, spec("weighted_sum", ["a", "b"], "w"))).toEqual({ value: 18, skipped: 0 });
  });

  it("never evaluates text: =1+1, <b>, 5 and 1e309 are skipped and counted", () => {
    for (const text of ["=1+1", "<b>", "5", "1e309", "Infinity"]) {
      expect(computeCell({ a: text, b: 1 }, spec("sum"))).toEqual({ value: 1, skipped: 1 });
      expect(computeCell({ a: text }, spec("sum", ["a"]))).toEqual({ value: null, skipped: 1 });
    }
    expect(computeCell({ a: Infinity, b: NaN }, spec("sum"))).toEqual({ value: null, skipped: 2 });
    expect(computeCell({ a: true, b: 1 }, spec("average"))).toEqual({ value: 1, skipped: 1 });
  });

  it("an empty column gives an empty result", () => {
    for (const fn of ["sum", "average", "count"] as const) expect(computeCell({}, spec(fn))).toEqual({ value: null, skipped: 0 });
    expect(computeCell({ a: null, b: "" }, spec("sum"))).toEqual({ value: null, skipped: 0 });
    expect(computeCell({ a: 1 }, spec("weighted_sum", ["a"], "w"))).toEqual({ value: null, skipped: 0 });
    expect(computeCell({ a: 1, w: "heavy" }, spec("weighted_sum", ["a"], "w"))).toEqual({ value: null, skipped: 1 });
  });

  it("a sum that overflows is empty, not Infinity", () => {
    expect(computeCell({ a: Number.MAX_VALUE, b: Number.MAX_VALUE }, spec("sum")).value).toBeNull();
  });
});

describe("computeColumn", () => {
  const column = { id: "c", name: "Score", type: "computed" as const, computed: spec("sum") };
  it("one result per row and a skipped total", () => {
    const out = computeColumn(column, [{ a: 1, b: 2 }, { a: "x", b: 2 }, {}]);
    expect(out.cells.map(formatComputed)).toEqual(["3", "2", ""]);
    expect(out.skipped).toBe(1);
  });
  it("a column that is not computed draws empty", () => {
    expect(computeColumn({ id: "c", name: "T", type: "text" }, [{ a: 1 }]).cells[0]).toEqual({ value: null, skipped: 0 });
    expect(computeColumn({ id: "c", name: "T", type: "computed" }, [{ a: 1 }]).cells[0]).toEqual({ value: null, skipped: 0 });
  });
});

describe("column edits", () => {
  const base: PlanningCanvasTableData = {
    columns: [{ id: "a", name: "A", type: "number" }, { id: "b", name: "B", type: "number" }, { id: "w", name: "W", type: "number" }],
    rows: [{ id: "r1", cells: { a: 1, b: 2, w: 3 } }],
  };

  it("retypes a column to computed and keeps the data valid", () => {
    const added = addColumn(base);
    const id = added.columns[3].id;
    const typed = setColumnType(added, id, "computed");
    expect(typed.columns[3]).toMatchObject({ type: "computed", computed: { fn: "sum", args: ["a"] } });
    const weighted = setComputed(typed, id, spec("weighted_sum", ["a", "b"], "w"));
    expect(planningCanvasTableDataSchema.safeParse(weighted).success).toBe(true);
    expect(weighted.columns[3].computed).toEqual(spec("weighted_sum", ["a", "b"], "w"));
  });

  it("refuses a bad spec: no weight, no inputs, more than four, itself, a computed column", () => {
    const added = addColumn(base);
    const id = added.columns[3].id;
    const typed = setColumnType(added, id, "computed");
    expect(setComputed(typed, id, spec("weighted_sum", ["a"]))).toBe(typed);
    expect(setComputed(typed, id, spec("sum", []))).toBe(typed);
    expect(setComputed(typed, id, spec("sum", [id]))).toBe(typed);
    const five = { ...base, columns: ["a", "b", "w", "d", "e"].map((x) => ({ id: x, name: x, type: "number" as const })) };
    const added5 = addColumn(five);
    const col = added5.columns[5].id;
    const typed5 = setColumnType(added5, col, "computed");
    expect(setComputed(typed5, col, spec("sum", ["a", "b", "w", "d", "e"])).columns[5].computed?.args).toHaveLength(4);
    expect(setColumnType({ columns: [{ id: "only", name: "x", type: "text" }], rows: [] }, "only", "computed").columns[0].type).toBe("text");
  });

  it("removing an input keeps the table valid", () => {
    const added = addColumn(base);
    const id = added.columns[3].id;
    const typed = setComputed(setColumnType(added, id, "computed"), id, spec("weighted_sum", ["a", "b"], "w"));
    const noB = removeColumn(typed, "b");
    expect(noB.columns[2].computed).toEqual(spec("weighted_sum", ["a"], "w"));
    expect(planningCanvasTableDataSchema.safeParse(noB).success).toBe(true);
    const noW = removeColumn(typed, "w");
    expect(noW.columns[2]).toEqual({ id, name: added.columns[3].name, type: "text" });
    expect(planningCanvasTableDataSchema.safeParse(noW).success).toBe(true);
    const none = removeColumn(removeColumn(setComputed(setColumnType(added, id, "computed"), id, spec("sum", ["a"])), "a"), "zzz");
    expect(none.columns.find((c) => c.id === id)?.type).toBe("text");
  });

  it("a computed cell is never written", () => {
    const added = addColumn(base);
    const id = added.columns[3].id;
    const typed = setColumnType(added, id, "computed");
    expect(setCell(typed, "r1", id, "9")).toBe(typed);
    expect(setIssueCell({ ...typed, query: { kind: "issues", filter: {}, limit: 5 } }, ISSUE, id, "9").rows).toHaveLength(1);
  });
});

describe("issue-bound custom values", () => {
  const query = { kind: "issues" as const, filter: {}, limit: 50 };
  const data: PlanningCanvasTableData = { columns: [{ id: "title", name: "Title", type: "text" }, { id: "x", name: "Score", type: "number" }], rows: [], query };

  it("keeps a value on a row keyed by issueId, and it survives the issue leaving and re-entering", () => {
    const set = setIssueCell(data, ISSUE, "x", "7");
    expect(set.rows).toEqual([expect.objectContaining({ issueId: ISSUE, cells: { x: 7 } })]);
    expect(planningCanvasTableDataSchema.safeParse(set).success).toBe(true);
    // The issue is not in the query for a while: its row is untouched, then it comes back.
    const other = setIssueCell(set, "22222222-2222-4222-8222-222222222222", "x", "1");
    expect(other.rows).toHaveLength(2);
    expect(other.rows.find((r) => r.issueId === ISSUE)?.cells.x).toBe(7);
    expect(setIssueCell(other, ISSUE, "x", "8").rows.find((r) => r.issueId === ISSUE)?.cells.x).toBe(8);
  });

  it("an empty value creates no row; an unknown column or a full table is refused", () => {
    expect(setIssueCell(data, ISSUE, "x", "")).toBe(data);
    expect(setIssueCell(data, ISSUE, "nope", "1")).toBe(data);
  });

  it("removing a column keeps the query and drops its values", () => {
    const set = setIssueCell(data, ISSUE, "x", "7");
    const removed = removeColumn(set, "x");
    expect(removed.query).toEqual(query);
    expect(removed.rows[0].cells).toEqual({});
  });
});
