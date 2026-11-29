// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PlanningCanvasAgentGrant } from "@paperclipai/shared";
import { AgentGrantsListView } from "@/components/planning-canvas/panels/sharing/AgentGrantsList";

const grant = (extra: Partial<PlanningCanvasAgentGrant>): PlanningCanvasAgentGrant => ({
  id: "g1", companyId: "c1", boardId: "b1", agentId: "a1", issueId: "i1", grantedByUserId: "me",
  source: "chat", createdAt: "2026-11-29T00:00:00.000Z", revokedAt: null, ...extra,
});

function render(grants: PlanningCanvasAgentGrant[], { owner = true, enabled = true } = {}) {
  return renderToStaticMarkup(
    <AgentGrantsListView grants={grants} enabled={enabled} loaded loading={false} failed={false}
      agentNames={new Map([["a1", "Mira"], ["a2", "Ada"]])} owner={owner} busy={false} onRevoke={() => {}} onAllow={() => {}} />,
  );
}

describe("AgentGrantsList (A3, PAR-15441)", () => {
  it("lists a live grant with Revoke and a revoked one with Allow again for the owner", () => {
    const html = render([grant({ id: "g1" }), grant({ id: "g2", agentId: "a2", revokedAt: "2026-11-29T01:00:00.000Z" })]);
    expect(html).toContain("Revoke access for Mira");
    expect(html).toContain("Allow Ada again");
    expect(html).toContain("access removed");
    expect(html).toContain("via chat");
  });

  it("shows no Allow again to an admin who is not the owner", () => {
    const html = render([grant({ revokedAt: "2026-11-29T01:00:00.000Z" })], { owner: false });
    expect(html).toContain("access removed");
    expect(html).not.toContain("Allow again");
  });

  it("shows no Allow again while agent grants are switched off", () => {
    const html = render([grant({ revokedAt: "2026-11-29T01:00:00.000Z" })], { enabled: false });
    expect(html).toContain("switched off");
    expect(html).not.toContain("Allow again");
  });
});
