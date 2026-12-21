// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanvasNode } from "@paperclipai/shared";
import { VariantBar } from "@/components/planning-canvas/panels/wireframe/VariantBar";
import { buildVariant, nextVariantLetter, variantGroup } from "@/components/planning-canvas/panels/wireframe/variants";

const engage = vi.hoisted(() => ({ off: false, calls: 0 }));
vi.mock("@/components/planning-canvas/panels/engage/engage-hooks", () => ({ useEngageBoard: () => (engage.calls++, { reactions: [], off: engage.off, ready: true }) }));
vi.mock("@/components/planning-canvas/nodes/PollNode", () => ({ startPollSession: vi.fn(async () => undefined) }));

const n = (id: string, kind: CanvasNode["kind"], x: number, y: number, width: number, height: number, title = ""): CanvasNode =>
  ({ id, kind, x, y, width, height, zIndex: 1, color: "slate", title, content: "" }) as CanvasNode;

const base = () => [
  n("f1", "frame", 0, 0, 360, 720, "Sign in"),
  n("b1", "shape", 40, 80, 280, 48, "Continue"),
  // sits exactly where the first copy would land
  n("blocker", "sticky", 400, 100, 100, 100, "In the way"),
];
const overlap = (a: CanvasNode, b: CanvasNode) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

describe("wireframe variants", () => {
  it("places the copy to the right without overlap and names it Variant B", () => {
    const nodes = base();
    let i = 0;
    const { copies } = buildVariant(nodes[0]!, nodes, 5, (k) => `${k}-${++i}`);
    expect(copies.map((c) => c.kind)).toEqual(["frame", "shape"]);
    expect(copies[0]!.title).toBe("Sign in - Variant B");
    expect(copies[0]!.x).toBeGreaterThan(nodes[0]!.x + nodes[0]!.width);
    for (const c of copies) for (const o of nodes) expect(overlap(c, o), `${c.id} vs ${o.id}`).toBe(false);
    // The part keeps its place inside the copied frame.
    expect(copies[1]!.x - copies[0]!.x).toBe(40);
  });
  it("picks the next letter", () => {
    const nodes = [n("f1", "frame", 0, 0, 100, 100, "A"), n("f2", "frame", 200, 0, 100, 100, "A - Variant B")];
    expect(variantGroup(nodes[0]!, nodes)).toHaveLength(2);
    expect(nextVariantLetter(variantGroup(nodes[1]!, nodes))).toBe("C");
  });
});

describe("VariantBar", () => {
  afterEach(() => { document.body.innerHTML = ""; engage.off = false; });
  function mount(nodes: CanvasNode[], selected: string) {
    const commit = vi.fn();
    const c = {
      nodes, nodeById: new Map(nodes.map((x) => [x.id, x])), selectedNodeIds: [selected], editingNodeId: null, nextZIndex: 9, connectors: [],
      commitCanvasChange: commit, setSelectedNodeIds: vi.fn(), selectedCompanyId: "c1",
      activeBoard: { id: "b1", scope: "company", memberAccess: "edit" }, opStore: { addItem: vi.fn(), flush: vi.fn() },
    } as never;
    const host = document.createElement("div");
    document.body.append(host);
    act(() => createRoot(host).render(<VariantBar c={c} />));
    return { host, commit };
  }
  const label = (host: HTMLElement, text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(text));

  it("makes no engage request when no frame is selected", () => {
    engage.calls = 0;
    const { host } = mount(base(), "b1");
    expect(host.innerHTML).toBe("");
    expect(engage.calls).toBe(0);
  });
  it("Make variant commits the frame and its parts", () => {
    const { host, commit } = mount(base(), "f1");
    act(() => label(host, "Make variant")!.click());
    expect(commit).toHaveBeenCalledTimes(1);
    const next = commit.mock.calls[0]![0] as CanvasNode[];
    expect(next).toHaveLength(5);
    const added = next.slice(3);
    for (const a of added) for (const o of base()) expect(overlap(a, o)).toBe(false);
  });
  it("shows Vote on variants only with two variants and engage on", () => {
    const two = [...base(), n("f2", "frame", 1000, 0, 360, 720, "Sign in - Variant B")];
    expect(label(mount(base(), "f1").host, "Vote on variants")).toBeUndefined();
    document.body.innerHTML = "";
    expect(label(mount(two, "f1").host, "Vote on variants")).toBeDefined();
    document.body.innerHTML = "";
    engage.off = true;
    const { host } = mount(two, "f1");
    expect(label(host, "Make variant")).toBeDefined();
    expect(label(host, "Vote on variants")).toBeUndefined();
  });
});
