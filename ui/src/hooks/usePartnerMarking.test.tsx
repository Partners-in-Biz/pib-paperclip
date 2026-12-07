// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePartnerMarking } from "./usePartnerMarking";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ getSession: vi.fn(), getAccess: vi.fn(), overview: vi.fn() }));
vi.mock("@/api/auth", () => ({ authApi: { getSession: mocks.getSession } }));
vi.mock("@/api/access", () => ({ accessApi: { getCurrentBoardAccess: mocks.getAccess } }));
vi.mock("@/api/partnerShares", () => ({ partnerSharesApi: { overview: mocks.overview } }));

let result = { canMark: false, projectShared: false };
function Probe({ projectId }: { projectId: string | null }) {
  result = usePartnerMarking("c1", projectId);
  return null;
}

let root: Root;
beforeEach(() => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  Object.values(mocks).forEach((m) => m.mockReset());
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
});

async function run(opts: { role: string; restricted?: boolean; mode?: string; shares?: Array<{ status: string }>; projectId?: string | null }) {
  mocks.getSession.mockResolvedValue({
    user: { id: "u1" },
    memberRestrictions: opts.restricted ? [{ companyId: "c1", restricted: true, mode: opts.mode ?? "enforce" }] : [],
  });
  mocks.getAccess.mockResolvedValue({ memberships: [{ companyId: "c1", status: "active", membershipRole: opts.role }] });
  mocks.overview.mockResolvedValue({ shares: opts.shares ?? [{ status: "active" }], candidates: [], markedShared: { tasks: 0, comments: 0 } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(<QueryClientProvider client={client}><Probe projectId={opts.projectId === undefined ? "p1" : opts.projectId} /></QueryClientProvider>);
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
}

describe("usePartnerMarking", () => {
  it.each(["owner", "admin"])("lets %s mark and sees a pending or active share", async (role) => {
    await run({ role, shares: [{ status: "pending" }] });
    expect(result).toEqual({ canMark: true, projectShared: true });
  });

  it("does not count a revoked share", async () => {
    await run({ role: "owner", shares: [{ status: "revoked" }] });
    expect(result).toEqual({ canMark: true, projectShared: false });
  });

  it("never marks for a viewer", async () => {
    await run({ role: "viewer" });
    expect(result.canMark).toBe(false);
    expect(mocks.overview).not.toHaveBeenCalled();
  });

  it.each(["enforce", "report", "off"])("never marks for a restricted member (%s)", async (mode) => {
    await run({ role: "member", restricted: true, mode });
    expect(result.canMark).toBe(false);
  });

  it("lets a plain member mark but cannot see the share list (the server answers 404)", async () => {
    await run({ role: "member" });
    expect(result).toEqual({ canMark: true, projectShared: false });
    expect(mocks.overview).not.toHaveBeenCalled();
  });

  it("asks for no share list without a project", async () => {
    await run({ role: "owner", projectId: null });
    expect(result.projectShared).toBe(false);
    expect(mocks.overview).not.toHaveBeenCalled();
  });
});
