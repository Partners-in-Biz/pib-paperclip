// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { typedMetaOf } from "@/components/planning-canvas/nodes/typed-meta";
import { ChartNode } from "./ChartNode";
import { FileNode } from "./FileNode";

function render(el: React.ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(el));
  return { host, done: () => act(() => root.unmount()) };
}

describe("file and chart stubs (wave 2 / 0)", () => {
  it("draws a hostile file name as text, not markup", () => {
    const name = "<script>alert(1)</script><img src=x onerror=alert(1)>";
    const { host, done } = render(<FileNode nodeKey="f" data={{ assetId: "a", name, mime: "x/y", size: 1 }} />);
    expect(host.textContent).toContain(name);
    expect(host.querySelector("script,img")).toBeNull();
    done();
  });

  it("draws the chart title as text, else its type", () => {
    const base = { type: "line" as const, tableKey: "t", labelColumnId: "c", valueColumnIds: ["v"] };
    const a = render(<ChartNode nodeKey="c" data={{ ...base, title: "<b>x</b>" }} />);
    expect(a.host.textContent).toContain("<b>x</b>");
    expect(a.host.querySelector("b")).toBeNull();
    a.done();
    const b = render(<ChartNode nodeKey="c" data={base} />);
    expect(b.host.textContent).toContain("line chart");
    b.done();
  });

  it("typedMetaOf reads both kinds", () => {
    const item = (kind: string, data: unknown) => ({ itemType: "node", fields: { kind, data } }) as never;
    expect(typedMetaOf(item("file", { name: "a" }))?.kind).toBe("file");
    expect(typedMetaOf(item("chart", { type: "bar", valueColumnIds: ["c"] }))?.kind).toBe("chart");
    expect(typedMetaOf(item("file", {}))).toBeNull();
  });
});
