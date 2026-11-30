import { vi } from "vitest";
import { setVoiceSessionHost, type VoiceSessionHost } from "@paperclipai/hermes-paperclip-adapter/server";

/**
 * A voice session host that only records its stop calls (Voice M4e, PAR-15339). Installed as the
 * server's host, so a route's real `stopVoiceWarm` call reaches it. `failStops` makes every stop throw.
 */
export function installVoiceHostSpy(options: { failStops?: boolean } = {}) {
  const fail = async () => {
    if (options.failStops) throw new Error("voice host stop failed (test)");
    return 1;
  };
  const host = {
    acquire: vi.fn(async () => ({ kind: "cold" as const, reason: "test" })),
    stopWhere: vi.fn(fail),
    stopChat: vi.fn(async () => ({ stopped: 0, confirmed: true })),
    stopStaleConfig: vi.fn(async () => 0),
    stopAll: vi.fn(fail),
    sweep: vi.fn(async () => ({ killed: 0, removed: 0 })),
    size: vi.fn(() => 0),
    close: vi.fn(async () => {}),
  };
  setVoiceSessionHost(host as unknown as VoiceSessionHost);
  return host;
}

export function removeVoiceHostSpy(): void {
  setVoiceSessionHost(null);
}
