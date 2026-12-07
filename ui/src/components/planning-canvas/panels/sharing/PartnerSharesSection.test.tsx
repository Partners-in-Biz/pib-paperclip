// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PlanningCanvasPartnerShare } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { PartnerSharesView, partnerShareErrorMessage } from "@/components/planning-canvas/panels/sharing/PartnerSharesSection";

const share = (over: Partial<PlanningCanvasPartnerShare> = {}): PlanningCanvasPartnerShare => ({
  id: "s1", boardId: "b1", partnerCompanyId: "p1", partnerCompanyName: "Acme", access: "comment", status: "active",
  linkActive: true, sharedByUserId: "u1", createdAt: "", ...over,
});

function render(props: Partial<Parameters<typeof PartnerSharesView>[0]> = {}) {
  return renderToStaticMarkup(
    <PartnerSharesView shares={[]} candidates={[]} loaded loading={false} errorMessage={null} busy={false} onShare={() => {}} onRemove={() => {}} {...props} />,
  );
}

describe("PartnerSharesView", () => {
  it("says there are no linked partners when there is nothing to pick", () => {
    const html = render();
    expect(html).toContain("Share directly with a partner org");
    expect(html).toContain("No linked partners yet");
    expect(html).not.toContain("Choose a partner");
  });

  it("offers candidates with View, Comment and Edit", () => {
    const html = render({ candidates: [{ companyId: "p2", name: "Globex" }] });
    expect(html).toContain("Choose a partner");
    expect(html).toContain("Globex");
    for (const label of ["View", "Comment", "Edit"]) expect(html).toContain(`>${label}</option>`);
  });

  it("lists an active share with its access and a Remove action, and hides it from the picker", () => {
    const html = render({ shares: [share()], candidates: [{ companyId: "p1", name: "Acme" }] });
    expect(html).toContain("Acme");
    expect(html).toContain("Comment");
    expect(html).toContain("Remove");
    expect(html).not.toContain("Link inactive");
    expect(html).not.toContain("Choose a partner");
  });

  it("hides a revoked share and offers the partner again", () => {
    const html = render({ shares: [share({ status: "revoked" })], candidates: [{ companyId: "p1", name: "Acme" }] });
    expect(html).not.toContain("Remove");
    expect(html).not.toContain("planning-canvas-partner-share\"");
    expect(html).toContain("Choose a partner");
    expect(html).toContain(">Acme</option>");
  });

  it("keeps the access level visible next to a long name", () => {
    const html = render({ shares: [share({ partnerCompanyName: "Acme ".repeat(20) })] });
    expect(html).toMatch(/<span class="shrink-0[^"]*">· Comment<\/span>/);
  });

  it("marks a share whose link is gone as Link inactive", () => {
    const html = render({ shares: [share({ linkActive: false })] });
    expect(html).toContain("Link inactive");
    expect(html).toContain("planning-canvas-partner-share-inactive");
  });

  it("shows the owner-only error", () => {
    const html = render({ errorMessage: partnerShareErrorMessage(new ApiError("x", 403, { error: "PLANNING_CANVAS_OWNER_ONLY" })) });
    expect(html).toContain("Only the owner can share with partners");
  });
});

describe("partnerShareErrorMessage", () => {
  it("maps 403 and 422", () => {
    expect(partnerShareErrorMessage(new ApiError("x", 403, {}))).toBe("Only the owner can share with partners");
    expect(partnerShareErrorMessage(new ApiError("x", 422, {}))).toBe("No active partner link");
    expect(partnerShareErrorMessage(new Error("boom"))).toBe("boom");
  });
});
