// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@/api/planningCanvases", () => ({ planningCanvasesApi: { query: api.query } }));
vi.mock("@/api/issues", () => ({ issuesApi: { update: vi.fn() } }));
vi.mock("@/api/goals", () => ({ goalsApi: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/api/projects", () => ({ projectsApi: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/lib/router", async () => {
  const { Link } = await import("react-router-dom");
  return { Link };
});
vi.mock("@/components/StatusIcon", () => ({ StatusIcon: () => null }));
vi.mock("@/components/PriorityIcon", () => ({ PriorityIcon: () => null }));
import { CanvasRefContext } from "@/components/planning-canvas/nodes/canvas-context";
import { CanvasRefsContext } from "@/components/planning-canvas/nodes/canvas-refs";
import type { NodeLinkMeta } from "@/components/planning-canvas/nodes/link-meta";
import { NodesLayer } from "@/components/planning-canvas/nodes/NodeView";
import { newKanban } from "@/components/planning-canvas/nodes/issue-board";

const ISSUE = "11111111-1111-4111-8111-111111111111";
const box = { x: 0, width: 260, height: 140, zIndex: 1, color: "slate", title: "", content: "" };
const nodes = [
  { id: "s1", kind: "sticky", y: 0, ...box },
  { id: "s2", kind: "sticky", y: 200, ...box },
  { id: "card", kind: "issue", y: 400, ...box },
  { id: "kb", kind: "kanban", y: 600, ...box },
];
const linkMeta = new Map<string, NodeLinkMeta>([
  ["s1", { refKind: null, refId: null, links: [ISSUE] }],
  ["s2", { refKind: null, refId: null, links: [ISSUE] }],
  ["card", { refKind: "issue", refId: ISSUE, links: [] }],
]);
const typedMeta = new Map([["kb", { kind: "kanban", data: newKanban() }]]);
const refs = new Map([[ISSUE, { id: ISSUE, identifier: "PAR-1", title: "Linked issue", status: "todo" }]]);

let root: Root; let container: HTMLDivElement;
const setSelectedNodeIds = vi.fn();
const focusNodeOnBoard = vi.fn();
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  setSelectedNodeIds.mockReset(); focusNodeOnBoard.mockReset(); api.query.mockReset();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

async function mount(visible: typeof nodes, all: typeof nodes | undefined) {
  const c = { nodes, sortedNodes: visible, selectedNodeIds: [], editingNodeId: null, connectFromId: null, notesById: new Map(), agents: [], selectedCompanyId: "c", activeBoard: { id: "b" }, opStore: { setNodeData: vi.fn(), linkMeta }, setSelectedNodeIds, focusNodeOnBoard };
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <CanvasRefContext.Provider value={{ current: c } as never}>
            <CanvasRefsContext.Provider value={refs as never}>
              <NodesLayer nodes={visible as never} allNodes={all as never} selectedNodeIds={[]} editingNodeId={null} connectFromId={null} notesById={new Map()} linkMeta={linkMeta} typedMeta={typedMeta as never} lowDetail={false} />
            </CanvasRefsContext.Provider>
          </CanvasRefContext.Provider>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
}
const pills = (text: string) => [...container.querySelectorAll("button")].filter((b) => b.textContent?.trim() === text);

it("the real NodesLayer shows Made from 2 on the card and Made into on each sticky, and a click selects the stickies", async () => {
  api.query.mockResolvedValue({ issues: [], limit: 200 });
  await mount(nodes, nodes);
  expect(pills("Made into")).toHaveLength(2);
  const from = pills("Made from 2");
  expect(from).toHaveLength(1);
  await act(async () => from[0]!.click());
  expect(setSelectedNodeIds).toHaveBeenCalledWith(["s1", "s2"]);
  await act(async () => pills("Made into")[0]!.click());
  expect(setSelectedNodeIds).toHaveBeenLastCalledWith(["card"]);
});

it("counts stickies that are off screen: allNodes, not the culled nodes, feeds the index", async () => {
  api.query.mockResolvedValue({ issues: [], limit: 200 });
  await mount(nodes.filter((n) => n.id === "card"), nodes);
  expect(pills("Made from 2")).toHaveLength(1);
});

it("a kanban card of a linked issue shows Made from 2 and a click selects the stickies", async () => {
  api.query.mockResolvedValue({
    issues: [{ id: ISSUE, identifier: "PAR-1", title: "Linked issue", status: "todo", priority: "medium", projectId: null, assigneeAgentId: null, assigneeUserId: null, startedAt: null, completedAt: null, createdAt: "2026-11-01T00:00:00.000Z" }],
    limit: 200,
  });
  await mount(nodes.filter((n) => n.id === "kb"), nodes);
  await vi.waitFor(() => expect(pills("Made from 2")).toHaveLength(1));
  await act(async () => pills("Made from 2")[0]!.click());
  expect(setSelectedNodeIds).toHaveBeenCalledWith(["s1", "s2"]);
});
