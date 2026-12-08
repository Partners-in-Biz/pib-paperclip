// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/ui/audio.js", () => ({
  LIVE_SAMPLE_RATE: 24000,
  base64ToArrayBuffer: () => new ArrayBuffer(0),
  MicCapture: class {
    muted = false;
    start = vi.fn(async () => undefined);
    stop = vi.fn();
  },
  Player: class {
    onLevel: ((l: number) => void) | null = null;
    playing = false;
    flush = vi.fn();
    enqueue = vi.fn();
    idle = vi.fn(async () => undefined);
  },
}));

import { LiveSession } from "../src/ui/live-session.js";
import { plainChatContext } from "../src/ui/call-context.js";
import { buildTranscriptDocument, type CallRecord } from "../src/ui/transcript-report.js";
import type { LiveTransport, LiveTransportEvents, LiveTransportState } from "../src/ui/live-transport.js";

class FakeTransport implements LiveTransport {
  state: LiveTransportState = "connecting";
  events!: LiveTransportEvents;
  open = vi.fn((_info: unknown, events: LiveTransportEvents) => {
    this.events = events;
  });
  configure = vi.fn();
  respond = vi.fn();
  sendAudio = vi.fn();
  sendUpdate = vi.fn();
  close = vi.fn();
}

describe("per-turn time to first audio", () => {
  let transport: FakeTransport;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    localStorage.clear();
    transport = new FakeTransport();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function call(): Promise<CallRecord> {
    const api = {
      get: vi.fn(async () => []),
      post: vi.fn(async (path: string) => {
        if (path === "/companies/c1/chats/a-ceo") return { id: "chat-1", identifier: "PAR-1", assigneeAgentId: "a-ceo" };
        return {};
      }),
    };
    const onEnd = vi.fn();
    const session = new LiveSession({
      info: { token: "t", url: "wss://example.test/v1", voice: "eve", language: "en", keyterms: [] },
      instructions: "",
      api: api as never,
      companyId: "c1",
      userId: "u1",
      context: plainChatContext(),
      audioContext: { close: vi.fn(async () => undefined), resume: vi.fn(async () => undefined) } as never,
      onState: vi.fn(),
      onTranscript: vi.fn(),
      onLevel: vi.fn(),
      onError: vi.fn(),
      onEnd,
      createTransport: () => transport,
    });
    await session.start();
    transport.state = "open";
    transport.events.open();
    const e = transport.events;
    // Greeting audio has no open turn and is not counted.
    e.audio(new ArrayBuffer(4));
    // Turn 1: speech ends, first audio 750 ms later; later chunks do not change it.
    e.speechStarted();
    e.speechStopped();
    await vi.advanceTimersByTimeAsync(750);
    e.audio(new ArrayBuffer(4));
    await vi.advanceTimersByTimeAsync(300);
    e.audio(new ArrayBuffer(4));
    // Turn 2: talked over before any audio, then ended again: one row, measured from the last end.
    e.speechStarted();
    e.speechStopped();
    await vi.advanceTimersByTimeAsync(500);
    e.speechStarted();
    e.speechStopped();
    await vi.advanceTimersByTimeAsync(1200);
    e.audio(new ArrayBuffer(4));
    // Turn 3: no audio at all.
    e.speechStarted();
    e.speechStopped();
    session.stop();
    return onEnd.mock.calls[0]![0] as CallRecord;
  }

  it("records firstAudioMs per turn, null when no audio followed", async () => {
    const record = await call();
    expect(record.liveTurns?.map((t) => [t.n, t.firstAudioMs])).toEqual([
      [1, 750],
      [2, 1200],
      [3, null],
    ]);
  });

  it("shows the turns in the transcript document", async () => {
    const record = await call();
    record.entries.push({ who: "you", text: "hello", at: Date.now() });
    const doc = buildTranscriptDocument(record);
    expect(doc).toContain("## Turn timing");
    expect(doc).toContain("| Turn | Speech ended | First audio (s) |");
    expect(doc).toMatch(/\| 1 \| \d\d:\d\d:\d\d \| 0\.8 \|/);
    expect(doc).toMatch(/\| 3 \| \d\d:\d\d:\d\d \| - \|/);
  });
});
