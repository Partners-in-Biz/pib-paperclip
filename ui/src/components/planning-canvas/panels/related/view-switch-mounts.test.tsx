// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";

vi.mock("@/api/plugins", () => ({ pluginsApi: { bridgePerformAction: vi.fn() } }));
vi.mock("@/api/issues", () => ({ issuesApi: { list: vi.fn(async () => []) } }));
vi.mock("@/plugins/slots", () => ({ usePluginSlots: () => ({ slots: [] }) }));

import { ContextToolbar } from "@/components/planning-canvas/toolbar/FloatingToolbars";

const query = { kind: "issues", filter: { status: ["todo", "in_progress"] }, limit: 50 } as const;
const columns = [{ id: "c", name: "A", type: "text" }];
const card = (kind: string) => ({ id: "n1", kind, x: 0, y: 0, width: 280, height: 160, zIndex: 1, color: "slate", title: "", content: "" });

function controller(access: string, meta: unknown, kind = "table") {
  const setNodeKind = vi.fn();
  const node = card(kind);
  const c = {
    selectedCompanyId: "c1",
    notesById: new Map(), nodes: [node], connectors: [], setConnectors: vi.fn(), selectedConnectorId: null,
    setScheduleNote: vi.fn(), promoteStickyToNoteMutation: { isPending: false, mutate: vi.fn() },
    commitCanvasChange: vi.fn(), deleteSelection: vi.fn(), duplicateSelection: vi.fn(), handleGiveNodeToAgent: vi.fn(),
    setHandoffOpen: vi.fn(), setChatAsk: vi.fn(), setEditingNodeId: vi.fn(), setContextMenu: vi.fn(),
    selectedNodeIds: ["n1"], primarySelectedNode: node, nodeById: new Map([["n1", node]]),
    activeBoard: { id: "b1", scope: "project", memberAccess: access },
    opStore: { linkMeta: new Map(), addItems: vi.fn(), setNodeKind, typedMeta: new Map([["n1", meta]]) },
    relatedFor: null, setRelatedFor: vi.fn(),
  };
  return { c: c as unknown as CanvasController, setNodeKind };
}

let root: Root; let container: HTMLDivElement; let client: QueryClient;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  client = new QueryClient();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); client.clear(); });
const render = (node: React.ReactNode) => act(async () => root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
const showAs = () => [...container.querySelectorAll("button")].filter((b) => b.textContent?.startsWith("Show as"));

it("the real ContextToolbar offers the other two views to an editor and switches with the same query", async () => {
  const { c, setNodeKind } = controller("edit", { kind: "table", data: { columns, rows: [], query } });
  await render(<ContextToolbar c={c} />);
  expect(showAs().map((b) => b.textContent)).toEqual(["Show as kanban", "Show as timeline"]);
  await act(async () => showAs()[0]!.click());
  expect(setNodeKind).toHaveBeenCalledTimes(1);
  const [key, kind, data] = setNodeKind.mock.calls[0]!;
  expect(key).toBe("n1");
  expect(kind).toBe("kanban");
  expect(JSON.stringify((data as { source: unknown }).source)).toBe(JSON.stringify(query));
});

it("the real ContextToolbar shows no view switch without edit access", async () => {
  await render(<ContextToolbar c={controller("view", { kind: "table", data: { columns, rows: [], query } }).c} />);
  expect(showAs()).toHaveLength(0);
});

it("the real ContextToolbar shows no view switch for a static or connector table", async () => {
  await render(<ContextToolbar c={controller("edit", { kind: "table", data: { columns, rows: [] } }).c} />);
  expect(showAs()).toHaveLength(0);
  const source = { tool: "t", params: {}, fetchedAt: "2026-12-17", fetchedBy: "x", agentId: "a", issueId: "i" };
  act(() => root.unmount());
  root = createRoot(container);
  await render(<ContextToolbar c={controller("edit", { kind: "table", data: { columns, rows: [], source } }).c} />);
  expect(showAs()).toHaveLength(0);
});
