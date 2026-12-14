// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CanvasRefContext } from "./canvas-context";
import { FileNode } from "./FileNode";

function render(el: React.ReactElement, access: "edit" | "view" | null = null, setChatAsk = vi.fn(), setSelectedNodeIds = vi.fn()) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const ctx = { current: { activeBoard: { scope: "company", memberAccess: access ?? "view" }, setChatAsk, setSelectedNodeIds } } as never;
  act(() => root.render(access ? <CanvasRefContext.Provider value={ctx}>{el}</CanvasRefContext.Provider> : el));
  return { host, setChatAsk, setSelectedNodeIds, done: () => act(() => root.unmount()) };
}
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
afterEach(() => vi.unstubAllGlobals());

describe("FileNode (wave 2 / 13a)", () => {
  it("draws a GIF as an image from the asset content route", () => {
    const { host, done } = render(<FileNode nodeKey="f" data={{ assetId: "a1", name: "x.gif", mime: "image/gif", size: 10 }} />);
    const img = host.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("/api/assets/a1/content");
    expect(img.getAttribute("alt")).toBe("x.gif");
    done();
  });

  it("draws a name with markup as text on a card", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 200 })));
    const name = "<script>alert(1)</script><img src=x onerror=alert(1)>.pdf";
    const { host, done } = render(<FileNode nodeKey="f" data={{ assetId: "a", name, mime: "application/pdf", size: 2048 }} />);
    await flush();
    expect(host.textContent).toContain(name);
    expect(host.textContent).toContain("2.0 KB");
    expect(host.querySelector("script,img")).toBeNull();
    expect(host.querySelector("a[download]")).not.toBeNull();
    done();
  });

  it("shows the ask button for edit access only, and opens chat on the node", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 200 })));
    const data = { assetId: "a", name: "t.csv", mime: "text/csv", size: 5 };
    const edit = render(<FileNode nodeKey="n1" data={data} />, "edit");
    await flush();
    const btn = [...edit.host.querySelectorAll("button")].find((b) => b.textContent?.includes("Turn into a table or doc"))!;
    act(() => btn.click());
    expect(edit.setSelectedNodeIds).toHaveBeenCalledWith(["n1"]);
    const updater = edit.setChatAsk.mock.calls[0]![0] as (p: null) => { itemKeys: string[]; seq: number };
    expect(updater(null)).toEqual({ itemKeys: ["n1"], seq: 1 });
    edit.done();
    const view = render(<FileNode nodeKey="n1" data={data} />, "view");
    await flush();
    expect(view.host.querySelector("button")).toBeNull();
    view.done();
  });

  it("shows a placeholder, not an error, for an asset it cannot read", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 403 })));
    const card = render(<FileNode nodeKey="f" data={{ assetId: "a", name: "secret.pdf", mime: "application/pdf", size: 1 }} />);
    await flush();
    expect(card.host.textContent).toContain("File not available");
    expect(card.host.textContent).not.toContain("secret.pdf");
    card.done();
    const pic = render(<FileNode nodeKey="f" data={{ assetId: "a", name: "secret.png", mime: "image/png", size: 1 }} />);
    act(() => pic.host.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(pic.host.textContent).toContain("File not available");
    pic.done();
  });
});
