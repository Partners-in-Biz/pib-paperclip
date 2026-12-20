// @vitest-environment jsdom
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { CanvasNode } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { orderFrames, presentActionForKey, reorderFrames } from "@/components/planning-canvas/present/frame-order";
import { PresentMode } from "@/components/planning-canvas/present/PresentMode";
import { useCanvasKeyboard } from "@/components/planning-canvas/keyboard/useCanvasKeyboard";
import { FrameOrderList } from "@/components/planning-canvas/panels/slides/FrameOrderList";

const frame = (id: string, x: number, y: number, title = id): CanvasNode =>
  ({ id, kind: "frame", x, y, width: 300, height: 200, zIndex: 1, color: "slate", title, content: "" }) as CanvasNode;
const nodes = [frame("c", 0, 400), frame("a", 0, 0), frame("b", 400, 0), { ...frame("n", 0, 0), kind: "sticky" } as CanvasNode];

let root: Root;
let el: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => {
  act(() => root.unmount());
  el.remove();
});

describe("frame order", () => {
  it("lists frames by position when none has slideOrder", () => {
    expect(orderFrames(nodes, new Map()).map((f) => f.id)).toEqual(["a", "b", "c"]);
  });
  it("puts slideOrder first, then the rest by position", () => {
    expect(orderFrames(nodes, new Map([["c", 0], ["b", 1]])).map((f) => f.id)).toEqual(["c", "b", "a"]);
  });
  it("reorders into a full 0-based map", () => {
    const ordered = orderFrames(nodes, new Map());
    expect([...reorderFrames(ordered, "c", 0)]).toEqual([["c", 0], ["a", 1], ["b", 2]]);
  });
  it("maps keys to actions", () => {
    expect(["ArrowRight", "ArrowDown", " ", "PageDown"].map(presentActionForKey)).toEqual(["next", "next", "next", "next"]);
    expect(["ArrowLeft", "ArrowUp", "PageUp"].map(presentActionForKey)).toEqual(["prev", "prev", "prev"]);
    expect(presentActionForKey("Escape")).toBe("exit");
    expect(presentActionForKey("a")).toBeNull();
  });
});

describe("PresentMode", () => {
  const frames = orderFrames(nodes, new Map());
  const mount = (onExit = vi.fn()) => {
    act(() => root.render(<PresentMode frames={frames} onExit={onExit} renderFrame={(f) => <div data-testid="slide">{f.id}</div>} />));
    return onExit;
  };
  const key = (k: string) => act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })));
  const shown = () => el.querySelector('[data-testid="slide"]')?.textContent;

  it("starts on the first frame", () => {
    mount();
    expect(shown()).toBe("a");
    expect(el.querySelector('[data-testid="present-position"]')?.textContent).toBe("1 / 3");
  });
  it.each([["ArrowRight"], [" "], ["PageDown"]])("%j goes next, and stops at the end", (k) => {
    mount();
    key(k);
    expect(shown()).toBe("b");
    key(k);
    key(k);
    expect(shown()).toBe("c");
  });
  it.each([["ArrowLeft"], ["PageUp"]])("%s goes back, and stops at the start", (k) => {
    mount();
    key("ArrowRight");
    key(k);
    expect(shown()).toBe("a");
    key(k);
    expect(shown()).toBe("a");
  });
  it("Esc exits", () => {
    const onExit = mount();
    key("Escape");
    expect(onExit).toHaveBeenCalledTimes(1);
  });
  it("swipes: left goes next, right goes back", () => {
    mount();
    const dialog = el.querySelector('[role="dialog"]')!;
    const touch = (type: string, x: number) =>
      act(() => {
        const ev = new Event(type, { bubbles: true });
        Object.assign(ev, { touches: [{ clientX: x, clientY: 0 }], changedTouches: [{ clientX: x, clientY: 0 }] });
        dialog.dispatchEvent(ev);
      });
    touch("touchstart", 300);
    touch("touchend", 100);
    expect(shown()).toBe("b");
    touch("touchstart", 100);
    touch("touchend", 300);
    expect(shown()).toBe("a");
  });
  it("says so when there are no frames", () => {
    act(() => root.render(<PresentMode frames={[]} onExit={() => {}} renderFrame={() => null} />));
    expect(el.textContent).toContain("no frames");
  });
});

vi.mock("@/components/planning-canvas/nodes/NodeView", async (orig) => ({ ...(await orig<object>()), NodesLayer: () => null }));

describe("PresentMode frame links (PAR-21345)", () => {
  const frames = orderFrames(nodes, new Map());
  const key = (k: string) => act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })));
  // Stand-in for PresentPanel: one link button per target, like the panel draws over a linked node.
  const mountLinks = () =>
    act(() =>
      root.render(
        <PresentMode
          frames={frames}
          onExit={() => {}}
          renderFrame={(f, _box, goToFrame) => (
            <div>
              <span data-testid="slide">{f.id}</span>
              <button type="button" data-testid="to-c" onClick={() => goToFrame("c")} />
              <button type="button" data-testid="to-gone" onClick={() => goToFrame("deleted")} />
            </div>
          )}
        />,
      ),
    );
  const shown = () => el.querySelector('[data-testid="slide"]')?.textContent;
  const click = (id: string) => act(() => (el.querySelector(`[data-testid="${id}"]`) as HTMLElement).click());

  it("clicking a linked node goes to its frame", () => {
    mountLinks();
    click("to-c");
    expect(shown()).toBe("c");
    expect(el.querySelector('[data-testid="present-position"]')?.textContent).toBe("3 / 3");
  });
  it("a deleted target does nothing", () => {
    mountLinks();
    key("ArrowRight");
    click("to-gone");
    expect(shown()).toBe("b");
  });
  it("arrow keys still change slide with a link on screen", () => {
    mountLinks();
    key("ArrowRight");
    key("ArrowRight");
    expect(shown()).toBe("c");
    key("ArrowLeft");
    expect(shown()).toBe("b");
  });
});

describe("PresentPanel frame links (PAR-21345)", () => {
  const linked = (id: string, frameKey: string, x: number, y: number) => ({ ...frame(id, x, y), kind: "shape", width: 50, height: 30 }) as CanvasNode;
  const board = [frame("a", 0, 0), frame("b", 400, 0), linked("ok", "b", 10, 10), linked("gone", "zz", 10, 100)];
  const c = {
    presentOpen: true,
    setPresentOpen: () => {},
    nodes: board,
    notesById: new Map(),
    opStore: {
      slideOrders: new Map(),
      linkMeta: new Map([
        ["ok", { refKind: null, refId: null, links: [], frameKey: "b" }],
        ["gone", { refKind: null, refId: null, links: [], frameKey: "zz" }],
      ]),
      typedMeta: new Map(),
    },
  };
  it("follows a live link and ignores a link to a deleted frame", async () => {
    const { PresentPanel } = await import("@/components/planning-canvas/present/PresentPanel");
    act(() => root.render(<PresentPanel c={c as never} />));
    const btns = () => [...el.querySelectorAll<HTMLElement>('[data-testid="present-frame-link"]')];
    expect(el.querySelector('[data-testid="present-title"]')?.textContent).toBe("a");
    expect(btns().map((b) => b.dataset.missing !== undefined)).toEqual([false, true]);
    expect(btns().every((b) => Number(b.style.zIndex) > 1)).toBe(true); // above the nodes (zIndex 1), so it gets the click
    act(() => btns()[1]!.click());
    expect(el.querySelector('[data-testid="present-title"]')?.textContent).toBe("a");
    act(() => btns()[0]!.click());
    expect(el.querySelector('[data-testid="present-title"]')?.textContent).toBe("b");
  });
});

describe("FrameOrderList", () => {
  const frames = orderFrames(nodes, new Map());
  it("an editor reorders with the buttons", () => {
    const onReorder = vi.fn();
    act(() => root.render(<FrameOrderList frames={frames} canReorder onReorder={onReorder} />));
    act(() => (el.querySelector('[aria-label="Move c up"]') as HTMLElement).click());
    expect([...onReorder.mock.calls[0]![0]]).toEqual([["a", 0], ["c", 1], ["b", 2]]);
  });
  it("an editor reorders by drag and drop", () => {
    const onReorder = vi.fn();
    act(() => root.render(<FrameOrderList frames={frames} canReorder onReorder={onReorder} />));
    const rows = el.querySelectorAll("li");
    act(() => void rows[2]!.dispatchEvent(new Event("dragstart", { bubbles: true })));
    act(() => void rows[0]!.dispatchEvent(new Event("drop", { bubbles: true, cancelable: true })));
    expect([...onReorder.mock.calls[0]![0]]).toEqual([["c", 0], ["a", 1], ["b", 2]]);
  });
  it("view access lists frames but cannot reorder", () => {
    const onReorder = vi.fn();
    act(() => root.render(<FrameOrderList frames={frames} canReorder={false} onReorder={onReorder} />));
    expect(el.querySelectorAll("li")).toHaveLength(3);
    expect(el.querySelector("button")).toBeNull();
    expect(el.querySelector("li")!.getAttribute("draggable")).toBe("false");
    const rows = el.querySelectorAll("li");
    act(() => void rows[2]!.dispatchEvent(new Event("dragstart", { bubbles: true })));
    act(() => void rows[0]!.dispatchEvent(new Event("drop", { bubbles: true, cancelable: true })));
    expect(onReorder).not.toHaveBeenCalled();
  });
});

describe("PresentMode with a selected node", () => {
  it("every arrow key changes slide and none nudge the board behind it", () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const commit = vi.fn();
    const ctx = { nodes, connectors: [], selectedNodeIds: ["n"], commitCanvasChange: commit } as never;
    // Like the app: the board's key listener is attached first, the overlay opens (and listens) later.
    function Host() {
      useCanvasKeyboard(ctx);
      const [open, setOpen] = useState(false);
      useEffect(() => setOpen(true), []);
      return open ? <PresentMode frames={orderFrames(nodes, new Map())} onExit={vi.fn()} renderFrame={(f) => <div data-testid="slide">{f.id}</div>} /> : null;
    }
    const host = document.createElement("div");
    document.body.appendChild(host);
    const r = createRoot(host);
    act(() => r.render(<Host />));
    const press = (k: string) => act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })));
    const shown = () => host.querySelector('[data-testid="slide"]')?.textContent;
    press("ArrowRight");
    expect(shown()).toBe("b");
    press("ArrowLeft");
    expect(shown()).toBe("a");
    press("ArrowDown");
    expect(shown()).toBe("b");
    press("ArrowUp");
    expect(shown()).toBe("a");
    expect(commit).not.toHaveBeenCalled();
    act(() => r.unmount());
    host.remove();
  });
});
