// @vitest-environment node
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ProjectPartnerSharesOverview } from "@paperclipai/shared";
import { Dialog } from "@/components/ui/dialog";
import { PartnerShareBody, canShowPartnerShare, markedSharedLine } from "@/components/PartnerShareDialog";
import { queryKeys } from "@/lib/queryKeys";

const share = (n: number, over: Record<string, unknown> = {}) => ({
  id: `s${n}`, projectId: "p1", partnerCompanyId: `c${n}`, partnerCompanyName: `Partner ${n}`, role: "viewer",
  status: "active", linkActive: true, invitedAt: "", acceptedAt: null, revokedAt: null, ...over,
});

function render(overview: ProjectPartnerSharesOverview) {
  const client = new QueryClient();
  client.setQueryData(queryKeys.projects.partnerShares("c1", "p1"), overview);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <Dialog open><PartnerShareBody open onOpenChange={() => {}} companyId="c1" projectId="p1" projectName="Roadmap" onToast={vi.fn()} /></Dialog>
    </QueryClientProvider>,
  );
}

describe("PartnerShareDialog", () => {
  it("states what is already marked shared", () => {
    expect(markedSharedLine({ tasks: 3, comments: 1 })).toBe("3 tasks and 1 comment are already marked shared and will become visible.");
    expect(markedSharedLine({ tasks: 0, comments: 0 })).toContain("0 tasks and 0 comments are already");
  });

  it("offers a partner and role and the marked-shared line", () => {
    const html = render({ shares: [], candidates: [{ companyId: "c9", name: "Acme Partner" }], markedShared: { tasks: 2, comments: 5 } });
    expect(html).toContain("Choose a partner…");
    expect(html).toContain("Viewer");
    expect(html).toContain("2 tasks and 5 comments are already marked shared");
  });

  it("shows the empty state and disables picking with no candidates", () => {
    const html = render({ shares: [], candidates: [], markedShared: { tasks: 0, comments: 0 } });
    expect(html).toContain("not shared with any partner yet");
    expect(html).toContain("No linked partner available");
  });

  it("lists shares with role change and revoke, skipping revoked ones", () => {
    const long = "A very long partner company name ".repeat(5).trim();
    const html = render({
      shares: [share(1, { partnerCompanyName: long }), share(2, { status: "pending" }), share(3, { status: "revoked" })] as never,
      candidates: [], markedShared: { tasks: 0, comments: 0 },
    });
    expect(html).toContain(long);
    expect(html).toContain("Invited");
    expect(html).toContain("Revoke Partner 2");
    expect(html).not.toContain("Partner 3");
  });

  it("offers the header button only once the overview loaded", () => {
    expect(canShowPartnerShare(undefined)).toBe(false);
    expect(canShowPartnerShare({ shares: [], candidates: [], markedShared: { tasks: 0, comments: 0 } })).toBe(true);
  });
});
