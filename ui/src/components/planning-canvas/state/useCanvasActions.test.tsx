// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { planningCanvasFlowDataSchema } from "@paperclipai/shared";
import { useCanvasActions, type CanvasActions } from "./useCanvasActions";

vi.mock("@/api/personalNotes", () => ({ personalNotesApi: {} }));

let root: Root; let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

async function drive(selectedNodeIds: string[] = []) {
  const addItem = vi.fn();
  const setSelectedNodeIds = vi.fn();
  const setTool = vi.fn();
  const setHandoffOpen = vi.fn();
  const ctx = {
    nodes: [], connectors: [], notesSearch: "", personalNotes: [], notesById: new Map(),
    viewport: { x: 0, y: 0, zoom: 1 }, canvasRef: { current: null },
    selectedNodeIds, setSelectedNodeIds, setTool, setHandoffOpen,
    opStore: { addItem }, activeBoard: null,
  };
  let actions: CanvasActions | undefined;
  function Harness() { actions = useCanvasActions(ctx as never); return null; }
  await act(async () => { root.render(<Harness />); });
  return { actions: actions!, addItem, setSelectedNodeIds, setTool, setHandoffOpen };
}

describe("insertEmbedNode (path 11)", () => {
  it("writes one embed node holding plugin, type and assetId only", async () => {
    const { actions, addItem, setSelectedNodeIds, setTool } = await drive();
    act(() => actions.insertEmbedNode("crm", "company", "co1"));
    expect(addItem).toHaveBeenCalledTimes(1);
    const [, item] = addItem.mock.calls[0]!;
    expect(item.kind).toBe("embed");
    expect(item.data).toStrictEqual({ plugin: "crm", type: "company", assetId: "co1", props: {} });
    expect(item.title).toBe("");
    expect(setSelectedNodeIds).toHaveBeenCalledTimes(1);
    expect(setTool).toHaveBeenCalledWith("select");
  });
});

describe("insertTypedNode flow (PAR-20551)", () => {
  it("adds a flow node whose data passes the flow schema", async () => {
    const { actions, addItem } = await drive();
    act(() => actions.insertTypedNode("flow"));
    const [, item] = addItem.mock.calls[0]!;
    expect(item.kind).toBe("flow");
    expect(planningCanvasFlowDataSchema.safeParse(item.data).success).toBe(true);
  });
});

describe("Give to agent opens Hand off (PAR-15443)", () => {
  it("Give to agent selects that node and opens the dialog", async () => {
    const { actions, setSelectedNodeIds, setHandoffOpen } = await drive(["other"]);
    act(() => actions.handleGiveNodeToAgent({ id: "n1", kind: "weblink" } as never));
    expect(setSelectedNodeIds).toHaveBeenCalledWith(["n1"]);
    expect(setHandoffOpen).toHaveBeenCalledWith(true);
  });

  it("Give N to agent opens the dialog and keeps the selection", async () => {
    const { actions, setSelectedNodeIds, setHandoffOpen } = await drive(["n1", "n2"]);
    act(() => actions.handleDelegateMultiSelection());
    expect(setHandoffOpen).toHaveBeenCalledWith(true);
    expect(setSelectedNodeIds).not.toHaveBeenCalled();
  });

  it("Give N to agent with nothing selected does nothing", async () => {
    const { actions, setHandoffOpen } = await drive([]);
    act(() => actions.handleDelegateMultiSelection());
    expect(setHandoffOpen).not.toHaveBeenCalled();
  });
});
