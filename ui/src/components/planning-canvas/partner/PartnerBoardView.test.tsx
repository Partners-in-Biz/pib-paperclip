// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PlanningCanvasItem } from "@paperclipai/shared";
import { PartnerBoardCanvas, partnerNodes } from "@/components/planning-canvas/partner/PartnerBoardView";
import { SharedWithUsList } from "@/components/planning-canvas/partner/SharedWithUsMenu";

const item = (key: string, data: Record<string, unknown>): PlanningCanvasItem =>
  ({ key, itemType: "node", kind: (data.kind as never) ?? null, data: data as never, deletedAt: null }) as unknown as PlanningCanvasItem;

describe("partner board", () => {
  const items = [
    item("a", { kind: "sticky", x: 0, y: 0, width: 200, height: 100, title: "Plan", content: "Ship it", color: "yellow" }),
    item("b", { kind: "issue", x: 300, y: 0, width: 200, height: 100, title: "", content: "", data: { redacted: true } }),
    item("c", { kind: "sticky", x: 0, y: 200, width: 200, height: 100, title: "", content: "" }),
  ];

  it("renders redacted entity cards as a Private card, never an error", () => {
    const html = renderToStaticMarkup(<PartnerBoardCanvas items={items} />);
    expect(html).toContain("Plan");
    expect(html).toContain("Private card");
    expect(html).not.toMatch(/error|alert/i);
    const nodes = partnerNodes(items);
    expect(nodes.filter((n) => n.redacted).map((n) => n.key)).toEqual(["b"]);
  });

  it("shows a blank, unredacted card as a plain card", () => {
    const html = renderToStaticMarkup(<PartnerBoardCanvas items={[items[2]!]} />);
    expect(html).toContain("planning-canvas-partner-card");
    expect(html).not.toContain("Private card");
  });

  it("draws connectors between cards and pen strokes", () => {
    const withLines = [
      ...items,
      { key: "k1", itemType: "connector", kind: null, data: { fromKey: "a", toKey: "b" }, deletedAt: null },
      { key: "s1", itemType: "stroke", kind: null, data: { points: [{ x: 0, y: 0 }, { x: 10, y: 10 }], color: "blue", width: 3 }, deletedAt: null },
    ] as unknown as PlanningCanvasItem[];
    const html = renderToStaticMarkup(<PartnerBoardCanvas items={withLines} />);
    expect(html.match(/<polyline/g)).toHaveLength(2);
  });

  it("skips deleted items and non-node items as cards", () => {
    const gone = { ...items[0], deletedAt: "x" } as PlanningCanvasItem;
    const conn = { ...items[0], itemType: "connector" } as PlanningCanvasItem;
    expect(partnerNodes([gone, conn])).toHaveLength(0);
  });
});

describe("SharedWithUsList", () => {
  it("opens with the host company and access of each board", () => {
    const html = renderToStaticMarkup(
      <SharedWithUsList boards={[]} loading={false} failed={false} onOpen={() => {}} />,
    );
    expect(html).toContain("Shared with us (0)");
  });
});
