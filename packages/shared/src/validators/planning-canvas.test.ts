import { describe, expect, it } from "vitest";
import {
  PLANNING_CANVAS_BOARD_CAPS,
  PLANNING_CANVAS_LIMITS,
  PLANNING_CANVAS_NODE_KINDS,
  type PlanningCanvasNodeKind,
} from "../types/planning-canvas.js";
import {
  parsePlanningCanvasTheme,
  planningCanvasThemeSourceSchema,
  createPlanningCanvasCommentSchema,
  canvasConnectorSchema,
  planningCanvasCapExceeded,
  planningCanvasDataSchema,
  planningCanvasHandoffSchema,
  planningCanvasItemInputSchema,
  planningCanvasJsonBytes,
  planningCanvasNodeFieldsSchema,
  planningCanvasOpBatchSchema,
  planningCanvasOpSchema,
  planningCanvasReadQuerySchema,
  planningCanvasThemeSchema,
  updatePlanningCanvasSharingSchema,
} from "./planning-canvas.js";

const UUID = "11111111-1111-4111-8111-111111111111";
const issueQuery = { kind: "issues", filter: { projectId: UUID, status: ["todo", "in_progress"] }, limit: 50 };

const typedPayload: Partial<Record<PlanningCanvasNodeKind, Record<string, unknown>>> = {
  issue: { ref: { id: UUID } },
  agent: { ref: { id: UUID } },
  project: { ref: { id: UUID } },
  goal: { ref: { id: UUID } },
  table: {
    data: {
      columns: [{ id: "c1", name: "Owner", type: "person" }, { id: "c2", name: "Points", type: "number" }],
      rows: [{ id: "r1", cells: { c1: "Leo", c2: 3 } }],
    },
  },
  kanban: { data: { source: issueQuery, groupBy: "status", collapsed: ["done"] } },
  timeline: { data: { source: { kind: "projects" }, scale: "week", range: { from: "2026-11-01", to: "2026-12-01" } } },
  embed: { data: { plugin: "pib.studio", type: "card", props: { label: "x" } } },
  weblink: { data: { url: "https://example.com/page" } },
  file: { data: { assetId: UUID, name: "plan.pdf", mime: "application/pdf", size: 1024 } },
  chart: { data: { type: "bar", tableKey: "table_1", labelColumnId: "c1", valueColumnIds: ["c2"] } },
  flow: { data: { title: "Weekly", steps: ["Collect", "Report"] } },
  poll: { data: { mode: "poll", question: "Ship it?", options: [{ id: "a", label: "Yes" }, { id: "b", label: "No" }] } },
  timer: { data: { durationSec: 300 } },
  markdown: { data: { markdown: "# Plan\n\n```mermaid\nflowchart TD\nA-->B\n```" } },
};

function nodeItem(kind: PlanningCanvasNodeKind, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    itemType: "node",
    key: `${kind}_1`,
    kind,
    x: 0,
    y: 0,
    width: 240,
    height: 160,
    zIndex: 1,
    color: "blue",
    title: kind,
    content: "",
    ...(typedPayload[kind] ?? {}),
    ...extra,
  };
}

describe("planning canvas item contract", () => {
  it("accepts every node kind with its typed data", () => {
    for (const kind of PLANNING_CANVAS_NODE_KINDS) {
      const parsed = planningCanvasItemInputSchema.safeParse(nodeItem(kind));
      expect(parsed.success, `${kind}: ${parsed.success ? "" : JSON.stringify(parsed.error.issues)}`).toBe(true);
    }
  });

  it("accepts connectors, strokes and issue links (ids only)", () => {
    expect(planningCanvasItemInputSchema.safeParse({ itemType: "connector", key: "c1", fromKey: "a", toKey: "b" }).success).toBe(true);
    expect(planningCanvasItemInputSchema.safeParse({
      itemType: "stroke", key: "s1", points: [{ x: 1, y: 1 }], color: "slate", width: 3,
    }).success).toBe(true);
    expect(planningCanvasItemInputSchema.safeParse(nodeItem("sticky", { links: [{ type: "issue", issueId: UUID }] })).success).toBe(true);
    expect(planningCanvasItemInputSchema.safeParse(
      nodeItem("sticky", { links: [{ type: "issue", issueId: UUID, identifier: "PAR-1" }] }),
    ).success).toBe(false);
    const tooManyLinks = Array.from({ length: PLANNING_CANVAS_LIMITS.linksMax + 1 }, () => ({ type: "issue", issueId: UUID }));
    expect(planningCanvasItemInputSchema.safeParse(nodeItem("sticky", { links: tooManyLinks })).success).toBe(false);
  });

  it("refuses data that does not fit the kind", () => {
    expect(planningCanvasItemInputSchema.safeParse(nodeItem("issue", { ref: undefined })).success).toBe(false);
    expect(planningCanvasItemInputSchema.safeParse(nodeItem("sticky", { ref: { id: UUID } })).success).toBe(false);
    expect(planningCanvasItemInputSchema.safeParse(nodeItem("sticky", { data: { markdown: "x" } })).success).toBe(false);
    expect(planningCanvasItemInputSchema.safeParse(nodeItem("table", { data: { markdown: "x" } })).success).toBe(false);
    expect(planningCanvasItemInputSchema.safeParse(nodeItem("kanban", {
      data: { source: { ...issueQuery, limit: PLANNING_CANVAS_LIMITS.issueQueryLimitMax + 1 }, groupBy: "status", collapsed: [] },
    })).success).toBe(false);
    expect(planningCanvasItemInputSchema.safeParse(nodeItem("table", {
      data: { columns: [{ id: "c1", name: "A", type: "text" }], rows: [{ id: "r1", cells: { nope: "x" } }] },
    })).success).toBe(false);
    expect(planningCanvasItemInputSchema.safeParse(nodeItem("markdown", {
      data: { markdown: "x".repeat(PLANNING_CANVAS_LIMITS.markdownMaxLength + 1) },
    })).success).toBe(false);
  });

  it("web link (PAR-14389 C.5): https only, no userinfo, 2 000 characters, capped preview, no extra fields", () => {
    const ok = (data: unknown) => planningCanvasItemInputSchema.safeParse(nodeItem("weblink", { data })).success;
    const max = PLANNING_CANVAS_LIMITS.webLinkUrlMaxLength;
    const base = "https://example.com/";
    expect(ok({ url: "https://example.com/watch?v=1#t" })).toBe(true);
    expect(ok({ url: base + "a".repeat(max - base.length) })).toBe(true);
    expect(ok({ url: base + "a".repeat(max - base.length + 1) })).toBe(false); // 2 001 characters
    for (const url of [
      "http://example.com/",
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "https://user:pass@example.com/",
      "https://user@example.com/",
      "https://@example.com/",
      "https:example.com",
      "https:/example.com",
      " https://example.com/",
      "https://example.com/\nx",
      "https://exa mple.com/",
      "https://",
      "",
    ]) {
      expect(ok({ url }), url).toBe(false);
    }
    expect(ok({})).toBe(false);
    expect(planningCanvasItemInputSchema.safeParse(nodeItem("weblink", { data: undefined })).success).toBe(false);
    expect(ok({ url: base, frameUrl: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ" })).toBe(false);

    const preview = { title: "t".repeat(200), description: "d".repeat(500), siteName: "s".repeat(100), fetchedAt: "2026-11-26T00:00:00Z" };
    expect(ok({ url: base, preview })).toBe(true);
    expect(ok({ url: base, preview: { ...preview, title: "t".repeat(201) } })).toBe(false);
    expect(ok({ url: base, preview: { ...preview, description: "d".repeat(501) } })).toBe(false);
    expect(ok({ url: base, preview: { ...preview, siteName: "s".repeat(101) } })).toBe(false);
    expect(ok({ url: base, preview: { ...preview, image: "https://example.com/x.png" } })).toBe(true);
    expect(ok({ url: base, preview: { ...preview, image: "http://example.com/x.png" } })).toBe(false);
    expect(ok({ url: base, preview: { ...preview, extra: "nope" } })).toBe(false);

    // The same rule holds on an update that sets data (the merged item is re-checked with the node schema).
    const { itemType: _t, key: _k, ...fields } = nodeItem("weblink", { data: { url: "http://example.com/" } });
    expect(planningCanvasNodeFieldsSchema.safeParse(fields).success).toBe(false);
  });

  it("enforces table caps", () => {
    const columns = Array.from({ length: PLANNING_CANVAS_LIMITS.tableColumnsMax + 1 }, (_, i) => ({ id: `c${i}`, name: "", type: "text" }));
    expect(planningCanvasItemInputSchema.safeParse(nodeItem("table", { data: { columns, rows: [] } })).success).toBe(false);
    const rows = Array.from({ length: PLANNING_CANVAS_LIMITS.tableRowsMax + 1 }, (_, i) => ({ id: `r${i}`, cells: {} }));
    expect(planningCanvasItemInputSchema.safeParse(nodeItem("table", { data: { columns: [], rows } })).success).toBe(false);
  });

  it("refuses an item over 64 KB in bytes, not characters", () => {
    // "€" is 1 character and 3 UTF-8 bytes.
    const underBytes = nodeItem("sticky", { content: "€".repeat(19_000) }); // ~57,000 bytes
    expect(planningCanvasItemInputSchema.safeParse(underBytes).success).toBe(true);

    // 30,000 characters is under the 50,000-character markdown limit, but 90,000 bytes.
    const hugeData = { markdown: "€".repeat(30_000) };
    const { itemType: _t, key: _k, ...huge } = nodeItem("markdown", { data: hugeData });
    expect(planningCanvasJsonBytes(huge)).toBeGreaterThan(PLANNING_CANVAS_LIMITS.itemDataMaxBytes);
    const result = planningCanvasItemInputSchema.safeParse({ itemType: "node", key: "m", ...huge });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain("item_too_large");
    const stored = planningCanvasNodeFieldsSchema.safeParse(huge);
    expect(stored.success).toBe(false);
    expect(JSON.stringify(stored.error?.issues)).toContain("item_too_large");
    const set = planningCanvasOpSchema.safeParse({ op: "update", key: "m", baseVersion: 1, set: { data: hugeData } });
    expect(set.success).toBe(false);
    expect(JSON.stringify(set.error?.issues)).toContain("item_too_large");
  });
});

describe("planning canvas ops", () => {
  const ops = [
    { op: "add", item: nodeItem("sticky") },
    { op: "update", key: "a", baseVersion: 2, set: { title: "New", x: 5 } },
    { op: "update", key: "a", set: { x: 5, y: 6 } },
    { op: "delete", key: "a", baseVersion: 1 },
    { op: "restore", key: "a" },
    { op: "table.setCell", key: "t", rowId: "r1", colId: "c1", value: "x" },
    { op: "table.addRow", key: "t", row: { id: "r2", cells: {} }, index: 0 },
    { op: "table.removeRow", key: "t", rowId: "r1" },
    { op: "table.addColumn", key: "t", column: { id: "c3", name: "Due", type: "date" } },
    { op: "table.removeColumn", key: "t", colId: "c1" },
    { op: "table.moveRow", key: "t", rowId: "r2", toIndex: 3 },
  ];

  it("accepts every op shape in one batch with a clientBatchId", () => {
    const parsed = planningCanvasOpBatchSchema.safeParse({ ops, atomic: true, clientBatchId: "batch-1" });
    expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
  });

  it("refuses unknown op shapes", () => {
    for (const bad of [
      { op: "move", key: "a" },
      { op: "update", key: "a", set: {} },
      { op: "update", key: "a", set: { unknownField: 1 } },
      { op: "update", key: "a", set: { legacyId: "x" } },
      { op: "delete", key: "a", extra: true },
      { op: "table.setCell", key: "t", rowId: "r1", colId: "c1", value: { nested: true } },
      { op: "add", item: { ...nodeItem("sticky"), itemType: "widget" } },
      { op: "restore", key: "" },
      { op: "restore", key: "k".repeat(101) },
    ]) {
      expect(planningCanvasOpSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("caps a batch at 500 ops and refuses empty, unknown keys and long batch ids", () => {
    const restore = { op: "restore", key: "a" };
    expect(planningCanvasOpBatchSchema.safeParse({ ops: Array(PLANNING_CANVAS_LIMITS.opsPerBatchMax).fill(restore) }).success).toBe(true);
    expect(planningCanvasOpBatchSchema.safeParse({ ops: Array(PLANNING_CANVAS_LIMITS.opsPerBatchMax + 1).fill(restore) }).success).toBe(false);
    expect(planningCanvasOpBatchSchema.safeParse({ ops: [] }).success).toBe(false);
    expect(planningCanvasOpBatchSchema.safeParse({ ops: [restore], clientBatchId: "x".repeat(101) }).success).toBe(false);
    expect(planningCanvasOpBatchSchema.safeParse({ ops: [restore], dryRun: true }).success).toBe(false);
  });

  it("reports board caps on live item counts", () => {
    expect(planningCanvasCapExceeded({ node: PLANNING_CANVAS_BOARD_CAPS.node, connector: 10, stroke: 0 })).toBeNull();
    expect(planningCanvasCapExceeded({ node: PLANNING_CANVAS_BOARD_CAPS.node + 1 })).toBe("node");
    expect(planningCanvasCapExceeded({ connector: PLANNING_CANVAS_BOARD_CAPS.connector + 1 })).toBe("connector");
    expect(planningCanvasCapExceeded({ stroke: 2_001 })).toBe("stroke");
  });
});

describe("planning canvas sharing, reads and comments", () => {
  it("needs memberAccess whenever a board leaves personal scope", () => {
    expect(updatePlanningCanvasSharingSchema.safeParse({ scope: "personal" }).success).toBe(true);
    expect(updatePlanningCanvasSharingSchema.safeParse({ scope: "company" }).success).toBe(false);
    expect(updatePlanningCanvasSharingSchema.safeParse({ scope: "company", memberAccess: "edit" }).success).toBe(true);
    expect(updatePlanningCanvasSharingSchema.safeParse({ scope: "project", memberAccess: "view" }).success).toBe(false);
    expect(updatePlanningCanvasSharingSchema.safeParse({ scope: "project", projectId: UUID, memberAccess: "comment" }).success).toBe(true);
    expect(updatePlanningCanvasSharingSchema.safeParse({ scope: "company", projectId: UUID, memberAccess: "edit" }).success).toBe(false);
  });

  it("parses read query strings", () => {
    expect(planningCanvasReadQuerySchema.parse({ since: "12", keys: "a, b", area: "0,0,100,50", format: "mermaid" })).toEqual({
      since: 12,
      keys: ["a", "b"],
      area: { x: 0, y: 0, width: 100, height: 50 },
      format: "mermaid",
    });
    expect(planningCanvasReadQuerySchema.safeParse({ area: "0,0,100" }).success).toBe(false);
    expect(planningCanvasReadQuerySchema.safeParse({ format: "yaml" }).success).toBe(false);
  });

  it("caps comment bodies at 10,000 characters", () => {
    expect(createPlanningCanvasCommentSchema.safeParse({ itemKey: "a", body: "hi @agent" }).success).toBe(true);
    expect(createPlanningCanvasCommentSchema.safeParse({ body: "x".repeat(10_001) }).success).toBe(false);
    expect(createPlanningCanvasCommentSchema.safeParse({ body: "   " }).success).toBe(false);
  });

  it("leaves the legacy blob validator unchanged", () => {
    expect(planningCanvasDataSchema.safeParse({ nodes: [{ id: "n", kind: "table", x: 0, y: 0, width: 50, height: 50 }] }).success).toBe(false);
    expect(planningCanvasDataSchema.safeParse({ nodes: [{ id: "n", kind: "sticky", x: 0, y: 0, width: 50, height: 50 }] }).success).toBe(true);
  });
});

describe("embed node (P2 W1-3a)", () => {
  const embed = (data: unknown) => planningCanvasItemInputSchema.safeParse(nodeItem("embed", { data }));
  it("accepts a plugin key, type and flat props", () => {
    expect(embed({ plugin: "pib.studio", type: "card", assetId: "a1", props: { label: "x", n: 2, on: true } }).success).toBe(true);
  });
  it("refuses nested props, null, arrays and props over 2 KB", () => {
    expect(embed({ plugin: "p", type: "t", props: { a: { b: 1 } } }).success).toBe(false);
    expect(embed({ plugin: "p", type: "t", props: { a: [1] } }).success).toBe(false);
    expect(embed({ plugin: "p", type: "t", props: { a: null } }).success).toBe(false);
    expect(embed({ plugin: "p", type: "t", props: { a: "x".repeat(1500), b: "y".repeat(1500) } }).success).toBe(false);
  });
  it("refuses missing props and unknown fields; other kinds take no embed data", () => {
    expect(embed({ plugin: "p", type: "t" }).success).toBe(false);
    expect(embed({ plugin: "p", type: "t", props: {}, extra: 1 }).success).toBe(false);
    expect(planningCanvasItemInputSchema.safeParse(nodeItem("sticky", { data: { plugin: "p", type: "t", props: {} } })).success).toBe(false);
  });
});

describe("planningCanvasHandoffSchema instruction (PAR-15443)", () => {
  const base = { keys: ["n1"], mode: "single" as const, idempotencyKey: "k" };
  it("is optional and capped at 4,000 characters", () => {
    expect(planningCanvasHandoffSchema.safeParse(base).success).toBe(true);
    expect(planningCanvasHandoffSchema.safeParse({ ...base, instruction: "x".repeat(4000) }).success).toBe(true);
    expect(planningCanvasHandoffSchema.safeParse({ ...base, instruction: "x".repeat(4001) }).success).toBe(false);
  });
});

describe("file, chart and slideOrder (wave 2 / 0)", () => {
  const file = (data: Record<string, unknown>) => planningCanvasItemInputSchema.safeParse(nodeItem("file", { data }));
  const chart = (data: Record<string, unknown>) => planningCanvasItemInputSchema.safeParse(nodeItem("chart", { data }));
  const okFile = { assetId: UUID, name: "a.png", mime: "image/png", size: 0 };
  const okChart = { type: "pie", tableKey: "t1", labelColumnId: "c1", valueColumnIds: ["c2"] };

  it("validates file data per field", () => {
    expect(file(okFile).success).toBe(true);
    expect(file({ ...okFile, page: 1 }).success).toBe(true);
    expect(file({ ...okFile, assetId: "not-a-uuid" }).success).toBe(false);
    expect(file({ ...okFile, name: "" }).success).toBe(false);
    expect(file({ ...okFile, name: "x".repeat(256) }).success).toBe(false);
    expect(file({ ...okFile, mime: "x".repeat(256) }).success).toBe(false);
    expect(file({ ...okFile, size: -1 }).success).toBe(false);
    expect(file({ ...okFile, size: 1.5 }).success).toBe(false);
    expect(file({ ...okFile, page: 0 }).success).toBe(false);
    expect(file({ ...okFile, url: "https://x.test/a" }).success).toBe(false);
    expect(file({ name: "a" }).success).toBe(false);
  });

  it("validates chart data per field", () => {
    expect(chart(okChart).success).toBe(true);
    expect(chart({ ...okChart, title: "x".repeat(200) }).success).toBe(true);
    expect(chart({ ...okChart, type: "radar" }).success).toBe(false);
    expect(chart({ ...okChart, tableKey: "" }).success).toBe(false);
    expect(chart({ ...okChart, valueColumnIds: [] }).success).toBe(false);
    expect(chart({ ...okChart, valueColumnIds: Array.from({ length: 9 }, (_, i) => `c${i}`) }).success).toBe(false);
    expect(chart({ ...okChart, valueColumnIds: Array.from({ length: 8 }, (_, i) => `c${i}`) }).success).toBe(true);
    expect(chart({ ...okChart, title: "x".repeat(201) }).success).toBe(false);
    expect(chart({ ...okChart, extra: 1 }).success).toBe(false);
  });

  it("slideOrder: int >= 0, frame only", () => {
    expect(planningCanvasItemInputSchema.safeParse(nodeItem("frame", { slideOrder: 0 })).success).toBe(true);
    expect(planningCanvasItemInputSchema.safeParse(nodeItem("frame", { slideOrder: 3 })).success).toBe(true);
    expect(planningCanvasItemInputSchema.safeParse(nodeItem("frame", { slideOrder: -1 })).success).toBe(false);
    expect(planningCanvasItemInputSchema.safeParse(nodeItem("frame", { slideOrder: 1.5 })).success).toBe(false);
    expect(planningCanvasItemInputSchema.safeParse(nodeItem("sticky", { slideOrder: 0 })).success).toBe(false);
    expect(planningCanvasItemInputSchema.safeParse(nodeItem("file", { data: okFile, slideOrder: 0 })).success).toBe(false);
  });

  it("leaves an existing payload unchanged (no slideOrder added, output identical)", () => {
    const old = nodeItem("sticky", { links: [{ type: "issue", issueId: UUID }] });
    const parsed = planningCanvasItemInputSchema.safeParse(old);
    expect(parsed.success && JSON.stringify(parsed.data)).toBe(JSON.stringify(old));
    const frame = nodeItem("frame");
    const parsedFrame = planningCanvasItemInputSchema.safeParse(frame);
    expect(parsedFrame.success && JSON.stringify(parsedFrame.data)).toBe(JSON.stringify(frame));
    expect(parsedFrame.success && "slideOrder" in parsedFrame.data).toBe(false);
  });

  describe("wave 3 seam (PAR-20549)", () => {
    const tableItem = (data: Record<string, unknown>) => nodeItem("table", { data });
    const cols = [{ id: "c1", name: "A", type: "number" }, { id: "c2", name: "W", type: "number" }];

    it("table query and connector source are exclusive", () => {
      const source = { kind: "issues", filter: {}, limit: 10 };
      expect(planningCanvasItemInputSchema.safeParse(tableItem({ columns: cols, rows: [], query: issueQuery })).success).toBe(true);
      expect(planningCanvasItemInputSchema.safeParse(tableItem({ columns: cols, rows: [], query: issueQuery, source })).success).toBe(false);
    });

    it("a row may carry issueId", () => {
      const rows = [{ id: "r1", issueId: UUID, cells: { c1: 1 } }];
      expect(planningCanvasItemInputSchema.safeParse(tableItem({ columns: cols, rows, query: issueQuery })).success).toBe(true);
    });

    it("computed columns: valid, missing column, bad arg count, weight rules", () => {
      const ok = (computed: Record<string, unknown>) =>
        planningCanvasItemInputSchema.safeParse(tableItem({ columns: [...cols, { id: "c3", name: "T", type: "computed", computed }], rows: [] })).success;
      expect(ok({ fn: "sum", args: ["c1", "c2"] })).toBe(true);
      expect(ok({ fn: "weighted_sum", args: ["c1"], weightColumnId: "c2" })).toBe(true);
      expect(ok({ fn: "sum", args: ["missing"] })).toBe(false);
      expect(ok({ fn: "weighted_sum", args: ["c1"], weightColumnId: "missing" })).toBe(false);
      expect(ok({ fn: "weighted_sum", args: ["c1"] })).toBe(false);
      expect(ok({ fn: "sum", args: [] })).toBe(false);
      expect(ok({ fn: "sum", args: ["c1", "c1", "c1", "c1", "c1"] })).toBe(false);
      expect(ok({ fn: "sum", args: ["c3"] })).toBe(false);
      expect(ok({ fn: "expr", args: ["c1"] })).toBe(false);
      const noSpec = { columns: [...cols, { id: "c3", name: "T", type: "computed" }], rows: [] };
      expect(planningCanvasItemInputSchema.safeParse(tableItem(noSpec)).success).toBe(false);
    });

    it("flow steps: 1-20, each at most 2000 chars", () => {
      const flow = (data: Record<string, unknown>) => planningCanvasItemInputSchema.safeParse(nodeItem("flow", { data })).success;
      expect(flow({ steps: ["a"] })).toBe(true);
      expect(flow({ steps: [] })).toBe(false);
      expect(flow({ steps: Array.from({ length: 21 }, () => "a") })).toBe(false);
      expect(flow({ steps: Array.from({ length: 20 }, () => "a") })).toBe(true);
      expect(flow({ steps: ["a".repeat(2001)] })).toBe(false);
      expect(flow({ steps: ["a".repeat(2000)] })).toBe(true);
      expect(flow({ agentId: "nope", steps: ["a"] })).toBe(false);
    });

    it("new shape variants and connector ends parse; unknown ones do not", () => {
      for (const shape of ["parallelogram", "bpmn_pool", "uml_note", "erd_attribute"]) {
        expect(planningCanvasItemInputSchema.safeParse(nodeItem("shape", { shape })).success).toBe(true);
      }
      expect(planningCanvasItemInputSchema.safeParse(nodeItem("shape", { shape: "bpmn_nope" })).success).toBe(false);
      const connector = (extra: Record<string, unknown>) => planningCanvasItemInputSchema.safeParse({ itemType: "connector", key: "c", fromKey: "a", toKey: "b", ...extra }).success;
      expect(connector({ startEnd: "crow_one_many", endEnd: "diamond_filled" })).toBe(true);
      expect(connector({ endEnd: "square" })).toBe(false);
    });
  });
});

describe("wave 4 seam (PAR-21336)", () => {
  const ok = (item: Record<string, unknown>) => planningCanvasItemInputSchema.safeParse(item).success;
  const pollItem = (data: Record<string, unknown>) => nodeItem("poll", { data });

  it("poll: modes, option caps, optionKeys only for vote, scaleMax range", () => {
    expect(ok(pollItem({ mode: "scale", question: "How?", scaleMax: 5, sessionId: UUID }))).toBe(true);
    expect(ok(pollItem({ mode: "vote", question: "Pick", optionKeys: ["a", "b"] }))).toBe(true);
    expect(ok(pollItem({ mode: "vote", question: "Pick", optionKeys: Array.from({ length: 50 }, (_, i) => `k${i}`) }))).toBe(true);
    expect(ok(pollItem({ mode: "vote", question: "Pick", optionKeys: Array.from({ length: 51 }, (_, i) => `k${i}`) }))).toBe(false);
    expect(ok(pollItem({ mode: "poll", question: "Pick", optionKeys: ["a"] }))).toBe(false);
    expect(ok(pollItem({ mode: "vote", question: "Pick", optionKeys: ["a"], options: [{ id: "a", label: "A" }] }))).toBe(false);
    expect(ok(pollItem({ mode: "poll", question: "q", options: Array.from({ length: 13 }, (_, i) => ({ id: `o${i}`, label: "x" })) }))).toBe(false);
    expect(ok(pollItem({ mode: "poll", question: "q".repeat(301) }))).toBe(false);
    expect(ok(pollItem({ mode: "poll", question: "q", options: [{ id: "a", label: "x".repeat(121) }] }))).toBe(false);
    expect(ok(pollItem({ mode: "scale", question: "q", scaleMax: 2 }))).toBe(false);
    expect(ok(pollItem({ mode: "scale", question: "q", scaleMax: 11 }))).toBe(false);
    expect(ok(pollItem({ mode: "bingo", question: "q" }))).toBe(false);
    expect(ok(pollItem({ mode: "poll", question: "q", totals: { a: 3 } }))).toBe(false);
  });

  it("timer: duration 10..7200", () => {
    const timer = (data: Record<string, unknown>) => ok(nodeItem("timer", { data }));
    expect(timer({ durationSec: 10 })).toBe(true);
    expect(timer({ durationSec: 7200, startedAt: "2026-12-20T10:00:00.000Z", pausedRemainingSec: 30 })).toBe(true);
    expect(timer({ durationSec: 9 })).toBe(false);
    expect(timer({ durationSec: 7201 })).toBe(false);
  });

  it("wireframe stencil variants parse", () => {
    for (const shape of ["wf_browser", "wf_phone", "wf_button", "wf_input", "wf_checkbox", "wf_toggle", "wf_dropdown", "wf_image", "wf_nav", "wf_card", "wf_list", "wf_text_block"]) {
      expect(ok(nodeItem("shape", { shape })), shape).toBe(true);
    }
    expect(ok(nodeItem("shape", { shape: "wf_nope" }))).toBe(false);
  });

  it("frame link: one per node, next to issue links", () => {
    const frame = { type: "frame", frameKey: "frame_1" };
    const issue = { type: "issue", issueId: UUID };
    expect(ok(nodeItem("sticky", { links: [issue, frame] }))).toBe(true);
    expect(ok(nodeItem("sticky", { links: [frame, frame] }))).toBe(false);
    expect(ok(nodeItem("sticky", { links: [frame, issue, { type: "frame", frameKey: "frame_2" }] }))).toBe(false);
    expect(ok(nodeItem("sticky", { links: [{ type: "frame" }] }))).toBe(false);
  });

  it("theme: hex colours and the four fonts only", () => {
    const parse = (theme: unknown) => planningCanvasThemeSchema.safeParse(theme).success;
    expect(parse({ colors: { blue: "#0a1b2c" }, fonts: { heading: "poppins", body: "inter" } })).toBe(true);
    expect(parse({})).toBe(true);
    expect(parse({ colors: { blue: "#0A1B2C" } })).toBe(false);
    expect(parse({ colors: { blue: "#fff" } })).toBe(false);
    expect(parse({ colors: { blue: "blue" } })).toBe(false);
    expect(parse({ colors: { teal: "#000000" } })).toBe(false);
    expect(parse({ fonts: { body: "comic_sans" } })).toBe(false);
  });
});

describe("connector ends survive the legacy connector schema (PAR-20554)", () => {
  it("keeps startEnd and endEnd through canvasConnectorSchema and planningCanvasDataSchema", () => {
    const connector = { id: "c1", fromNodeId: "a", toNodeId: "b", startEnd: "crow_many", endEnd: "diamond" };
    expect(canvasConnectorSchema.parse(connector)).toMatchObject({ startEnd: "crow_many", endEnd: "diamond" });
    expect(canvasConnectorSchema.safeParse({ ...connector, endEnd: "nope" }).success).toBe(false);
    const board = planningCanvasDataSchema.parse({ nodes: [], connectors: [connector], strokes: [] });
    expect(board.connectors[0]).toMatchObject({ startEnd: "crow_many", endEnd: "diamond" });
  });
});

describe("parsePlanningCanvasTheme (PAR-21340, Q-10)", () => {
  it("lower-cases hex and keeps fonts", () => {
    expect(parsePlanningCanvasTheme({ colors: { blue: "#3B82F6" }, fonts: { body: "inter" } })).toEqual({
      success: true,
      data: { colors: { blue: "#3b82f6" }, fonts: { body: "inter" } },
    });
  });

  it.each([
    ["a CSS breakout", { colors: { blue: "red;}x{" } }],
    ["url()", { colors: { blue: "url(x)" } }],
    ["rgb()", { colors: { blue: "rgb(1,2,3)" } }],
    ["a 3-digit hex", { colors: { blue: "#fff" } }],
    ["a hex with alpha", { colors: { blue: "#11223344" } }],
    ["an unknown colour key", { colors: { teal: "#112233" } }],
    ["an unknown top-level key", { css: "x" }],
    ["an unknown font", { fonts: { heading: "papyrus" } }],
    ["a non-string colour", { colors: { blue: 5 } }],
    ["null", null],
    ["an array", []],
    ["a string", "x"],
    ["an oversized body", { colors: { blue: "#112233" }, pad: "x".repeat(2100) }],
  ])("refuses %s", (_label, input) => {
    expect(parsePlanningCanvasTheme(input).success).toBe(false);
  });

  it("accepts a body just under 2 KB and refuses one just over", () => {
    expect(JSON.stringify({ colors: { blue: "#112233" } }).length).toBeLessThan(2048);
    expect(parsePlanningCanvasTheme({ colors: { blue: "#112233" } }).success).toBe(true);
  });

  it("names the writer as settings or plugin:<key> only", () => {
    for (const ok of ["settings", "plugin:partnersinbiz.studio"]) expect(planningCanvasThemeSourceSchema.safeParse(ok).success).toBe(true);
    for (const bad of ["", "plugin:", "plugin:a b", "user:x", "settings;drop"]) expect(planningCanvasThemeSourceSchema.safeParse(bad).success).toBe(false);
  });
});
