// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { CanvasRefContext } from "@/components/planning-canvas/nodes/canvas-context";
import { useNodeMenu } from "@/components/planning-canvas/nodes/NodeView";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";

function Probe({ id }: { id: string }) {
  const h = useNodeMenu({ id } as never);
  return <div data-testid="n" onContextMenu={h.onContextMenu} />;
}

async function rightClick(selected: string[], id: string) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const c = { selectedNodeIds: selected, setSelectedNodeIds: vi.fn(), setContextMenu: vi.fn() };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<CanvasRefContext.Provider value={{ current: c as unknown as CanvasController }}><Probe id={id} /></CanvasRefContext.Provider>));
  await act(async () => host.firstElementChild!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
  act(() => root.unmount());
  host.remove();
  return c;
}

it("right-click on a selected node keeps the whole selection", async () => {
  const c = await rightClick(["a", "b", "c"], "b");
  expect(c.setSelectedNodeIds).not.toHaveBeenCalled();
  expect(c.setContextMenu).toHaveBeenCalledWith(expect.objectContaining({ nodeId: "b" }));
});

it("right-click on an unselected node selects only it", async () => {
  const c = await rightClick(["a", "b"], "z");
  expect(c.setSelectedNodeIds).toHaveBeenCalledWith(["z"]);
});
