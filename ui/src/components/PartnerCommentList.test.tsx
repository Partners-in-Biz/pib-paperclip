// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PartnerCommentList } from "./PartnerCommentList";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ list: vi.fn(), remove: vi.fn(), getAccess: vi.fn() }));
vi.mock("@/api/partnerInput", () => ({ partnerInputApi: { listComments: mocks.list, removeComment: mocks.remove } }));
vi.mock("@/api/access", () => ({ accessApi: { getCurrentBoardAccess: mocks.getAccess } }));
vi.mock("@/hooks/useMemberRestrictionGate", () => ({ useMemberRestrictionGate: () => ({ closed: false }) }));

const BODY = "Hi ![x](https://example.invalid/p.png) [link](https://example.invalid/a) **bold**";
let root: Root;
let container: HTMLDivElement;

async function mount(role: string) {
  mocks.getAccess.mockResolvedValue({ memberships: [{ companyId: "c1", status: "active", membershipRole: role }] });
  mocks.list.mockResolvedValue([{
    id: "k1", issueId: "i1", body: BODY, createdAt: new Date().toISOString(),
    partnerCompanyId: "p1", partnerCompanyName: "Acme Partner", authorDisplayName: "Pat",
  }]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(<QueryClientProvider client={client}><PartnerCommentList companyId="c1" issueId="i1" /></QueryClientProvider>);
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); vi.clearAllMocks(); });
afterEach(() => { act(() => root.unmount()); container.remove(); });

describe("PartnerCommentList", () => {
  it("shows the partner badge and renders the body as plain text with no link, image or markdown", async () => {
    await mount("member");
    expect(container.textContent).toContain("Acme Partner");
    expect(container.querySelector('[data-testid="partner-comment-body"]')?.textContent).toBe(BODY);
    expect(container.querySelector("a, img, strong")).toBeNull();
  });

  it("offers Remove to an owner or admin only", async () => {
    await mount("member");
    expect(container.textContent).not.toContain("Remove");
    act(() => root.unmount());
    root = createRoot(container);
    await mount("admin");
    const button = [...container.querySelectorAll("button")].find((b) => b.textContent === "Remove");
    expect(button).toBeTruthy();
    mocks.remove.mockResolvedValue({ id: "k1", removed: true });
    await act(async () => { button!.click(); });
    expect(mocks.remove).toHaveBeenCalledWith("i1", "k1");
  });

  it("is a separate list with no quote-reply, mention, copy or agent affordance (N8)", async () => {
    await mount("owner");
    const labels = [...container.querySelectorAll("button")].map((b) => b.textContent);
    expect(labels).toEqual(["Remove"]);
    // No composer, quote, mention, link or copy control: the body is one text node.
    expect(container.querySelector("textarea, input, a, [role='menuitem'], [contenteditable]")).toBeNull();
    expect(container.querySelector('[data-testid="partner-comment-body"]')?.childNodes.length).toBe(1);
  });
});
