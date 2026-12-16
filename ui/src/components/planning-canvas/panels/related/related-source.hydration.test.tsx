// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CanvasConnector, CanvasNode, CanvasStroke } from "@paperclipai/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// A board read as the server returns it: an embed card, an issue ref card and a plain sticky.
const { items } = vi.hoisted(() => {
  const base = { x: 0, y: 0, width: 280, height: 160, zIndex: 1, color: "slate", title: "", content: "" };
  return { items: [
  { key: "emb", itemType: "node", data: { ...base, kind: "embed", data: { plugin: "crm", type: "company", assetId: "co1", props: {} } } },
  { key: "iss", itemType: "node", data: { ...base, x: 400, kind: "issue", ref: { id: "i1" } } },
  { key: "dup", itemType: "node", data: { ...base, x: 800, kind: "issue", ref: { id: "i2" } } },
  { key: "st", itemType: "node", data: { ...base, y: 400, kind: "sticky" } },
  ] };
});

vi.mock("@/api/planningCanvases", async () => {
  // Page nodes come from the same conversion the server runs (planning-canvases service).
  const { planningCanvasItemsToLegacyBlob } = await import("@paperclipai/shared");
  const data = planningCanvasItemsToLegacyBlob(items as never, { viewport: { x: 0, y: 0, zoom: 1 }, refs: {} });
  return {
  planningCanvasesApi: {
    get: vi.fn(async () => ({ id: "b1", revision: 1, items, data })),
    applyOps: vi.fn(async () => ({ revision: 2, results: [] })),
    readSince: vi.fn(async () => ({ revision: 1, items: [] })),
    applyOpsKeepalive: vi.fn(),
  },
  };
});
vi.mock("@/api/auth", () => ({ authApi: { getSession: vi.fn(async () => ({ user: { id: "u1" } })) } }));

import { useCanvasOpStore } from "@/components/planning-canvas/store/useCanvasOpStore";
import { placeRelated } from "@/components/planning-canvas/state/placeRelated";
import { placementNodes, relatedSourceOf } from "./related-source";

let handle: ReturnType<typeof useCanvasOpStore>;
let nodes: CanvasNode[] = [];

function Probe() {
  const [n, setNodes] = useState<CanvasNode[]>([]);
  const [connectors, setConnectors] = useState<CanvasConnector[]>([]);
  const [strokes, setStrokes] = useState<CanvasStroke[]>([]);
  handle = useCanvasOpStore({ companyId: "c1", boardId: "b1", nodes: n, connectors, strokes, setNodes, setConnectors, setStrokes, notify: vi.fn(), onHydrate: vi.fn() });
  nodes = n;
  return null;
}

let root: Root; let container: HTMLDivElement; let client: QueryClient;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  client = new QueryClient();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); client.clear(); });

it("finds the Related source of hydrated embed and issue cards from the store, not the legacy node kind", async () => {
  await act(async () => root.render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>));
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(handle.loaded).toBe(true);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  // The page's legacy nodes do not say "embed" or "issue": that is why the store must decide.
  expect(byId.get("emb")?.kind).toBe("note");
  expect(byId.get("iss")?.kind).toBe("note");

  expect(relatedSourceOf(byId.get("emb"), handle)).toEqual({ kind: "embed", key: "emb", plugin: "crm", type: "company", assetId: "co1" });
  expect(relatedSourceOf(byId.get("iss"), handle)).toEqual({ kind: "issue", key: "iss", issueId: "i1" });
  expect(relatedSourceOf(byId.get("st"), handle)).toBeNull();

  // Placement reads the real kinds, so a subtask already on the board is joined, not added again.
  const placement = placementNodes(nodes, handle);
  const result = placeRelated({
    source: placement.find((n) => n.key === "iss")!,
    nodes: placement,
    records: [{ relation: "subtask", refKind: "issue", refId: "i2" }],
  });
  expect(result.addedNodes).toBe(0);
  expect(result.connectedExisting).toBe(1);
});
