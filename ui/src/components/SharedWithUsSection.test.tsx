// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../context/ToastContext";
import { SharedWithUsSection } from "./SharedWithUsSection";

const mockApi = vi.hoisted(() => ({ list: vi.fn(), accept: vi.fn(), decline: vi.fn(), leave: vi.fn() }));
const mockAccess = vi.hoisted(() => ({ role: "admin" as string }));

vi.mock("../api/sharedProjects", () => ({ sharedProjectsApi: mockApi }));
vi.mock("../api/access", () => ({
  accessApi: {
    getCurrentBoardAccess: async () => ({
      source: "session",
      isInstanceAdmin: false,
      memberships: [{ companyId: "company-1", status: "active", membershipRole: mockAccess.role }],
    }),
  },
}));
vi.mock("@/lib/router", () => ({
  Link: ({ children, to }: { children?: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const share = (over: Record<string, unknown>) => ({
  shareId: "s1", status: "pending", partnerRole: "collaborator", projectName: "Roadmap",
  sharedFromCompanyName: "Host Co", invitedAt: "2026-12-01T00:00:00Z", ...over,
});

async function flush() {
  for (let i = 0; i < 4; i++) {
    flushSync(() => {});
    await new Promise((r) => setTimeout(r, 0));
  }
}

describe("SharedWithUsSection", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    mockAccess.role = "admin";
    Object.values(mockApi).forEach((fn) => fn.mockReset());
    mockApi.accept.mockResolvedValue({ shareId: "s1", status: "active" });
    mockApi.leave.mockResolvedValue({ shareId: "s2", status: "revoked" });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => { flushSync(() => root.unmount()); container.remove(); });

  async function mount() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    flushSync(() => root.render(
      <QueryClientProvider client={queryClient}><ToastProvider><SharedWithUsSection companyId="company-1" /></ToastProvider></QueryClientProvider>,
    ));
    await flush();
  }

  it("renders nothing when there are no shares or the list fails", async () => {
    mockApi.list.mockResolvedValue([]);
    await mount();
    expect(container.querySelector("[data-testid=shared-with-us]")).toBeNull();
  });

  it("lists pending and active shares and accepts a pending one", async () => {
    mockApi.list.mockResolvedValue([share({}), share({ shareId: "s2", status: "active", projectName: "Launch" })]);
    await mount();
    expect(container.textContent).toContain("Host Co invited you to Roadmap");
    expect(container.textContent).toContain("Launch");
    flushSync(() => (container.querySelector("[aria-label='Accept Roadmap']") as HTMLButtonElement).click());
    await flush();
    expect(mockApi.accept).toHaveBeenCalledWith("company-1", "s1");
  });

  it("declines and leaves through the matching routes", async () => {
    mockApi.decline.mockResolvedValue({ shareId: "s1", status: "revoked" });
    mockApi.list.mockResolvedValue([share({}), share({ shareId: "s2", status: "active", projectName: "Launch" })]);
    await mount();
    flushSync(() => (container.querySelector("[aria-label='Decline Roadmap']") as HTMLButtonElement).click());
    flushSync(() => (container.querySelector("[aria-label='Leave Launch']") as HTMLButtonElement).click());
    await flush();
    expect(mockApi.decline).toHaveBeenCalledWith("company-1", "s1");
    expect(mockApi.leave).toHaveBeenCalledWith("company-1", "s2");
  });

  it("shows no accept, decline or leave controls to a non-admin member", async () => {
    mockAccess.role = "member";
    mockApi.list.mockResolvedValue([share({}), share({ shareId: "s2", status: "active", projectName: "Launch" })]);
    await mount();
    expect(container.textContent).toContain("Launch");
    expect(container.querySelector("button")).toBeNull();
    expect(mockApi.accept).not.toHaveBeenCalled();
    expect(mockApi.decline).not.toHaveBeenCalled();
    expect(mockApi.leave).not.toHaveBeenCalled();
  });
});
