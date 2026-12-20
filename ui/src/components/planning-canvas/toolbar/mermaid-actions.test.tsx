// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";

vi.mock("@/api/plugins", () => ({ pluginsApi: { bridgePerformAction: vi.fn() } }));
vi.mock("@/api/issues", () => ({ issuesApi: { list: vi.fn(async () => []) } }));
vi.mock("@/plugins/slots", () => ({ usePluginSlots: () => ({ slots: [] }) }));

import { CanvasContextMenu } from "@/components/planning-canvas/toolbar/CanvasContextMenu";

const node = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: "note", x: 100, y: 50, width: 320, height: 240, zIndex: 3, color: "slate", title: "", content: "", ...extra });
const field = (extra: Record<string, unknown>) => ({ itemType: "node", fields: { kind: "shape", x: 0, y: 0, width: 120, height: 80, zIndex: 1, color: "slate", title: "", content: "", ...extra } });
const FLOW = "Plan\n\n```mermaid\nflowchart LR\nA([Start]) --> B[(Store)]\nB --x C{{Hex}}\n```\n";

function controller(opts: { access?: string; markdown?: string; selected?: string[]; nodeId?: string } = {}) {
  const { access = "edit", markdown = FLOW, selected = ["md"], nodeId = selected[0]! } = opts;
  const md = node("md");
  const items = new Map<string, unknown>([
    ["s1", field({ shape: "stadium", title: "Start", x: 0 })],
    ["s2", field({ shape: "cylinder", title: "Store", x: 300, zIndex: 2 })],
    ["s3", field({ shape: "document", title: "Spec", x: 600, zIndex: 2 })],
    ["k1", { itemType: "connector", fields: { fromKey: "s1", toKey: "s2", label: "writes", endEnd: "open" } }],
  ]);
  const nodes = [md, node("s1"), node("s2"), node("s3")];
  const c = {
    nodes, nodeById: new Map(nodes.map((n) => [n.id, n])), selectedNodeIds: selected, selectedConnectorId: null,
    setSelectedNodeIds: vi.fn(), setContextMenu: vi.fn(), setEditingNodeId: vi.fn(), duplicateSelection: vi.fn(), deleteSelection: vi.fn(), setChatAsk: vi.fn(),
    pushToast: vi.fn(), contextMenu: { nodeId, x: 10, y: 10 },
    activeBoard: { id: "b1", scope: "project", memberAccess: access },
    opStore: { linkMeta: new Map(), typedMeta: new Map([["md", { kind: "markdown", data: { markdown } }]]), addItems: vi.fn(), addItem: vi.fn(), getItems: () => items },
  };
  return c;
}

let root: Root; let container: HTMLDivElement; let client: QueryClient;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  client = new QueryClient();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); client.clear(); });
const render = (c: unknown) => act(async () => root.render(<QueryClientProvider client={client}><CanvasContextMenu c={c as CanvasController} /></QueryClientProvider>));
const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(label));

it("To shapes lays the flowchart out beside the markdown card in one batch and keeps the card", async () => {
  const c = controller();
  await render(c);
  await act(async () => button("To shapes")!.click());
  expect(c.opStore.addItems).toHaveBeenCalledTimes(1);
  const items = c.opStore.addItems.mock.calls[0]![0] as Array<Record<string, unknown>>;
  const shapes = items.filter((i) => i.itemType === "node");
  expect(shapes.map((i) => i.shape)).toEqual(["stadium", "cylinder", "hexagon"]);
  expect(Math.min(...shapes.map((i) => i.x as number))).toBeGreaterThanOrEqual(100 + 320 + 80);
  expect(shapes.every((i) => (i.zIndex as number) > 3)).toBe(true);
  expect(items.find((i) => i.itemType === "connector" && i.endEnd === "diamond_filled")).toBeTruthy();
  expect(c.deleteSelection).not.toHaveBeenCalled();
  expect(c.pushToast).toHaveBeenCalledWith(expect.objectContaining({ tone: "success" }));
});

it("To shapes names the line of a parse error and adds nothing", async () => {
  const c = controller({ markdown: "Intro\n\n```mermaid\nflowchart TD\nA --> B\nA x--x C\n```" });
  await render(c);
  await act(async () => button("To shapes")!.click());
  expect(c.opStore.addItems).not.toHaveBeenCalled();
  expect(c.pushToast).toHaveBeenCalledWith(expect.objectContaining({ tone: "error", body: expect.stringMatching(/^Line 6:/) }));
});

it("To Mermaid writes the selection into a new markdown card beside it", async () => {
  const c = controller({ selected: ["s1", "s2", "s3"] });
  await render(c);
  await act(async () => button("To Mermaid")!.click());
  expect(button("To shapes")).toBeUndefined();
  expect(c.opStore.addItem).toHaveBeenCalledTimes(1);
  const [, fields] = c.opStore.addItem.mock.calls[0]! as [string, { kind: string; x: number; data: { markdown: string } }];
  expect(fields.kind).toBe("markdown");
  expect(fields.x).toBe(600 + 120 + 80);
  const md = fields.data.markdown;
  expect(md.startsWith("```mermaid\nflowchart LR")).toBe(true);
  expect(md).toContain('(["Start"])');
  expect(md).toContain('[("Store")]');
  expect(md).toContain("%% s3 is a document shape");
  expect(md).toContain("--o|writes|");
});

it("hides both actions for view and comment access", async () => {
  for (const access of ["view", "comment"]) {
    const c = controller({ access, selected: ["md", "s1"] });
    await render(c);
    expect(button("To shapes")).toBeUndefined();
    expect(button("To Mermaid")).toBeUndefined();
  }
});

it("hides To shapes on a markdown card with no mermaid fence", async () => {
  await render(controller({ markdown: "just text" }));
  expect(button("To shapes")).toBeUndefined();
});

it("To Mermaid on a 20-shape selection exports all 20 nodes and their edges", async () => {
  const c = controller({ selected: [] });
  const ids = Array.from({ length: 20 }, (_, i) => `n${i}`);
  const items = new Map<string, unknown>();
  ids.forEach((id, i) => items.set(id, field({ shape: "rectangle", title: `Step ${i}`, x: i * 150 })));
  ids.slice(1).forEach((id, i) => items.set(`e${i}`, { itemType: "connector", fields: { fromKey: ids[i], toKey: id } }));
  c.opStore.getItems = () => items as never;
  c.nodes = ids.map((id) => node(id)) as never;
  c.nodeById = new Map(c.nodes.map((n: { id: string }) => [n.id, n])) as never;
  c.selectedNodeIds = ids;
  c.contextMenu = { nodeId: "n7", x: 10, y: 10 };
  await render(c);
  await act(async () => button("To Mermaid")!.click());
  const md = (c.opStore.addItem.mock.calls[0]![1] as { data: { markdown: string } }).data.markdown;
  expect(md.match(/\["Step \d+"\]/g)).toHaveLength(20);
  expect(md.match(/-->/g)).toHaveLength(19);
});
