// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/api-error";
import { IssuePartnerSharing } from "./IssuePartnerSharing";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getAccess: vi.fn(),
  overview: vi.fn(),
  setExternalVisibility: vi.fn(),
}));
vi.mock("@/api/auth", () => ({ authApi: { getSession: mocks.getSession } }));
vi.mock("@/api/access", () => ({ accessApi: { getCurrentBoardAccess: mocks.getAccess } }));
vi.mock("@/api/partnerShares", () => ({ partnerSharesApi: { overview: mocks.overview } }));
vi.mock("@/api/issues", () => ({ issuesApi: { setExternalVisibility: mocks.setExternalVisibility } }));

const COMPANY = "c1";
const baseIssue = {
  id: "i1",
  identifier: "PAR-1",
  companyId: COMPANY,
  projectId: "p1",
  title: "# Not a heading",
  description: "**raw** _text_",
  externalVisibility: "internal" as const,
  sharedCopy: null,
};
type Props = Parameters<typeof IssuePartnerSharing>[0]["issue"];

let root: Root;
let container: HTMLDivElement;

async function mount(issue: Partial<Props>, opts: { role: string; restricted?: boolean; shares?: Array<{ status: string }> }) {
  mocks.getSession.mockResolvedValue({
    session: { userId: "u1" },
    user: { id: "u1" },
    memberRestrictions: opts.restricted ? [{ companyId: COMPANY, restricted: true, mode: "enforce" }] : [],
  });
  mocks.getAccess.mockResolvedValue({ memberships: [{ companyId: COMPANY, status: "active", membershipRole: opts.role }] });
  mocks.overview.mockResolvedValue({ shares: opts.shares ?? [{ status: "active" }], candidates: [], markedShared: { tasks: 0, comments: 0 } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <IssuePartnerSharing issue={{ ...baseIssue, ...issue }} />
      </QueryClientProvider>,
    );
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
}

const sw = () => container.querySelector('[role="switch"]');
const button = (label: string) => Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === label);

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  Object.values(mocks).forEach((m) => m.mockReset());
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
});

describe("IssuePartnerSharing", () => {
  it("shows nothing when the project has no pending or active share and the task is internal", async () => {
    await mount({}, { role: "owner", shares: [{ status: "revoked" }] });
    expect(container.querySelector('[data-testid="issue-partner-sharing"]')).toBeNull();
  });

  it("shows the Internal only pill and a switch for an owner when the project has a pending share", async () => {
    await mount({}, { role: "owner", shares: [{ status: "pending" }] });
    expect(container.querySelector('[data-testid="issue-partner-pill"]')?.textContent).toBe("Internal only");
    expect(sw()).not.toBeNull();
  });

  it("asks once, with the raw text, before sharing; confirm sends the PUT", async () => {
    mocks.setExternalVisibility.mockResolvedValue({});
    await mount({}, { role: "owner" });
    await act(async () => { (sw() as HTMLButtonElement).click(); });
    const raw = Array.from(document.querySelectorAll('[data-testid="shared-copy-raw"]'));
    expect(raw.map((node) => node.textContent)).toEqual(["# Not a heading", "**raw** _text_"]);
    expect(raw[0]?.className).toContain("font-mono");
    expect(mocks.setExternalVisibility).not.toHaveBeenCalled();
    await act(async () => { button("Share with partners")!.click(); });
    expect(mocks.setExternalVisibility).toHaveBeenCalledWith("i1", "shared");
  });

  it("shows a 422 as a plain message and keeps the dialog without changing state", async () => {
    mocks.setExternalVisibility.mockRejectedValue(new ApiError("Private tasks cannot be shared", 422, { error: "Private tasks cannot be shared" }));
    await mount({}, { role: "owner" });
    await act(async () => { (sw() as HTMLButtonElement).click(); });
    await act(async () => { button("Share with partners")!.click(); });
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Private tasks cannot be shared");
    expect(container.querySelector('[data-testid="issue-partner-pill"]')?.textContent).toBe("Internal only");
  });

  it("shows a 403 as a plain message", async () => {
    mocks.setExternalVisibility.mockRejectedValue(new ApiError("Only a signed-in member who is not a viewer may share tasks and comments with partners", 403, {}));
    await mount({ externalVisibility: "shared", sharedCopy: { title: "old", description: null, sharedAt: "", differsFromTask: true } }, { role: "member" });
    await act(async () => { button("Update shared copy")!.click(); });
    await act(async () => { document.querySelectorAll("button").forEach((x) => { if (x.textContent === "Update shared copy" && x.closest('[role="dialog"]')) x.click(); }); });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("may share tasks and comments");
  });

  it("making a shared task internal sends the PUT without a confirmation", async () => {
    mocks.setExternalVisibility.mockResolvedValue({});
    await mount({ externalVisibility: "shared", sharedCopy: { title: "t", description: null, sharedAt: "", differsFromTask: false } }, { role: "owner" });
    expect(container.querySelector('[data-testid="issue-partner-pill"]')?.textContent).toBe("Shared with partners");
    await act(async () => { (sw() as HTMLButtonElement).click(); });
    expect(mocks.setExternalVisibility).toHaveBeenCalledWith("i1", "internal");
    expect(document.querySelector('[data-testid="shared-copy-confirm"]')).toBeNull();
  });

  const outOfDate = { externalVisibility: "shared" as const, sharedCopy: { title: "old", description: null, sharedAt: "", differsFromTask: true } };

  it("says the shared copy is out of date and asks again with the new raw text", async () => {
    mocks.setExternalVisibility.mockResolvedValue({});
    await mount(outOfDate, { role: "admin" });
    expect(container.textContent).toContain("Shared copy is out of date");
    await act(async () => { button("Update shared copy")!.click(); });
    expect(Array.from(document.querySelectorAll('[data-testid="shared-copy-raw"]')).map((n) => n.textContent)).toEqual(["# Not a heading", "**raw** _text_"]);
    await act(async () => { document.querySelectorAll("button").forEach((b) => { if (b.textContent === "Update shared copy" && b.closest('[role="dialog"]')) b.click(); }); });
    expect(mocks.setExternalVisibility).toHaveBeenCalledWith("i1", "shared");
  });

  it.each([
    ["a viewer", { role: "viewer" }],
    ["a restricted member", { role: "member", restricted: true }],
  ])("hides the switch and Update shared copy for %s, but still shows the state", async (_name, opts) => {
    await mount(outOfDate, opts);
    expect(container.querySelector('[data-testid="issue-partner-pill"]')?.textContent).toBe("Shared with partners");
    expect(container.textContent).toContain("Shared copy is out of date");
    expect(sw()).toBeNull();
    expect(button("Update shared copy")).toBeUndefined();
  });

  it("shows nothing to a viewer on an internal task", async () => {
    await mount({}, { role: "viewer" });
    expect(container.querySelector('[data-testid="issue-partner-sharing"]')).toBeNull();
  });
});
