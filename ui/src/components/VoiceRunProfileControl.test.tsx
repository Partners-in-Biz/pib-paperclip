// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceRunProfileControl } from "./VoiceRunProfileControl";

const mocks = vi.hoisted(() => ({
  getVoiceRunProfile: vi.fn(),
  setVoiceRunProfile: vi.fn(),
  clearVoiceRunProfile: vi.fn(),
  getExperimental: vi.fn(),
  getCurrentBoardAccess: vi.fn(),
}));

vi.mock("@/api/plugins", () => ({
  pluginsApi: {
    getVoiceRunProfile: mocks.getVoiceRunProfile,
    setVoiceRunProfile: mocks.setVoiceRunProfile,
    clearVoiceRunProfile: mocks.clearVoiceRunProfile,
  },
}));
vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: { getExperimental: mocks.getExperimental },
}));
vi.mock("@/api/access", () => ({
  accessApi: { getCurrentBoardAccess: mocks.getCurrentBoardAccess },
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const board = { source: "session", isInstanceAdmin: false, companyIds: ["c1"], memberships: [] };

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((r) => window.setTimeout(r, 0));
    });
  }
}

describe("VoiceRunProfileControl", () => {
  let container: HTMLDivElement;
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    Object.values(mocks).forEach((m) => m.mockReset());
    mocks.getExperimental.mockResolvedValue({ enableVoiceRunProfile: true });
    mocks.getCurrentBoardAccess.mockResolvedValue(board);
    mocks.getVoiceRunProfile.mockResolvedValue({ value: null, effective: "off" });
    mocks.setVoiceRunProfile.mockResolvedValue({ value: "profile" });
    mocks.clearVoiceRunProfile.mockResolvedValue({ value: null });
  });
  afterEach(() => container.remove());

  async function render() {
    const root = createRoot(container);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <VoiceRunProfileControl pluginId="p1" companyId="c1" />
        </QueryClientProvider>,
      );
    });
    await flush();
    return root;
  }
  const button = (label: string) =>
    Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label) as HTMLButtonElement;

  it("shows stored and effective values when flag on and viewer is board", async () => {
    await render();
    expect(container.querySelector('[data-testid="voice-run-profile-stored"]')?.textContent).toBe("Not set");
    expect(container.querySelector('[data-testid="voice-run-profile-effective"]')?.textContent).toBe("Off");
  });

  it("is hidden and fires no profile request when the flag is off", async () => {
    mocks.getExperimental.mockResolvedValue({ enableVoiceRunProfile: false });
    await render();
    expect(container.querySelector('[data-testid="voice-run-profile"]')).toBeNull();
    expect(mocks.getVoiceRunProfile).not.toHaveBeenCalled();
  });

  it("is hidden and fires no profile request for a non-board viewer", async () => {
    mocks.getCurrentBoardAccess.mockRejectedValue(new Error("forbidden"));
    await render();
    expect(container.querySelector('[data-testid="voice-run-profile"]')).toBeNull();
    expect(mocks.getVoiceRunProfile).not.toHaveBeenCalled();
  });

  it("PUTs the chosen value and refetches", async () => {
    await render();
    mocks.getVoiceRunProfile.mockResolvedValue({ value: "profile", effective: "profile" });
    await act(async () => button("Profile").click());
    await flush();
    expect(mocks.setVoiceRunProfile).toHaveBeenCalledWith("p1", "c1", "profile");
    expect(container.querySelector('[data-testid="voice-run-profile-stored"]')?.textContent).toBe("Profile");
  });

  it("DELETEs on Clear", async () => {
    mocks.getVoiceRunProfile.mockResolvedValue({ value: "profile", effective: "profile" });
    await render();
    await act(async () => button("Clear").click());
    await flush();
    expect(mocks.clearVoiceRunProfile).toHaveBeenCalledWith("p1", "c1");
  });

  it("shows API errors", async () => {
    await render();
    mocks.setVoiceRunProfile.mockRejectedValue(new Error("Boom failure"));
    await act(async () => button("Profile and warm").click());
    await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Boom failure");
  });
});
