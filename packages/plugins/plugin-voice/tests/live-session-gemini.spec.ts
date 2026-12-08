// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const players: Array<{ playing: boolean; flush: ReturnType<typeof vi.fn>; enqueue: ReturnType<typeof vi.fn>; idle: ReturnType<typeof vi.fn> }> = [];

vi.mock("../src/ui/audio.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ui/audio.js")>()),
  // No mic frames at all: the phone is on hold, or the mic is stopped.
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
    constructor() {
      players.push(this as never);
    }
  },
}));

import { FALLBACK_NOTES, GEMINI_SETUP_TIMEOUT_MS, LiveSession, type LiveFallbackReason, type LiveSessionInfo, type TranscriptEntry } from "../src/ui/live-session.js";
import { plainChatContext } from "../src/ui/call-context.js";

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
  close = vi.fn(() => {
    this.readyState = 3;
  });
  sentAt: number[] = [];
  send = vi.fn((_m: unknown) => {
    this.sentAt.push(Date.now());
  });
  constructor(
    public url: string,
    public protocols?: string[],
  ) {
    FakeSocket.all.push(this);
  }
  get gemini() {
    return this.url.startsWith("wss://gemini.test");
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
  shut(code: number, reason = "") {
    this.readyState = 3;
    this.emit("close", { code, reason, wasClean: code === 1000 });
  }
  sent(): Frame[] {
    return this.send.mock.calls.filter(([m]) => typeof m === "string").map(([m]) => JSON.parse(m as string) as Frame);
  }
  /** Texts in Gemini `clientContent` turns. */
  texts(): string[] {
    return this.sent().flatMap((m) => (m.clientContent?.turns ?? []).flatMap((t) => t.parts.map((p) => p.text)));
  }
}

const GEMINI: LiveSessionInfo = { provider: "gemini", token: "auth_tokens/eph", url: "wss://gemini.test/ws", voice: "Puck", language: "en", keyterms: [] };
const GROK: LiveSessionInfo = { provider: "grok", token: "xai-eph", url: "wss://xai.test/v1/realtime", voice: "eve", language: "en", keyterms: [] };

function fakeApi() {
  const replies: Array<{ id: string; body: string; authorAgentId: string; createdAt: string }> = [];
  const get = vi.fn(async (path: string) => {
    if (path === "/companies/c1/agents") return [{ id: "a-ceo", name: "PiB" }];
    if (path.startsWith("/issues/chat-1/comments")) return path.includes("after=") ? [] : [...replies].reverse();
    throw new Error(`unexpected GET ${path}`);
  });
  const post = vi.fn(async (path: string) => {
    if (path === "/companies/c1/chats/a-ceo") return { id: "chat-1", identifier: "PAR-1558", assigneeAgentId: "a-ceo" };
    if (path === "/issues/chat-1/comments") return { id: `c${post.mock.calls.length}` };
    throw new Error(`unexpected POST ${path}`);
  });
  const reply = (body: string) => replies.push({ id: `r${replies.length}`, body, authorAgentId: "a-ceo", createdAt: new Date(Date.now() + 1000).toISOString() });
  return { api: { get, post }, reply };
}

async function make(info: LiveSessionInfo, extra: Record<string, unknown> = {}) {
  const onTranscript = vi.fn();
  const onState = vi.fn();
  const onError = vi.fn();
  const grokInfo = vi.fn(async () => GROK);
  const refreshInfo = vi.fn(async () => GEMINI);
  const fake = fakeApi();
  const session = new LiveSession({
    info,
    instructions: "You relay to the agent.",
    api: fake.api as never,
    companyId: "c1",
    userId: "u1",
    context: plainChatContext(),
    audioContext: { close: vi.fn(async () => undefined), resume: vi.fn(async () => undefined) } as never,
    onState,
    onTranscript,
    onLevel: vi.fn(),
    onError,
    refreshInfo,
    grokInfo,
    ...extra,
  });
  await session.start();
  const notes = (): string[] => ((onTranscript.mock.calls.at(-1)?.[0] ?? []) as TranscriptEntry[]).filter((e) => e.who === "note").map((e) => e.text);
  return { session, socket: FakeSocket.all.at(-1)!, onState, onError, grokInfo, refreshInfo, notes, fake, player: players.at(-1)! };
}

const say = (ws: FakeSocket, payload: unknown) => ws.emit("message", { data: JSON.stringify(payload) });
const frames = T0.speech.frames.map((f) => f.payload);
/** Index of the n-th (0-based) frame matching `pred`. */
const nth = (pred: (p: Frame) => boolean, n: number) => frames.map((p, i) => (pred(p) ? i : -1)).filter((i) => i >= 0)[n]!;
const turnDone = (p: Frame) => p.serverContent?.turnComplete === true;
const modelTurn = (p: Frame) => !!p.serverContent?.modelTurn;

describe("LiveSession on Gemini (T3a)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.all = [];
    players.length = 0;
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    localStorage.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("opens Gemini for provider gemini: setup, greeting after setupComplete, 24 kHz playback, thinking then listening", async () => {
    const { socket, player, onState, session } = await make(GEMINI);
    expect(socket.gemini).toBe(true);
    socket.open();
    expect(socket.sent()).toEqual([{ setup: { systemInstruction: { parts: [{ text: "You relay to the agent." }] }, sessionResumption: {} } }]);
    for (const p of frames.slice(0, nth(turnDone, 0) + 1)) say(socket, p);
    expect(socket.texts()).toEqual(["Greet them in one short sentence and ask what they need."]);
    expect(player.enqueue.mock.calls.length).toBeGreaterThan(5);
    expect(player.enqueue.mock.calls.every(([, rate]) => rate === 24000)).toBe(true);
    expect(onState.mock.calls.map(([s]) => s)).toEqual(["thinking", "speaking", "listening"]);
    session.stop();
  });

  it("interrupted flushes the player", async () => {
    const { socket, player, session } = await make(GEMINI);
    socket.open();
    say(socket, { setupComplete: {} });
    const before = player.flush.mock.calls.length;
    say(socket, { serverContent: { interrupted: true } });
    expect(player.flush.mock.calls.length).toBe(before + 1);
    session.stop();
  });

  it("holds an [Update] until IDLE and nothing playing, then sends it as one completed turn", async () => {
    const { socket, player, fake, session } = await make(GEMINI);
    socket.open();
    // Greeting, then the person's first turn up to the model's first reply audio (busy, not IDLE).
    const firstReply = frames.findIndex((p, i) => i > nth(turnDone, 0) && modelTurn(p));
    for (const p of frames.slice(0, firstReply + 1)) say(socket, p);
    await vi.advanceTimersByTimeAsync(1_500);
    fake.reply("Audit done: 3 issues found.");
    await vi.advanceTimersByTimeAsync(10_000);
    const isUpdate = (t: string) => t.startsWith("[Update] PiB replied on PAR-1558: Audit done");
    expect(socket.texts().some(isUpdate)).toBe(false);
    // IDLE while audio still plays: still held.
    let played!: () => void;
    player.playing = true;
    player.idle.mockImplementation(() => new Promise<void>((r) => (played = r)));
    say(socket, frames[nth(turnDone, 1)]);
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.texts().some(isUpdate)).toBe(false);
    player.playing = false;
    played();
    await vi.advanceTimersByTimeAsync(0);
    const last = socket.sent().at(-1)!;
    expect(last.clientContent?.turnComplete).toBe(true);
    expect(last.clientContent?.turns[0]!.parts.map((p) => p.text).some(isUpdate)).toBe(true);
    session.stop();
  });

  it("keeps the resume handle out of the transcript, its local copy and the logs", async () => {
    const log = vi.spyOn(console, "log");
    const { socket, session } = await make(GEMINI);
    socket.open();
    for (const p of frames) say(socket, p);
    session.stop();
    const seen = JSON.stringify([{ ...localStorage }, log.mock.calls, vi.mocked(console.warn).mock.calls]);
    expect(seen).not.toContain("HANDLE_REDACTED");
  });

  it("an open Gemini session with no mic frames (on hold) never goes 30 s without a client frame", async () => {
    const { socket, session } = await make(GEMINI);
    socket.open();
    say(socket, { setupComplete: {} });
    const start = Date.now();
    await vi.advanceTimersByTimeAsync(200_000);
    const times = [start, ...socket.sentAt.filter((t) => t >= start)];
    const gaps = times.slice(1).map((t, i) => t - times[i]!);
    expect(Math.max(...gaps)).toBeLessThan(30_000);
    expect(times.at(-1)!).toBeGreaterThan(start + 185_000);
    session.stop();
  });

  describe("fallbackReason from live-session: starts on Grok with one note", () => {
    for (const reason of Object.keys(FALLBACK_NOTES) as LiveFallbackReason[]) {
      it(reason, async () => {
        const { socket, notes, grokInfo, refreshInfo, session } = await make({ ...GROK, fallbackReason: reason });
        expect(socket.gemini).toBe(false);
        expect(socket.protocols).toEqual(["xai-client-secret.xai-eph"]);
        expect(notes()).toEqual([FALLBACK_NOTES[reason]]);
        // The call stays on Grok: a drop reconnects through the Grok-only path.
        socket.open();
        socket.shut(1006);
        await vi.advanceTimersByTimeAsync(0);
        expect(grokInfo).toHaveBeenCalledTimes(1);
        expect(refreshInfo).not.toHaveBeenCalled();
        expect(FakeSocket.all.at(-1)!.gemini).toBe(false);
        session.stop();
      });
    }
  });

  describe("pre-audio failure restarts the call on Grok once", () => {
    const [usedTwice] = T0.closes;
    const cases: Array<[string, (s: FakeSocket) => void | Promise<void>, string]> = [
      ["socket refused", (s) => { s.emit("error"); s.shut(1006); }, "Gemini Live could not connect; restarted this call on Grok."],
      ["setup error (T0 close)", (s) => { s.open(); s.shut(usedTwice!.code, usedTwice!.reason); }, `Gemini Live refused the session setup (1011: Token has been used too many times); restarted this call on Grok.`],
      ["clean close before setupComplete", (s) => { s.open(); s.shut(1000); }, "Gemini Live closed before the session was set up; restarted this call on Grok."],
      ["no setupComplete in time", async (s) => { s.open(); await vi.advanceTimersByTimeAsync(GEMINI_SETUP_TIMEOUT_MS); }, "Gemini Live did not answer in time; restarted this call on Grok."],
      ["closed after setup, before any audio", (s) => { s.open(); say(s, { setupComplete: {} }); s.shut(1011, "Internal error"); }, "Gemini Live closed before it spoke; restarted this call on Grok."],
    ];
    for (const [name, trigger, note] of cases) {
      it(name, async () => {
        const { socket, notes, grokInfo, refreshInfo, onError, session } = await make(GEMINI);
        await trigger(socket);
        await vi.advanceTimersByTimeAsync(0);
        expect(grokInfo).toHaveBeenCalledTimes(1);
        expect(notes()).toEqual([note]);
        expect(onError).not.toHaveBeenCalled();
        const grok = FakeSocket.all.at(-1)!;
        expect(grok.gemini).toBe(false);
        grok.open();
        expect(grok.sent()[0]!.type).toBe("session.update");
        // No Gemini retry in this call: a later Grok drop reconnects on Grok.
        grok.shut(1006);
        await vi.advanceTimersByTimeAsync(0);
        expect(refreshInfo).not.toHaveBeenCalled();
        expect(grokInfo).toHaveBeenCalledTimes(2);
        expect(FakeSocket.all.filter((s) => s.gemini)).toHaveLength(1);
        session.stop();
      });
    }

    it("after Gemini's first audio a close is a drop, not a Grok restart", async () => {
      const { socket, grokInfo, refreshInfo, session } = await make(GEMINI);
      socket.open();
      for (const p of frames.slice(0, nth(modelTurn, 2) + 1)) say(socket, p);
      socket.shut(1011, "Internal error");
      await vi.advanceTimersByTimeAsync(0);
      expect(grokInfo).not.toHaveBeenCalled();
      // T3b: it resumes on the same token with the last handle, no new live-session.
      expect(refreshInfo).not.toHaveBeenCalled();
      expect(FakeSocket.all.at(-1)!).not.toBe(socket);
      expect(FakeSocket.all.at(-1)!.gemini).toBe(true);
      session.stop();
    });

    it("a Grok restart that fails leaves Retry, which tries Grok again", async () => {
      const { socket, grokInfo, onError, onState, session } = await make(GEMINI);
      grokInfo.mockRejectedValueOnce(new Error("xAI answered 503"));
      socket.emit("error");
      socket.shut(1006);
      await vi.advanceTimersByTimeAsync(0);
      expect(onError).toHaveBeenLastCalledWith("Could not start Grok: xAI answered 503");
      expect(onState).toHaveBeenLastCalledWith("disconnected");
      session.retry();
      await vi.advanceTimersByTimeAsync(0);
      expect(grokInfo).toHaveBeenCalledTimes(2);
      expect(FakeSocket.all.at(-1)!.gemini).toBe(false);
      session.stop();
    });
  });

  describe("screen frames (T5)", () => {
    const SHARE: LiveSessionInfo = { ...GEMINI, screenShare: true };
    const video = (ws: FakeSocket) => ws.send.mock.calls.map(([m]) => JSON.parse(m as string) as { realtimeInput?: { video?: unknown } }).filter((m) => m.realtimeInput?.video).map((m) => m.realtimeInput!.video);

    it("sends a JPEG frame as realtimeInput.video once the session is set up, and says sharing is available", async () => {
      const onScreenShare = vi.fn();
      const { socket, session } = await make(SHARE, { onScreenShare });
      expect(onScreenShare).toHaveBeenLastCalledWith(true);
      // Before setupComplete nothing goes out (and nothing is queued).
      socket.open();
      expect(session.sendScreenFrame("QUJD")).toBe(false);
      say(socket, { setupComplete: {} });
      expect(session.sendScreenFrame("QUJD")).toBe(true);
      expect(video(socket)).toEqual([{ data: "QUJD", mimeType: "image/jpeg" }]);
      session.stop();
      expect(session.sendScreenFrame("QUJD")).toBe(false);
    });

    it("not allowed by the company: no toggle, and a frame is refused", async () => {
      const onScreenShare = vi.fn();
      const { socket, session } = await make(GEMINI, { onScreenShare });
      expect(onScreenShare).toHaveBeenLastCalledWith(false);
      socket.open();
      say(socket, { setupComplete: {} });
      expect(session.sendScreenFrame("QUJD")).toBe(false);
      expect(video(socket)).toEqual([]);
      session.stop();
    });

    it("the call moving to Grok turns sharing off and sends nothing to Grok", async () => {
      const onScreenShare = vi.fn();
      const { socket, session } = await make(SHARE, { onScreenShare });
      socket.emit("error");
      socket.shut(1006);
      await vi.advanceTimersByTimeAsync(0);
      expect(onScreenShare.mock.calls.map(([v]) => v)).toEqual([true, false]);
      const grok = FakeSocket.all.at(-1)!;
      expect(grok.gemini).toBe(false);
      grok.open();
      expect(session.sendScreenFrame("QUJD")).toBe(false);
      expect(grok.send.mock.calls.some(([m]) => typeof m === "string" && m.includes("QUJD"))).toBe(false);
      session.stop();
    });
  });
});
