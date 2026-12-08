import { beforeEach, describe, expect, it, vi } from "vitest";

// Voice M4g (PAR-15341): the session-preparation step that makes the warm host give a chat's session up.
const release = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());
vi.mock("../../adapters/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../adapters/index.js")>()),
  getServerAdapter: (type: string) => (type === "hermes_local" ? { type, releaseWarmSession: release } : { type }),
}));
vi.mock("../../middleware/logger.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../middleware/logger.js")>();
  return { ...original, logger: { ...original.logger, warn } };
});

const { releaseWarmSessionForRun } = await import("./session-preparation.js");
const agent = { id: "agent-1", companyId: "company-1", adapterType: "hermes_local" };
const base = { runId: "run-1", agent, taskKey: "chat-1", warmVoiceTurn: false, sessionReset: false };

describe("releaseWarmSessionForRun (M4g)", () => {
  beforeEach(() => {
    release.mockReset();
    warn.mockReset();
    release.mockResolvedValue({ outcome: "released" });
  });

  it("a typed, cold voice, retry or recovery run releases the chat's session as another run", async () => {
    expect(await releaseWarmSessionForRun(base)).toEqual({ outcome: "released" });
    expect(release).toHaveBeenCalledWith({ companyId: "company-1", agentId: "agent-1", taskKey: "chat-1", reason: "other_run" });
  });

  it("a claimed warm voice turn leaves the session to its adapter; with a session reset it releases", async () => {
    expect(await releaseWarmSessionForRun({ ...base, warmVoiceTurn: true })).toBeNull();
    expect(release).not.toHaveBeenCalled();
    await releaseWarmSessionForRun({ ...base, warmVoiceTurn: true, sessionReset: true });
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ reason: "session_reset" }));
  });

  it("a run without a task, or an adapter without a warm host, releases nothing", async () => {
    expect(await releaseWarmSessionForRun({ ...base, taskKey: null })).toBeNull();
    expect(await releaseWarmSessionForRun({ ...base, agent: { ...agent, adapterType: "claude_local" } })).toBeNull();
    expect(release).not.toHaveBeenCalled();
  });

  it("a release that throws or cannot confirm the exit is logged as unconfirmed and never fails the run", async () => {
    release.mockRejectedValueOnce(new Error("boom"));
    expect(await releaseWarmSessionForRun(base)).toEqual({ outcome: "unconfirmed" });
    release.mockResolvedValueOnce({ outcome: "unconfirmed" });
    expect(await releaseWarmSessionForRun(base)).toEqual({ outcome: "unconfirmed" });
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ runId: "run-1", taskKey: "chat-1" }), "warm session release: process exit not confirmed");
  });
});
