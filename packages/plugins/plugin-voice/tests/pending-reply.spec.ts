// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from "vitest";
import { clearPending, findLateReply, loadPending, playLateReply, savePending } from "../src/ui/pending-reply.js";

const item = { issueId: "i1", ref: "PAR-1558", agentId: "a1", agentName: "PiB", since: "2026-12-07T04:43:00.000Z" };

describe("late reply offered as audio (PAR-16826)", () => {
  beforeEach(() => localStorage.clear());

  it("keeps the pending reply per person and clears it", () => {
    savePending("c1", "u1", [item]);
    expect(loadPending("c1", "u1")).toEqual([item]);
    expect(loadPending("c1", "u2")).toEqual([]);
    clearPending("c1", "u1");
    expect(loadPending("c1", "u1")).toEqual([]);
  });

  it("a reply after hang-up is found on the next open, as plain speech", async () => {
    const api = { get: vi.fn(async () => [
      { id: "c2", body: "## Done\n- **Login** fixed\n- Billing blocked", authorAgentId: "a1", createdAt: "2026-12-07T04:44:30.000Z" },
      { id: "c1", body: "my question", authorAgentId: null, createdAt: "2026-12-07T04:42:53.000Z" },
    ]) };
    const found = await findLateReply(api as never, [item]);
    expect(found?.reply).toEqual({ text: "Done. Login fixed. Billing blocked.", from: "PiB", commentId: "c2" });
    expect(await findLateReply({ get: async () => [] } as never, [item])).toBeNull();
  });

  it("Play reply speaks it by text-to-speech", async () => {
    const speak = vi.fn(async () => ({ audio: btoa("abcd"), sampleRate: 24000 }));
    const player = { enqueue: vi.fn(), idle: vi.fn(async () => undefined) };
    await playLateReply({ speak, agentId: "a1", text: "Done. Login fixed.", provider: "grok", audioContext: {} as never, player });
    expect(speak).toHaveBeenCalledWith({ agentId: "a1", text: "Done. Login fixed.", provider: "grok" });
    expect(player.enqueue).toHaveBeenCalledTimes(1);
  });

  it("says so when no audio comes back", async () => {
    const player = { enqueue: vi.fn(), idle: vi.fn(async () => undefined) };
    await expect(playLateReply({ speak: async () => ({ error: "x" }), agentId: "a1", text: "Hi.", provider: "grok", audioContext: {} as never, player })).rejects.toThrow(/could not be voiced/);
  });
});
