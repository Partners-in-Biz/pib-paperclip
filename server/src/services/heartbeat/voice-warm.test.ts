import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { voiceSessionHost, type VoiceSessionHost } from "@paperclipai/hermes-paperclip-adapter/server";

const mockCreateHost = vi.hoisted(() => vi.fn());
vi.mock("@paperclipai/hermes-paperclip-adapter/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@paperclipai/hermes-paperclip-adapter/server")>()),
  createVoiceSessionHost: mockCreateHost,
}));

const { closeVoiceSessionHost, plainEnvValues, startVoiceSessionHost, voicePrewarmConfig } = await import("./voice-warm.js");

// Voice M4e (PAR-15339): the server's start and stop of the warm voice host.
function fakeHost(overrides: Partial<Record<"sweep" | "close", () => Promise<unknown>>> = {}) {
  return {
    acquire: vi.fn(),
    stopWhere: vi.fn(async () => 0),
    stopChat: vi.fn(async () => ({ stopped: 0, confirmed: true })),
    stopStaleConfig: vi.fn(async () => 0),
    stopAll: vi.fn(async () => 0),
    sweep: vi.fn(overrides.sweep ?? (async () => ({ killed: 0, removed: 0 }))),
    size: vi.fn(() => 0),
    close: vi.fn(overrides.close ?? (async () => {})),
  };
}

const INSTANCE_ROOT = path.join("/srv", "paperclip", "instances", "default");

describe("voice host start and stop (M4e)", () => {
  afterEach(async () => {
    await closeVoiceSessionHost();
    mockCreateHost.mockReset();
  });

  it("start: one host with a state dir of this instance, set as the server's host, swept once", async () => {
    const host = fakeHost();
    mockCreateHost.mockReturnValue(host);
    await startVoiceSessionHost({ instanceRoot: INSTANCE_ROOT, upstreamUrl: "http://127.0.0.1:3100" });
    expect(mockCreateHost).toHaveBeenCalledTimes(1);
    expect(mockCreateHost.mock.calls[0]![0]).toMatchObject({
      stateDir: path.join(INSTANCE_ROOT, "voice-host"),
      upstreamUrl: "http://127.0.0.1:3100",
    });
    expect(voiceSessionHost()).toBe(host as unknown as VoiceSessionHost);
    expect(host.sweep).toHaveBeenCalledTimes(1);
  });

  it("a failed sweep does not throw out of startup, and the host stays set", async () => {
    const host = fakeHost({ sweep: async () => { throw new Error("sweep failed (test)"); } });
    mockCreateHost.mockReturnValue(host);
    await expect(startVoiceSessionHost({ instanceRoot: INSTANCE_ROOT, upstreamUrl: "http://127.0.0.1:3100" })).resolves.toBeUndefined();
    expect(host.sweep).toHaveBeenCalledTimes(1);
    expect(voiceSessionHost()).toBe(host as unknown as VoiceSessionHost);
  });

  it("a host that cannot be made does not throw out of startup, and leaves no host", async () => {
    mockCreateHost.mockImplementation(() => { throw new Error("bad state dir (test)"); });
    await expect(startVoiceSessionHost({ instanceRoot: INSTANCE_ROOT, upstreamUrl: "http://127.0.0.1:3100" })).resolves.toBeUndefined();
    expect(voiceSessionHost()).toBeNull();
  });

  it("server stop closes the host and clears it; a failing close does not throw", async () => {
    const host = fakeHost({ close: async () => { throw new Error("close failed (test)"); } });
    mockCreateHost.mockReturnValue(host);
    await startVoiceSessionHost({ instanceRoot: INSTANCE_ROOT, upstreamUrl: "http://127.0.0.1:3100" });
    await expect(closeVoiceSessionHost()).resolves.toBeUndefined();
    expect(host.close).toHaveBeenCalledTimes(1);
    expect(voiceSessionHost()).toBeNull();
  });
});

// PAR-15552: the call start opens the warm session with the config the voice turn runs with.
describe("call-start config (PAR-15552)", () => {
  it("keeps plain env values and plain bindings, never a secret reference", () => {
    expect(plainEnvValues({
      A: "1",
      HERMES_HOME: { type: "plain", value: "/srv/hermes/leo" },
      TOKEN: { type: "secret_ref", secretId: "s1" },
      MINE: { type: "user_secret_ref", secretId: "s2" },
      BAD: { type: "plain", value: 3 },
      N: 3,
    })).toEqual({ A: "1", HERMES_HOME: "/srv/hermes/leo" });
    expect(plainEnvValues(undefined)).toEqual({});
  });

  it("applies the voice run profile as the heartbeat applies it to the turn", () => {
    const config = {
      model: "claude-opus-5-5",
      maxTurnsPerRun: 40,
      extraArgs: ["--provider", "claude-subscription", "--reasoning", "high"],
      env: { HERMES_HOME: { type: "plain", value: "/srv/hermes/leo" }, KEY: { type: "secret_ref", secretId: "s1" } },
    };
    expect(voicePrewarmConfig("hermes_local", config)).toEqual({
      model: "claude-sonnet-5-5",
      maxTurnsPerRun: 6,
      extraArgs: ["--provider", "claude-subscription", "--reasoning", "none"],
      env: { HERMES_HOME: "/srv/hermes/leo" },
    });
  });
});
