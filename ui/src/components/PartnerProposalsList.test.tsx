// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/api-error";
import { PartnerProposalsList } from "./PartnerProposalsList";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ list: vi.fn(), accept: vi.fn(), decline: vi.fn(), canMark: { value: true } }));
vi.mock("@/api/partnerInput", () => ({ partnerInputApi: { listProposals: mocks.list, accept: mocks.accept, decline: mocks.decline } }));
vi.mock("@/hooks/usePartnerMarking", () => ({ usePartnerMarking: () => ({ canMark: mocks.canMark.value, projectShared: true }) }));

const proposal = {
  id: "r1", projectId: "p1", shareId: "s1", partnerCompanyId: "pc", partnerCompanyName: "Acme Partner",
  authorDisplayName: "Pat", title: "Fix [it](https://example.invalid/t \"hidden\")", description: "a <!-- secret --> b",
  priority: "medium", status: "pending", createdAt: new Date().toISOString(), decidedAt: null, acceptedIssueId: null,
};
let root: Root;
let container: HTMLDivElement;

async function mount() {
  mocks.list.mockResolvedValue([proposal]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(<QueryClientProvider client={client}><PartnerProposalsList companyId="c1" projectId="p1" /></QueryClientProvider>);
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
const click = async (text: string) => {
  const el = [...document.body.querySelectorAll("button")].filter((b) => b.textContent === text).at(-1)!;
  await act(async () => { el.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};

beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); vi.clearAllMocks(); mocks.canMark.value = true; });
afterEach(() => { act(() => root.unmount()); container.remove(); });

describe("PartnerProposalsList", () => {
  it("is hidden for a viewer or restricted member and fires no request", async () => {
    mocks.canMark.value = false;
    await mount();
    expect(container.querySelector('[data-testid="partner-proposals"]')).toBeNull();
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("accept dialog shows the raw text in monospace and sends the edits", async () => {
    await mount();
    await click("Accept");
    const raw = document.body.querySelector('[data-testid="partner-proposal-raw"]')!;
    expect(raw.className).toContain("font-mono");
    expect(raw.textContent).toContain("<!-- secret -->");
    expect(raw.textContent).toContain('"hidden"');
    mocks.accept.mockResolvedValue({});
    await click("Accept");
    expect(mocks.accept).toHaveBeenCalledWith("c1", "p1", "r1", expect.objectContaining({ priority: "medium" }));
  });

  it("a 409 shows the notice and changes nothing", async () => {
    await mount();
    await click("Accept");
    mocks.accept.mockRejectedValue(new ApiError("conflict", 409, null));
    await click("Accept");
    expect(document.body.textContent).toContain("This proposal can no longer be accepted");
    expect(document.body.querySelector('[data-testid="partner-proposal-raw"]')).toBeTruthy();
  });

  it("decline calls the decline route", async () => {
    await mount();
    mocks.decline.mockResolvedValue({});
    await click("Decline");
    expect(mocks.decline).toHaveBeenCalledWith("c1", "p1", "r1");
  });
});
