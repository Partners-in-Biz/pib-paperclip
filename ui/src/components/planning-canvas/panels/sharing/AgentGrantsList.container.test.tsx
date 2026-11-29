// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  agentGrants: vi.fn(),
  revokeAgentGrant: vi.fn(),
  allowAgentGrant: vi.fn(),
}));
vi.mock("@/api/planningCanvases", () => ({ planningCanvasesApi: api }));

import { AgentGrantsList } from "./AgentGrantsList";

const revoked = {
  id: "g1", companyId: "c1", boardId: "b1", agentId: "a1", issueId: "i1", grantedByUserId: "me",
  source: "chat", createdAt: "2026-11-29T00:00:00.000Z", revokedAt: "2026-11-29T01:00:00.000Z",
};

let root: Root; let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  for (const fn of Object.values(api)) fn.mockReset();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

async function mount(owner: boolean, onError = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <AgentGrantsList companyId="c1" boardId="b1" agentNames={new Map([["a1", "Mira"]])} owner={owner} onError={onError} />
      </QueryClientProvider>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
const allowButton = () => container.querySelector('button[aria-label="Allow Mira again"]') as HTMLButtonElement | null;

describe("AgentGrantsList container (A3, PAR-15441)", () => {
  it("Allow again calls the allow route once and reloads the list", async () => {
    api.agentGrants.mockResolvedValueOnce({ enabled: true, grants: [revoked] });
    api.agentGrants.mockResolvedValueOnce({ enabled: true, grants: [{ ...revoked, revokedAt: null }] });
    api.allowAgentGrant.mockResolvedValue({ ...revoked, revokedAt: null });
    await mount(true);
    expect(allowButton()).not.toBeNull();
    await act(async () => { allowButton()!.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(api.allowAgentGrant).toHaveBeenCalledTimes(1);
    expect(api.allowAgentGrant).toHaveBeenCalledWith("c1", "b1", "g1");
    expect(api.agentGrants).toHaveBeenCalledTimes(2);
    expect(container.querySelector('button[aria-label="Revoke access for Mira"]')).not.toBeNull();
  });

  it("a refused Allow again is shown as an error", async () => {
    api.agentGrants.mockResolvedValue({ enabled: true, grants: [revoked] });
    api.allowAgentGrant.mockRejectedValue(new Error("Only the board owner, signed in, can allow an agent again"));
    const onError = vi.fn();
    await mount(true, onError);
    await act(async () => { allowButton()!.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(onError).toHaveBeenCalledWith("Only the board owner, signed in, can allow an agent again");
  });

  it("no Allow again for someone who is not the owner", async () => {
    api.agentGrants.mockResolvedValue({ enabled: true, grants: [revoked] });
    await mount(false);
    expect(container.textContent).toContain("access removed");
    expect(allowButton()).toBeNull();
  });
});
