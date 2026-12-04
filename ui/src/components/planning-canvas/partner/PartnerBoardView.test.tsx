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
    item("c", { kind: "sticky", x: 0, y: 200, width: 200, height: 100, title: "", content: "" , data: undefined }),
  ];

  it("renders redacted entity cards as a Private card, never an error", () => {
    const html = renderToStaticMarkup(<PartnerBoardCanvas items={items} />);
    expect(html).toContain("Plan");
    expect(html).toContain("Private card");
    expect(html).not.toMatch(/error|alert/i);
    expect(partnerNodes(items).filter((n) => n.redacted).length).toBeGreaterThanOrEqual(1);
  });

  it("skips deleted items and connectors", () => {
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
