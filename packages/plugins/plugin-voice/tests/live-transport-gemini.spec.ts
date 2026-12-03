// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GEMINI_KEEPALIVE_IDLE_MS, GeminiLiveTransport } from "../src/ui/live-transport-gemini.js";
import type { LiveTransportEvents } from "../src/ui/live-transport.js";

/** Real Gemini 4 Live server frames from T0 (PAR-16210), trimmed; see the fixture's `source`. */
/** The frame shapes these tests read (Gemini Live JSON, plus xAI's `type`). */
interface Frame {
  type?: string;
  setup?: { systemInstruction: { parts: Array<{ text: string }> }; sessionResumption: Record<string, never> };
  setupComplete?: Record<string, never>;
  clientContent?: { turns: Array<{ role: string; parts: Array<{ text: string }> }>; turnComplete: boolean };
  realtimeInput?: { audio: { data: string; mimeType: string } };
  serverContent?: { turnComplete?: boolean; interactionStatus?: string; interrupted?: boolean; modelTurn?: unknown };
}

const T0 = JSON.parse(readFileSync(join(__dirname, "fixtures/gemini-live/t0-frames.json"), "utf8")) as {
  speech: { frames: Array<{ tMs: number; payload: Frame }> };
  toolTurnInProgress: { frames: Array<{ tMs: number; payload: Frame }> };
  closes: Array<{ code: number; reason: string }>;
};

class FakeSocket {
  static all: FakeSocket[] = [];
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  readyState = 0;
  binaryType = "";
  listeners = new Map<string, Array<(e: unknown) => void>>();
  close = vi.fn();
  sentAt: number[] = [];
  send = vi.fn((_m: string) => {
    this.sentAt.push(Date.now());
  });
  constructor(public url: string) {
    FakeSocket.all.push(this);
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  emit(type: string, event: unknown = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
  open() {
    this.readyState = 1;
    this.emit("open");
  }
  sent(): Frame[] {
    return this.send.mock.calls.map(([m]) => JSON.parse(m) as Frame);
  }
}

type Events = { [K in keyof LiveTransportEvents]: ReturnType<typeof vi.fn<(...args: unknown[]) => void>> };

function events(): Events {
  const names = ["open", "ready", "close", "fault", "audio", "transcriptIn", "transcriptOut", "speechStarted", "speechStopped", "busy", "idle", "interrupted", "error"];
  return Object.fromEntries(names.map((n) => [n, vi.fn()])) as never;
}

const INFO = { provider: "gemini" as const, token: "auth_tokens/eph-test", url: "wss://gemini.test/ws/Constrained", voice: "Puck", language: "en", keyterms: [] };

function connect() {
  const t = new GeminiLiveTransport();
  const ev = events();
  t.open(INFO, ev as unknown as LiveTransportEvents);
  const ws = FakeSocket.all.at(-1)!;
  ws.open();
  return { t, ev, ws };
}

const say = (ws: FakeSocket, payload: unknown) => ws.emit("message", { data: JSON.stringify(payload) });
const play = (ws: FakeSocket, frames: Array<{ payload: unknown }>) => frames.forEach((f) => say(ws, f.payload));

describe("GeminiLiveTransport", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.all = [];
    vi.stubGlobal("WebSocket", FakeSocket);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sends a setup of systemInstruction and a fresh sessionResumption, nothing else, once per socket", () => {
    const { t, ws } = connect();
    expect(ws.url).toBe("wss://gemini.test/ws/Constrained?access_token=auth_tokens%2Feph-test");
    t.configure({ info: INFO, instructions: "Be brief." });
    t.configure({ info: INFO, instructions: "Again." });
    expect(ws.sent()).toEqual([{ setup: { systemInstruction: { parts: [{ text: "Be brief." }] }, sessionResumption: {} } }]);
  });

  it("holds the greeting and mic audio until setupComplete, then sends them in order", () => {
    const { t, ev, ws } = connect();
    t.configure({ info: INFO, instructions: "x" });
    t.respond("Greet them.");
    t.sendAudio(new ArrayBuffer(4));
    expect(t.state).toBe("connecting");
    expect(ws.sent()).toHaveLength(1);
    say(ws, { setupComplete: {} });
    expect(ev.ready).toHaveBeenCalledTimes(1);
    expect(t.state).toBe("open");
    t.sendAudio(new Uint8Array([1, 0, 2, 0]).buffer);
    expect(ws.sent().slice(1)).toEqual([
      { clientContent: { turns: [{ role: "user", parts: [{ text: "Greet them." }] }], turnComplete: true } },
      { realtimeInput: { audio: { data: "AQACAA==", mimeType: "audio/pcm;rate=24000" } } },
    ]);
  });

  it("plays T0's recorded turns: 24 kHz audio, transcripts both ways, busy then idle on each turnComplete", () => {
    const { t, ev, ws } = connect();
    t.configure({ info: INFO, instructions: "x" });
    play(ws, T0.speech.frames);
    expect(ev.audio.mock.calls.length).toBeGreaterThan(20);
    for (const [pcm, rate] of ev.audio.mock.calls) {
      expect(pcm).toBeInstanceOf(ArrayBuffer);
      expect(rate).toBe(24000);
    }
    // Ids carry the socket number (a resume opens a new transport in the same call); the rest counts turns.
    const local = (id: unknown) => String(id).replace(/-g\d+-/, "-g");
    const heard = ev.transcriptIn.mock.calls.filter(([, , final]) => final).map(([id, ...rest]) => [local(id), ...rest]);
    expect(heard).toEqual([
      ["you-g0", "I am curious about pelicans. Can you tell me something interesting about them?", true],
      ["you-g1", "I am curious about pelicans. Can you tell me something interesting about them?", true],
    ]);
    const said = ev.transcriptOut.mock.calls.filter(([, , final]) => final);
    expect(said.map(([id]) => local(id))).toEqual(["voice-g0", "voice-g1", "voice-g2"]);
    expect(said[1]![1]).toMatch(/^Did you know/);
    // Three turns (greeting + two spoken), each busy then IDLE; voice activity drives speech start/stop.
    expect(ev.busy).toHaveBeenCalledTimes(3);
    expect(ev.idle).toHaveBeenCalledTimes(3);
    expect(ev.speechStarted).toHaveBeenCalledTimes(3);
    expect(ev.speechStopped).toHaveBeenCalledTimes(2);
  });

  it("reads frames that arrive as binary JSON", () => {
    const { ev, ws } = connect();
    ws.emit("message", { data: new TextEncoder().encode(JSON.stringify({ setupComplete: {} })).buffer });
    expect(ev.ready).toHaveBeenCalledTimes(1);
  });

  it("interactionStatus IN_PROGRESS on turnComplete stays busy; IDLE goes idle (T0 tool turn)", () => {
    const { ev, ws } = connect();
    const [inProgress, idle] = T0.toolTurnInProgress.frames;
    say(ws, inProgress!.payload);
    expect(ev.idle).not.toHaveBeenCalled();
    expect(ev.busy).toHaveBeenCalledTimes(1);
    say(ws, idle!.payload);
    expect(ev.idle).toHaveBeenCalledTimes(1);
  });

  it("interrupted settles the reply so far and reports the cut", () => {
    const { ev, ws } = connect();
    say(ws, { serverContent: { outputTranscription: { text: "Pelicans can " } } });
    say(ws, { serverContent: { interrupted: true } });
    expect(ev.interrupted).toHaveBeenCalledTimes(1);
    expect(ev.transcriptOut).toHaveBeenLastCalledWith(expect.stringMatching(/^voice-g\d+-0$/), "Pelicans can", true);
  });

  it("keeps the latest resume handle in memory only", () => {
    const log = vi.spyOn(console, "log");
    const warn = vi.spyOn(console, "warn");
    const { t, ws } = connect();
    t.configure({ info: INFO, instructions: "x" });
    say(ws, { sessionResumptionUpdate: { newHandle: "h-1", resumable: true } });
    say(ws, { sessionResumptionUpdate: { newHandle: "h-2", resumable: true } });
    say(ws, { sessionResumptionUpdate: { resumable: false } });
    expect(t.resumeHandle).toBe("h-2");
    play(ws, T0.speech.frames);
    expect(t.resumeHandle).toMatch(/^<HANDLE_REDACTED_\d+>$/);
    const out = JSON.stringify([ws.send.mock.calls, log.mock.calls, warn.mock.calls]);
    expect(out).not.toContain("h-2");
    expect(out).not.toContain("HANDLE_REDACTED");
  });

  it("resumes with the handle it is given and keeps it until a newer one arrives", () => {
    const { t, ws } = connect();
    t.configure({ info: INFO, instructions: "x", resumeHandle: "h-old" });
    expect(ws.sent()).toEqual([{ setup: { systemInstruction: { parts: [{ text: "x" }] }, sessionResumption: { handle: "h-old" } } }]);
    expect(t.resumeHandle).toBe("h-old");
    say(ws, { sessionResumptionUpdate: { newHandle: "h-new", resumable: true } });
    expect(t.resumeHandle).toBe("h-new");
  });

  it("transcript ids do not repeat across two sockets of one call", () => {
    const a = connect();
    say(a.ws, { serverContent: { outputTranscription: { text: "One" }, turnComplete: true } });
    const b = connect();
    say(b.ws, { serverContent: { outputTranscription: { text: "Two" }, turnComplete: true } });
    expect(a.ev.transcriptOut.mock.calls[0]![0]).not.toBe(b.ev.transcriptOut.mock.calls[0]![0]);
  });

  it("goAway reports the time left (protobuf duration), or null without one", () => {
    const { ev, ws } = connect();
    const goAway = vi.fn();
    (ev as unknown as { goAway: typeof goAway }).goAway = goAway;
    say(ws, { goAway: { timeLeft: "50s" } });
    say(ws, { goAway: { timeLeft: "1.5s" } });
    say(ws, { goAway: {} });
    expect(goAway.mock.calls).toEqual([[50_000], [1_500], [null]]);
  });

  it("never lets an open session go 30 s without a client frame, with no mic frames at all", async () => {
    const { t, ws } = connect();
    t.configure({ info: INFO, instructions: "x" });
    say(ws, { setupComplete: {} });
    const start = Date.now();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const times = [start, ...ws.sentAt.filter((at) => at >= start)];
    const gaps = times.slice(1).map((at, i) => at - times[i]!);
    expect(times.length).toBeGreaterThan(30);
    expect(Math.max(...gaps)).toBeLessThan(30_000);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(GEMINI_KEEPALIVE_IDLE_MS + 5_000);
    const silence = ws.sent().at(-1)!.realtimeInput!.audio;
    expect(silence.mimeType).toBe("audio/pcm;rate=24000");
    expect(atob(silence.data)).toMatch(/^\0+$/);
  });

  it("sends no keep-alive while mic frames flow, and none after close", async () => {
    const { t, ws } = connect();
    say(ws, { setupComplete: {} });
    const timer = setInterval(() => t.sendAudio(new ArrayBuffer(8)), 170);
    await vi.advanceTimersByTimeAsync(60_000);
    clearInterval(timer);
    const silenceFrames = ws.sent().filter((m) => m.realtimeInput && atob(m.realtimeInput.audio.data).length === 4800);
    expect(silenceFrames).toHaveLength(0);
    t.close();
    const count = ws.send.mock.calls.length;
    ws.readyState = 3;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ws.send.mock.calls.length).toBe(count);
  });
});
