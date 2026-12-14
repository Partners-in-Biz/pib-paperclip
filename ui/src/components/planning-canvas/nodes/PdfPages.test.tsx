// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasRefContext } from "./canvas-context";
import { FileNode } from "./FileNode";

const state = vi.hoisted(() => ({ fail: false, rendered: [] as number[], opts: null as unknown }));
vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/worker.js" }));
vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: {},
  getDocument: (opts: unknown) => {
    state.opts = opts;
    return {
      promise: state.fail
        ? Promise.reject(new Error("bad pdf"))
        : Promise.resolve({
            numPages: 3,
            destroy: () => {},
            getPage: async (n: number) => ({
              getViewport: () => ({ width: 100, height: 140 }),
              render: () => {
                state.rendered.push(n);
                return { promise: Promise.resolve(), cancel: () => {} };
              },
            }),
          }),
    };
  },
}));

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const data = { assetId: "a", name: "plan.pdf", mime: "application/pdf", size: 10 };

function render(access: "edit" | "view", setNodeData = vi.fn()) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const ctx = { current: { activeBoard: { scope: "company", memberAccess: access }, opStore: { setNodeData } } } as never;
  act(() => root.render(<CanvasRefContext.Provider value={ctx}><FileNode nodeKey="n" data={data} /></CanvasRefContext.Provider>));
  return { host, setNodeData, done: () => act(() => root.unmount()) };
}
const click = (host: HTMLElement, label: string) => act(() => (host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement).click());

beforeEach(() => {
  state.fail = false;
  state.rendered = [];
  vi.stubGlobal("fetch", vi.fn(async () => ({ status: 200 })));
  HTMLCanvasElement.prototype.getContext = (() => ({})) as never;
});
afterEach(() => vi.unstubAllGlobals());

describe("PDF pages (wave 2 / 13b)", () => {
  it("turns pages and saves the page for an editor; eval is off", async () => {
    const { host, setNodeData, done } = render("edit");
    await flush();
    expect(host.querySelector("[data-testid=planning-canvas-pdf-page]")!.textContent).toBe("1 / 3");
    expect((state.opts as { isEvalSupported: boolean }).isEvalSupported).toBe(false);
    click(host, "Next page");
    await flush();
    expect(host.querySelector("[data-testid=planning-canvas-pdf-page]")!.textContent).toBe("2 / 3");
    expect(setNodeData).toHaveBeenCalledWith("n", { ...data, page: 2 });
    expect(state.rendered).toContain(2);
    click(host, "Next page");
    expect((host.querySelector('button[aria-label="Next page"]') as HTMLButtonElement).disabled).toBe(true);
    click(host, "Previous page");
    expect(setNodeData).toHaveBeenLastCalledWith("n", { ...data, page: 2 });
    done();
  });

  it("lets a viewer browse without saving", async () => {
    const { host, setNodeData, done } = render("view");
    await flush();
    click(host, "Next page");
    expect(host.querySelector("[data-testid=planning-canvas-pdf-page]")!.textContent).toBe("2 / 3");
    expect(setNodeData).not.toHaveBeenCalled();
    done();
  });

  it("falls back to the file card for a malformed or encrypted file", async () => {
    state.fail = true;
    const { host, done } = render("edit");
    await flush();
    expect(host.querySelector("[data-testid=planning-canvas-pdf]")).toBeNull();
    expect(host.textContent).toContain("plan.pdf");
    expect(host.querySelector("a[download]")).not.toBeNull();
    done();
  });
});
