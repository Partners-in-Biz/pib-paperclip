// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const players: Array<{ playing: boolean; flush: ReturnType<typeof vi.fn>; onLevel: ((l: number) => void) | null }> = [];

vi.mock("../src/ui/audio.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ui/audio.js")>()),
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

import {
  GEMINI_RENEW_LEAD_MS,
  GEMINI_SETUP_TIMEOUT_MS,
  GEMINI_SWITCH_DEADLINE_MS,
  LiveSession,
  RESUME_FAILED_NOTE,
  SWITCH_NOTES,
  type LiveFallbackReason,
  type LiveSessionInfo,
  type TranscriptEntry,
} from "../src/ui/live-session.js";
import { plainChatContext } from "../src/ui/call-context.js";

/** Gemini Live JSON plus xAI's `type`/`item`, as far as these tests read them. */
interface Frame {
  type?: string;
  item?: { content?: Array<{ text?: string }> };
  setup?: { systemInstruction: unknown; sessionResumption: { handle?: string } };
  clientContent?: { turns: Array<{ parts: Array<{ text: string }> }> };
  serverContent?: { turnComplete?: boolean; modelTurn?: unknown };
}

/** Real Gemini 4 Live frames and closes from T0 (PAR-16210); handles were redacted by T0. */
const T0 = JSON.parse(readFileSync(join(__dirname, "fixtures/gemini-live/t0-frames.json"), "utf8")) as {
  speech: { frames: Array<{ payload: Frame }> };
  closes: Array<{ session: string; code: number; reason: string }>;
};
const frames = T0.speech.frames.map((f) => f.payload);
const turnDone = frames.map((p, i) => (p.serverContent?.turnComplete ? i : -1)).filter((i) => i >= 0);
const close = (session: string) => T0.closes.find((c) => c.session.includes(session))!;
/** The slice cut: Google closes at `expireTime` -0.2 s with 1011 and no `goAway` (T0 check 7). */
const SLICE_CUT = { code: 1011, reason: "auth token has expired" };
/** A later handle than the fixture's, so "the last handle" is tested, not "a handle". */
const LATE_HANDLE = "<HANDLE_REDACTED_late>";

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
  send = vi.fn();
  constructor(
    public url: string,
    public protocols?: string[],
  ) {
    FakeSocket.all.push(this);
  }
  get gemini() {
    return this.url.startsWith("wss://gemini.test");
  }
  get token() {
    return new URL(this.url).searchParams.get("access_token");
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
  setupFrame() {
    return this.sent().find((m) => m.setup)?.setup;
  }
  /** Every text this socket put in front of the model (Gemini turns, xAI items and instructions). */
  texts(): string[] {
    return this.sent().flatMap((m) => [
      ...(m.clientContent?.turns ?? []).flatMap((t) => t.parts.map((p) => p.text)),
      ...(m.item?.content ?? []).map((c) => c.text ?? ""),
    ]);
  }
}

const say = (ws: FakeSocket, payload: unknown) => ws.emit("message", { data: JSON.stringify(payload) });
const nowS = () => Math.floor(Date.now() / 1000);
/** Short slices: the mock mic sends no frames, so the 4-minute idle hang-up would end a call before 5 minutes. */
const SLICE_S = 180;
const gemini = (token: string, expiresAt = nowS() + SLICE_S): LiveSessionInfo => ({ provider: "gemini", token, expiresAt, url: "wss://gemini.test/ws", voice: "Puck", language: "en", keyterms: [] });
const GROK: LiveSessionInfo = { provider: "grok", token: "xai-eph", url: "wss://xai.test/v1/realtime", voice: "eve", language: "en", keyterms: [] };

function fakeApi() {
  const get = vi.fn(async (path: string) => {
    if (path === "/companies/c1/agents") return [{ id: "a-ceo", name: "PiB" }];
    if (path.startsWith("/issues/chat-1/comments")) return [];
    throw new Error(`unexpected GET ${path}`);
  });
  const post = vi.fn(async (path: string) => {
    if (path === "/companies/c1/chats/a-ceo") return { id: "chat-1", identifier: "PAR-1558", assigneeAgentId: "a-ceo" };
    if (path === "/issues/chat-1/comments") return { id: `c${post.mock.calls.length}` };
    throw new Error(`unexpected POST ${path}`);
  });
  return { get, post };
}

/** A Gemini call that has talked through T0's three turns and is IDLE, listening, with a late handle. */
async function talking(opts: { refresh?: () => Promise<LiveSessionInfo> } = {}) {
  const onTranscript = vi.fn();
  const onState = vi.fn();
  const onError = vi.fn();
  const onEnd = vi.fn();
  const grokInfo = vi.fn(async () => GROK);
  const first = gemini("auth_tokens/slice1");
  const refreshInfo = vi.fn(opts.refresh ?? (async () => gemini("auth_tokens/slice2", first.expiresAt! + SLICE_S)));
  const api = fakeApi();
  const session = new LiveSession({
    info: first,
    instructions: "You relay to the agent.",
    api: api as never,
    companyId: "c1",
    userId: "u1",
    context: plainChatContext(),
    audioContext: { close: vi.fn(async () => undefined), resume: vi.fn(async () => undefined) } as never,
    onState,
    onTranscript,
    onLevel: vi.fn(),
    onError,
    onEnd,
    refreshInfo,
    grokInfo,
    // Keep socket assertions focused on Gemini/Grok transports rather than the company events socket.
    feed: { watch: () => undefined, onComment: () => () => undefined, close: () => undefined },
    // No "still working" turn: the model stays IDLE unless a test makes it talk.
    workingNoticeMs: 60 * 60_000,
  });
  await session.start();
  const ws = FakeSocket.all.at(-1)!;
  ws.open();
  for (const p of frames.slice(0, turnDone[2]! + 1)) say(ws, p);
  say(ws, { sessionResumptionUpdate: { newHandle: LATE_HANDLE, resumable: true } });
  await vi.advanceTimersByTimeAsync(0);
  const entries = (): TranscriptEntry[] => (onTranscript.mock.calls.at(-1)?.[0] ?? []) as TranscriptEntry[];
  const notes = () => entries().filter((e) => e.who === "note").map((e) => e.text);
  const lastState = () => onState.mock.calls.at(-1)?.[0];
  return { session, ws, first, refreshInfo, grokInfo, onError, onEnd, onTranscript, api, notes, lastState, player: players.at(-1)! };
}

/** The model is answering (audio, no turnComplete yet): not a turn boundary. */
const busy = (ws: FakeSocket) => say(ws, frames.find((p) => p.serverContent?.modelTurn));
const idle = (ws: FakeSocket) => say(ws, frames[turnDone[0]!]);
const latest = () => FakeSocket.all.at(-1)!;
/** ms from now until `expiresAt` minus `before`. */
const until = (expiresAt: number, before: number) => expiresAt * 1000 - before - Date.now();

describe("LiveSession on Gemini: resume, slice renewal, Grok mid-call (T3b)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-03T10:00:00Z"));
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

  describe("drop or goAway inside the slice: same token, last handle", () => {
    it("a drop resumes at once on the same token with the last handle, no new live-session and no greeting", async () => {
      const { ws, refreshInfo, notes, lastState, session } = await talking();
      ws.shut(1011, "Internal error");
      await vi.advanceTimersByTimeAsync(0);
      const next = latest();
      expect(next).not.toBe(ws);
      expect(next.token).toBe("auth_tokens/slice1");
      next.open();
      expect(next.setupFrame()!.sessionResumption).toEqual({ handle: LATE_HANDLE });
      say(next, { setupComplete: {} });
      expect(next.texts()).toEqual([]);
      expect(refreshInfo).not.toHaveBeenCalled();
      expect(notes().at(-1)).toBe("Reconnected.");
      expect(lastState()).toBe("listening");
      session.stop();
    });

    it("works after newSessionExpireTime too (90 s into the slice)", async () => {
      const { ws, refreshInfo, session } = await talking();
      await vi.advanceTimersByTimeAsync(90_000);
      ws.shut(1006);
      await vi.advanceTimersByTimeAsync(0);
      expect(latest().token).toBe("auth_tokens/slice1");
      latest().open();
      expect(latest().setupFrame()!.sessionResumption).toEqual({ handle: LATE_HANDLE });
      expect(refreshInfo).not.toHaveBeenCalled();
      session.stop();
    });

    it("goAway: resumes at the next turn boundary on the same token", async () => {
      const { ws, refreshInfo, session } = await talking();
      busy(ws);
      say(ws, { goAway: { timeLeft: "50s" } });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(latest()).toBe(ws);
      idle(ws);
      await vi.advanceTimersByTimeAsync(0);
      expect(latest()).not.toBe(ws);
      expect(ws.close).toHaveBeenCalled();
      expect(latest().token).toBe("auth_tokens/slice1");
      latest().open();
      expect(latest().setupFrame()!.sessionResumption).toEqual({ handle: LATE_HANDLE });
      expect(refreshInfo).not.toHaveBeenCalled();
      session.stop();
    });

    it("goAway while the model keeps talking: switches 1 s before the time left runs out", async () => {
      const { ws, session } = await talking();
      busy(ws);
      say(ws, { goAway: { timeLeft: "20s" } });
      await vi.advanceTimersByTimeAsync(18_900);
      expect(latest()).toBe(ws);
      await vi.advanceTimersByTimeAsync(200);
      expect(latest()).not.toBe(ws);
      session.stop();
    });
  });

  describe("slice renewal", () => {
    it("calls live-session at expireTime -30 s and switches at the next turn boundary with the new token and last handle", async () => {
      const { ws, first, refreshInfo, onError, session } = await talking();
      busy(ws);
      await vi.advanceTimersByTimeAsync(until(first.expiresAt!, GEMINI_RENEW_LEAD_MS) - 1);
      expect(refreshInfo).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(refreshInfo).toHaveBeenCalledTimes(1);
      const mintedAt = Date.now();
      // Still talking: no switch yet.
      await vi.advanceTimersByTimeAsync(4_000);
      expect(latest()).toBe(ws);
      idle(ws);
      await vi.advanceTimersByTimeAsync(0);
      const next = latest();
      expect(next).not.toBe(ws);
      expect(next.token).toBe("auth_tokens/slice2");
      expect(Date.now() - mintedAt).toBeLessThan(60_000);
      next.open();
      expect(next.setupFrame()!.sessionResumption).toEqual({ handle: LATE_HANDLE });
      say(next, { setupComplete: {} });
      expect(next.texts()).toEqual([]);
      expect(onError).not.toHaveBeenCalled();
      session.stop();
    });

    it("switches at once when the renewal lands at a boundary", async () => {
      const { ws, first, session } = await talking();
      await vi.advanceTimersByTimeAsync(until(first.expiresAt!, GEMINI_RENEW_LEAD_MS));
      expect(latest()).not.toBe(ws);
      expect(latest().token).toBe("auth_tokens/slice2");
      session.stop();
    });

    it("is not a boundary while the person talks, nor between their last word and the reply", async () => {
      const { ws, first, player, session } = await talking();
      say(ws, { voiceActivity: { type: "ACTIVITY_START" } });
      await vi.advanceTimersByTimeAsync(until(first.expiresAt!, GEMINI_RENEW_LEAD_MS) + 2_000);
      player.onLevel?.(0);
      expect(latest()).toBe(ws);
      say(ws, { voiceActivity: { type: "ACTIVITY_END" } });
      await vi.advanceTimersByTimeAsync(2_000);
      // A player level tick (it checks for a boundary) while the reply has not started yet.
      player.onLevel?.(0);
      expect(latest()).toBe(ws);
      busy(ws);
      idle(ws);
      await vi.advanceTimersByTimeAsync(0);
      expect(latest().token).toBe("auth_tokens/slice2");
      session.stop();
    });

    it("forces the switch at expireTime -10 s when no boundary comes", async () => {
      const { ws, first, refreshInfo, session } = await talking();
      busy(ws);
      await vi.advanceTimersByTimeAsync(until(first.expiresAt!, GEMINI_RENEW_LEAD_MS));
      expect(refreshInfo).toHaveBeenCalledTimes(1);
      const mintedAt = Date.now();
      await vi.advanceTimersByTimeAsync(until(first.expiresAt!, GEMINI_SWITCH_DEADLINE_MS) - 1);
      expect(latest()).toBe(ws);
      await vi.advanceTimersByTimeAsync(1);
      expect(latest().token).toBe("auth_tokens/slice2");
      expect(Date.now() - mintedAt).toBe(GEMINI_RENEW_LEAD_MS - GEMINI_SWITCH_DEADLINE_MS);
      session.stop();
    });

    it("a cut before the switch resumes at once on the new token", async () => {
      const { ws, first, onError, session } = await talking();
      busy(ws);
      await vi.advanceTimersByTimeAsync(until(first.expiresAt!, GEMINI_RENEW_LEAD_MS) + 5_000);
      ws.shut(SLICE_CUT.code, SLICE_CUT.reason);
      await vi.advanceTimersByTimeAsync(0);
      expect(latest().token).toBe("auth_tokens/slice2");
      latest().open();
      expect(latest().setupFrame()!.sessionResumption).toEqual({ handle: LATE_HANDLE });
      expect(onError).not.toHaveBeenCalled();
      session.stop();
    });

    it("a cut while the renewal is still in flight waits for it instead of minting twice", async () => {
      let land!: (info: LiveSessionInfo) => void;
      const { ws, first, refreshInfo, session } = await talking({ refresh: () => new Promise((r) => (land = r)) });
      await vi.advanceTimersByTimeAsync(until(first.expiresAt!, GEMINI_RENEW_LEAD_MS));
      await vi.advanceTimersByTimeAsync(29_800);
      ws.shut(SLICE_CUT.code, SLICE_CUT.reason);
      await vi.advanceTimersByTimeAsync(0);
      expect(latest()).toBe(ws);
      land(gemini("auth_tokens/slice2", first.expiresAt! + SLICE_S));
      await vi.advanceTimersByTimeAsync(0);
      expect(refreshInfo).toHaveBeenCalledTimes(1);
      expect(latest().token).toBe("auth_tokens/slice2");
      latest().open();
      expect(latest().setupFrame()!.sessionResumption).toEqual({ handle: LATE_HANDLE });
      session.stop();
    });

    it("renews every slice: the second slice is renewed off its own expireTime", async () => {
      const { first, refreshInfo, session } = await talking();
      refreshInfo.mockImplementationOnce(async () => gemini("auth_tokens/slice2", first.expiresAt! + SLICE_S));
      refreshInfo.mockImplementationOnce(async () => gemini("auth_tokens/slice3", first.expiresAt! + 2 * SLICE_S));
      await vi.advanceTimersByTimeAsync(until(first.expiresAt!, GEMINI_RENEW_LEAD_MS));
      latest().open();
      say(latest(), { setupComplete: {} });
      // A turn on the new socket (keeps the 4-minute idle hang-up away), then IDLE.
      busy(latest());
      idle(latest());
      await vi.advanceTimersByTimeAsync(until(first.expiresAt! + SLICE_S, GEMINI_RENEW_LEAD_MS));
      expect(refreshInfo).toHaveBeenCalledTimes(2);
      expect(latest().token).toBe("auth_tokens/slice3");
      session.stop();
    });
  });

  describe("renewal refused: Grok with the last 20 turns and a note", () => {
    for (const reason of ["budget_day", "budget_month", "state_error", "mint_failed", "no_key"] as LiveFallbackReason[]) {
      it(reason, async () => {
        const { ws, first, notes, grokInfo, session } = await talking({ refresh: async () => ({ ...GROK, fallbackReason: reason }) });
        await vi.advanceTimersByTimeAsync(until(first.expiresAt!, GEMINI_RENEW_LEAD_MS));
        const grok = latest();
        expect(grok.gemini).toBe(false);
        expect(ws.close).toHaveBeenCalled();
        expect(grokInfo).not.toHaveBeenCalled();
        expect(notes().filter((n) => n.includes("Grok"))).toEqual([SWITCH_NOTES[reason]]);
        grok.open();
        const replay = grok.texts().find((t) => t.startsWith("[Context] Earlier in this same call"));
        expect(replay).toContain("Person: I am curious about pelicans.");
        expect(replay).toContain("You: Did you know");
        // On Grok for good: the next drop reconnects on Grok, and no further renewal runs.
        grok.shut(1006);
        await vi.advanceTimersByTimeAsync(600_000);
        expect(FakeSocket.all.filter((s) => s.gemini)).toHaveLength(1);
        session.stop();
      });
    }

    it("a live-session that throws is a mint failure: Grok through grokInfo", async () => {
      const { first, notes, grokInfo, session } = await talking({ refresh: async () => Promise.reject(new Error("worker 502")) });
      await vi.advanceTimersByTimeAsync(until(first.expiresAt!, GEMINI_RENEW_LEAD_MS));
      expect(grokInfo).toHaveBeenCalledTimes(1);
      expect(latest().gemini).toBe(false);
      expect(notes()).toContain(SWITCH_NOTES.mint_failed);
      session.stop();
    });

    it("the replay holds at most the last 20 turns", async () => {
      const { ws, first, session } = await talking({ refresh: async () => ({ ...GROK, fallbackReason: "budget_day" }) });
      for (let i = 0; i < 30; i++) {
        say(ws, { serverContent: { outputTranscription: { text: `Line ${i}.` }, turnComplete: true } });
      }
      await vi.advanceTimersByTimeAsync(until(first.expiresAt!, GEMINI_RENEW_LEAD_MS));
      latest().open();
      const replay = latest().texts().find((t) => t.startsWith("[Context]"))!;
      expect(replay.split("\n").slice(1)).toHaveLength(20);
      expect(replay).toContain("Line 29.");
      expect(replay).not.toContain("Line 9.");
      session.stop();
    });
  });

  describe("failed resume: plan B once, then Grok", () => {
    const tokenExpired = close("resumeAfterExpire");

    it("a refused resume opens a fresh Gemini session on a new token with the replay", async () => {
      const { ws, refreshInfo, notes, session } = await talking();
      ws.shut(1006);
      await vi.advanceTimersByTimeAsync(0);
      const resumed = latest();
      resumed.open();
      resumed.shut(tokenExpired.code, tokenExpired.reason);
      await vi.advanceTimersByTimeAsync(0);
      expect(refreshInfo).toHaveBeenCalledTimes(1);
      const planB = latest();
      expect(planB.token).toBe("auth_tokens/slice2");
      planB.open();
      expect(planB.setupFrame()!.sessionResumption).toEqual({});
      say(planB, { setupComplete: {} });
      expect(planB.texts()[0]).toMatch(/^\[Context\] Earlier in this same call/);
      expect(notes().at(-1)).toBe("Reconnected.");
      session.stop();
    });

    it("a resume with no setupComplete in time goes to plan B too", async () => {
      const { ws, refreshInfo, session } = await talking();
      ws.shut(1006);
      await vi.advanceTimersByTimeAsync(0);
      latest().open();
      await vi.advanceTimersByTimeAsync(GEMINI_SETUP_TIMEOUT_MS);
      expect(refreshInfo).toHaveBeenCalledTimes(1);
      expect(latest().token).toBe("auth_tokens/slice2");
      session.stop();
    });

    it("a failed plan B goes to Grok with the replay and a note", async () => {
      const usedTwice = close("secondFreshSession");
      const { ws, notes, grokInfo, session } = await talking();
      ws.shut(1006);
      await vi.advanceTimersByTimeAsync(0);
      latest().open();
      latest().shut(tokenExpired.code, tokenExpired.reason);
      await vi.advanceTimersByTimeAsync(0);
      latest().open();
      latest().shut(usedTwice.code, usedTwice.reason);
      await vi.advanceTimersByTimeAsync(0);
      expect(grokInfo).toHaveBeenCalledTimes(1);
      const grok = latest();
      expect(grok.gemini).toBe(false);
      expect(notes()).toContain(RESUME_FAILED_NOTE);
      grok.open();
      expect(grok.texts().some((t) => t.startsWith("[Context] Earlier in this same call"))).toBe(true);
      session.stop();
    });

    it("plan B getting Grok (budget used up) goes to Grok with that reason", async () => {
      const { ws, refreshInfo, notes, grokInfo, session } = await talking();
      refreshInfo.mockImplementationOnce(async () => ({ ...GROK, fallbackReason: "budget_month" }));
      ws.shut(1006);
      await vi.advanceTimersByTimeAsync(0);
      latest().open();
      latest().shut(tokenExpired.code, tokenExpired.reason);
      await vi.advanceTimersByTimeAsync(0);
      expect(grokInfo).not.toHaveBeenCalled();
      expect(latest().gemini).toBe(false);
      expect(notes()).toContain(SWITCH_NOTES.budget_month);
      session.stop();
    });
  });

  it("the resume handle is never in a live-session request, the transcript, its local copy, the saved call or a log line", async () => {
    const log = vi.spyOn(console, "log");
    const info = vi.spyOn(console, "info");
    const error = vi.spyOn(console, "error");
    const { ws, first, refreshInfo, api, onTranscript, onEnd, session } = await talking();
    // Drop and resume, renewal and switch, failed resume and plan B: every path that touches the handle.
    ws.shut(1006);
    await vi.advanceTimersByTimeAsync(0);
    latest().open();
    say(latest(), { setupComplete: {} });
    await vi.advanceTimersByTimeAsync(until(first.expiresAt!, GEMINI_RENEW_LEAD_MS));
    latest().open();
    latest().shut(SLICE_CUT.code, SLICE_CUT.reason);
    await vi.advanceTimersByTimeAsync(0);
    latest().open();
    say(latest(), { setupComplete: {} });
    session.stop();
    expect(refreshInfo.mock.calls.every((args) => args.length === 0)).toBe(true);
    const seen = JSON.stringify([
      refreshInfo.mock.calls,
      api.get.mock.calls,
      api.post.mock.calls,
      onTranscript.mock.calls,
      onEnd.mock.calls,
      { ...localStorage },
      log.mock.calls,
      info.mock.calls,
      error.mock.calls,
      vi.mocked(console.warn).mock.calls,
    ]);
    expect(seen).not.toContain("HANDLE_REDACTED");
    // It did reach Google, so the test is not vacuous.
    expect(FakeSocket.all.some((s) => s.setupFrame()?.sessionResumption.handle === LATE_HANDLE)).toBe(true);
  });
});
