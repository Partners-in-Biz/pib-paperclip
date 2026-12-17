// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CanvasConnector, CanvasNode, CanvasStroke } from "@paperclipai/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { switchView } from "@/components/planning-canvas/nodes/view-switch";

vi.mock("@/api/planningCanvases", () => ({
  planningCanvasesApi: {
    get: vi.fn(async () => ({ id: "b1", revision: 1, items: [], data: { nodes: [], connectors: [], strokes: [] } })),
    applyOps: vi.fn(async () => ({ revision: 2, results: [] })),
    readSince: vi.fn(async () => ({ revision: 1, items: [] })),
    applyOpsKeepalive: vi.fn(),
  },
}));
vi.mock("@/api/auth", () => ({ authApi: { getSession: vi.fn(async () => ({ user: { id: "u1" } })) } }));

import { useCanvasOpStore } from "./useCanvasOpStore";

type Handle = ReturnType<typeof useCanvasOpStore>;
let handle: Handle;
let state: { nodes: CanvasNode[] };

function Probe() {
  const [nodes, setNodes] = useState<CanvasNode[]>([]);
  const [connectors, setConnectors] = useState<CanvasConnector[]>([]);
  const [strokes, setStrokes] = useState<CanvasStroke[]>([]);
  handle = useCanvasOpStore({ companyId: "c1", boardId: "b1", nodes, connectors, strokes, setNodes, setConnectors, setStrokes, notify: vi.fn(), onHydrate: vi.fn() });
  state = { nodes };
  return null;
}

let root: Root; let container: HTMLDivElement; let client: QueryClient;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  client = new QueryClient();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); client.clear(); });

it("setNodeKind changes only kind and data, and the stored data is the switchView result", async () => {
  await act(async () => root.render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>));
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(handle.loaded).toBe(true);

  const query = { kind: "issues" as const, filter: { status: ["todo"] }, limit: 50 };
  const table = { columns: [{ id: "title", name: "Title", type: "text" as const }], rows: [], query };
  const base = { x: 120, y: 80, width: 300, height: 200, zIndex: 3, color: "blue", title: "Sprint", content: "" };
  await act(async () => { handle.addItem("t1", { kind: "table", data: table as never, ...base }); });
  const before = state.nodes.find((n) => n.id === "t1")!;
  const linksBefore = handle.linkMeta.get("t1");

  const next = switchView({ kind: "table", data: table } as never, "kanban")!;
  await act(async () => { handle.setNodeKind("t1", next.kind, next.data); });

  const after = state.nodes.find((n) => n.id === "t1")!;
  // The page node keeps every field (position, size, color, title); the kind change lives in the typed meta.
  // `content` is the derived text summary of the typed data, so it changes with the view.
  const { content: _c, ...restBefore } = before;
  const { content: _c2, ...restAfter } = after;
  expect(restAfter).toEqual(restBefore);
  expect(after).toMatchObject({ x: 120, y: 80, width: 300, height: 200, zIndex: 3, color: "blue", title: "Sprint" });
  expect(handle.linkMeta.get("t1")).toEqual(linksBefore);
  // typedMeta is read back from the store item, so this is the stored data.
  expect(handle.typedMeta.get("t1")).toEqual({ kind: "kanban", data: next.data });
});
