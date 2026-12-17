// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import type { PlanningCanvasTableData } from "@paperclipai/shared";

const api = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@/api/planningCanvases", () => ({ planningCanvasesApi: { query: api.query } }));
vi.mock("@/lib/router", () => ({ Link: ({ children, to }: { children: unknown; to: string }) => <a href={to}>{children as never}</a> }));
vi.mock("@/components/StatusIcon", () => ({ StatusIcon: () => null }));
vi.mock("@/components/PriorityIcon", () => ({ PriorityIcon: () => null }));
import { CanvasRefContext } from "@/components/planning-canvas/nodes/canvas-context";
import { TableNode } from "@/components/planning-canvas/nodes/TableNode";
import { QUERY_TABLE_COLUMNS } from "@/components/planning-canvas/nodes/view-switch";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.clearAllMocks());

const ID1 = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";
const issue = (id: string, n: number) => ({ id, identifier: `PAR-${n}`, title: `Issue ${n}`, status: "todo", priority: "medium", projectId: null, assigneeAgentId: null, assigneeUserId: null, startedAt: null, completedAt: null, createdAt: "2026-11-01T00:00:00.000Z" });
const query = { kind: "issues" as const, filter: {}, limit: 50 };

async function mount(node: ReactElement, setNodeData = vi.fn()) {
  const host = document.createElement("div");
  document.body.append(host);
  await act(async () => {
    createRoot(host).render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <CanvasRefContext.Provider value={{ current: { selectedCompanyId: "c", activeBoard: { id: "b" }, agents: [], opStore: { setNodeData } } } as never}>{node}</CanvasRefContext.Provider>
      </QueryClientProvider>,
    );
  });
  return { host, setNodeData };
}

it("a query table shows custom and computed columns for issues, and an edit stores a row keyed by issueId", async () => {
  api.query.mockResolvedValue({ issues: [issue(ID1, 1), issue(ID2, 2)], limit: 50 });
  const data: PlanningCanvasTableData = {
    columns: [...QUERY_TABLE_COLUMNS, { id: "a", name: "Impact", type: "number" }, { id: "b", name: "Effort", type: "number" }, { id: "t", name: "Total", type: "computed", computed: { fn: "sum", args: ["a", "b"] } }],
    rows: [{ id: "r1", issueId: ID1, cells: { a: 3, b: "=1+1" } }],
    query,
  };
  const { host, setNodeData } = await mount(<TableNode nodeKey="t" title="" data={data} />);
  await vi.waitFor(() => expect(host.textContent).toContain("Issue 2"));
  const rows = [...host.querySelectorAll("tbody tr")];
  expect(rows[0].textContent).toContain("3"); // total of 3 and the skipped text
  expect(rows[1].textContent).not.toContain("NaN");
  expect(host.textContent).toContain("1 skipped");
  expect(host.querySelectorAll("tbody input")).toHaveLength(4); // Impact and Effort for two issues; Total is text
  const input = host.querySelectorAll<HTMLInputElement>('input[aria-label="Impact cell"]')[1];
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    set.call(input, "9");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const next = setNodeData.mock.calls[0][1] as PlanningCanvasTableData;
  expect(next.query).toEqual(query);
  expect(next.rows.find((r) => r.issueId === ID2)?.cells.a).toBe(9);
});

it("renders text cells as text and 50 columns without evaluating anything", async () => {
  api.query.mockResolvedValue({ issues: [issue(ID1, 1)], limit: 50 });
  const extra = Array.from({ length: 46 }, (_, i) => ({ id: `x${i}`, name: `C${i}`, type: "text" as const }));
  const data: PlanningCanvasTableData = { columns: [...QUERY_TABLE_COLUMNS, ...extra], rows: [{ id: "r", issueId: ID1, cells: { x0: "<b>bold</b>" } }], query };
  const { host } = await mount(<TableNode nodeKey="t" title="" data={data} />);
  await vi.waitFor(() => expect(host.querySelectorAll("thead th").length).toBe(51));
  expect(host.querySelector("tbody b")).toBeNull();
  expect(host.querySelector<HTMLInputElement>('input[aria-label="C0 cell"]')!.value).toBe("<b>bold</b>");
});

it("a static table shows the column editor with the scoring grid example", async () => {
  const data: PlanningCanvasTableData = {
    columns: [{ id: "a", name: "Impact", type: "number" }, { id: "t", name: "Total", type: "computed", computed: { fn: "sum", args: ["a"] } }],
    rows: [{ id: "r", cells: { a: "x" } }],
  };
  const { host } = await mount(<TableNode nodeKey="t" title="" data={data} />);
  expect(host.textContent).toContain("1 skipped");
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Edit column Total"]')!.click());
  expect(host.textContent).toContain("Scoring grid");
  expect(host.querySelector('select[aria-label="Computed function"]')).not.toBeNull();
});
