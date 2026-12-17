import { describe, expect, it } from "vitest";
import { planningCanvasItemInputSchema, type PlanningCanvasIssueQuery } from "@paperclipai/shared";
import type { NodeLinkMeta } from "@/components/planning-canvas/nodes/link-meta";
import type { TypedNodeMeta } from "@/components/planning-canvas/nodes/typed-meta";
import { buildMadeFromIndex, madeFromKeys, madeIntoKeys, switchTargets, switchView, viewQueryOf } from "@/components/planning-canvas/nodes/view-switch";

const UUID = "11111111-1111-4111-8111-111111111111";
const ISSUE_B = "22222222-2222-4222-8222-222222222222";
const query: PlanningCanvasIssueQuery = { kind: "issues", filter: { projectId: UUID, status: ["todo", "in_progress"] }, limit: 50 };

const asItem = (kind: string, data: unknown) => ({
  itemType: "node", key: "n1", kind, x: 0, y: 0, width: 240, height: 160, zIndex: 1, color: "blue", title: "t", content: "", data,
});

describe("view switch", () => {
  it("kanban to table to timeline to kanban keeps the query byte for byte", () => {
    const start = JSON.stringify(query);
    let meta: TypedNodeMeta = { kind: "kanban", data: { source: query, groupBy: "status", collapsed: [] } };
    for (const to of ["table", "timeline", "kanban"] as const) {
      const next = switchView(meta, to)!;
      expect(next.kind).toBe(to);
      expect(planningCanvasItemInputSchema.safeParse(asItem(next.kind, next.data)).success).toBe(true);
      meta = { kind: next.kind, data: next.data } as TypedNodeMeta;
      expect(JSON.stringify(viewQueryOf(meta))).toBe(start);
    }
  });

  it("offers no switch to a static or connector table, a projects timeline, or another kind", () => {
    const columns = [{ id: "c", name: "A", type: "text" as const }];
    expect(switchTargets({ kind: "table", data: { columns, rows: [] } })).toEqual([]);
    expect(switchTargets({ kind: "table", data: { columns, rows: [], source: { tool: "t", params: {}, fetchedAt: "2026-12-17", fetchedBy: "x", agentId: "a", issueId: "i" } } })).toEqual([]);
    expect(switchTargets({ kind: "timeline", data: { source: { kind: "projects" }, scale: "week" } })).toEqual([]);
    expect(switchTargets({ kind: "markdown", data: { markdown: "x" } })).toEqual([]);
    expect(switchTargets({ kind: "kanban", data: { source: query, groupBy: "status", collapsed: [] } })).toEqual(["table", "timeline"]);
  });
});

describe("made from", () => {
  const linked = (links: string[], refKind: NodeLinkMeta["refKind"] = null, refId: string | null = null): NodeLinkMeta => ({ links, refKind, refId });

  it("finds two stickies on this board and none on another board", () => {
    const board = [{ id: "s1", kind: "sticky" }, { id: "s2", kind: "sticky" }, { id: "s3", kind: "sticky" }, { id: "card", kind: "issue" }] as never[];
    const meta = new Map([["s1", linked([UUID])], ["s2", linked([UUID, ISSUE_B])], ["s3", linked([ISSUE_B])], ["card", linked([], "issue", UUID)]]);
    const index = buildMadeFromIndex(board, meta);
    expect(madeFromKeys(index, UUID)).toEqual(["s1", "s2"]);
    expect(madeIntoKeys(index, [UUID])).toEqual(["card"]);
    const other = buildMadeFromIndex([{ id: "x", kind: "sticky" }] as never[], new Map([["x", linked([ISSUE_B])]]));
    expect(madeFromKeys(other, UUID)).toEqual([]);
    expect(madeIntoKeys(other, [UUID])).toEqual([]);
  });
});
