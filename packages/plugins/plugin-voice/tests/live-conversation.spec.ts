// @vitest-environment jsdom
/** Gemini Live as a real conversation (PAR-16828): briefing instructions, post_to_agent hand-off, reply spoken, stamp. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const players: Array<{ playing: boolean; flush: ReturnType<typeof vi.fn>; enqueue: ReturnType<typeof vi.fn>; idle: ReturnType<typeof vi.fn> }> = [];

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

import { companyPrefixFromPath, isStopPhrase, LiveSession, resolveAppNavigation, type LiveSessionInfo, type TranscriptEntry } from "../src/ui/live-session.js";
import { plainChatContext } from "../src/ui/call-context.js";
import { buildRecap, buildTranscriptDocument, type CallRecord } from "../src/ui/transcript-report.js";

interface Frame {
  setup?: { systemInstruction: { parts: Array<{ text: string }> } };
  clientContent?: { turns: Array<{ role: string; parts: Array<{ text: string }> }>; turnComplete: boolean };
  toolResponse?: { functionResponses: Array<{ id: string; name: string; response: Record<string, unknown> }> };
  session?: { instructions?: string };
}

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

const GEMINI: LiveSessionInfo = { provider: "gemini", token: "auth_tokens/eph", url: "wss://gemini.test/ws", voice: "Puck", language: "en", keyterms: [], model: "models/gemini-4-live" };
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
    conversation: { instructions: "You are PiB's voice. Briefing: Peet." },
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
  return { onTranscript, session, socket: FakeSocket.all.at(-1)!, onState, onError, grokInfo, refreshInfo, notes, fake, player: players.at(-1)! };
}

const say = (ws: FakeSocket, payload: unknown) => ws.emit("message", { data: JSON.stringify(payload) });
const audio = { inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } };
/** Setup done and the greeting spoken: the call is listening. */
function ready(ws: FakeSocket) {
  ws.open();
  say(ws, { setupComplete: {} });
  say(ws, { serverContent: { modelTurn: { parts: [audio] }, outputTranscription: { text: "Morning Peet." } } });
  say(ws, { serverContent: { turnComplete: true } });
}
/** The person says `text`, Gemini answers aloud. */
function exchange(ws: FakeSocket, text: string, answer = "Sure.") {
  say(ws, { voiceActivity: { type: "ACTIVITY_START" } });
  say(ws, { serverContent: { inputTranscription: { text } } });
  say(ws, { voiceActivity: { type: "ACTIVITY_END" } });
  say(ws, { serverContent: { modelTurn: { parts: [audio] }, outputTranscription: { text: answer } } });
  say(ws, { serverContent: { turnComplete: true } });
}
const comments = (fake: { api: { post: ReturnType<typeof vi.fn> } }) => fake.api.post.mock.calls.filter(([path]) => path === "/issues/chat-1/comments");

describe("Gemini Live conversation (PAR-16828)", () => {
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

  it("sets up Gemini with the briefing instructions, not the relay prompt", async () => {
    const { socket, session } = await make(GEMINI);
    socket.open();
    expect(socket.sent()[0]!.setup!.systemInstruction.parts[0]!.text).toBe("You are PiB's voice. Briefing: Peet.");
    session.stop();
  });

  it("Gemini answers by itself: what the person says is not posted to the agent", async () => {
    const { socket, fake, session } = await make(GEMINI);
    ready(socket);
    exchange(socket, "How is my day looking?", "You have three critical items.");
    exchange(socket, "Which is first?", "PAR 16828, the voice call.");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(comments(fake)).toHaveLength(0);
    session.stop();
    expect(comments(fake)).toHaveLength(0);
  });

  it("post_to_agent: answered at once, posted as the person's comment, and the agent's reply is spoken as an [Update]", async () => {
    const { socket, fake, notes, session } = await make(GEMINI);
    ready(socket);
    say(socket, { toolCall: { functionCalls: [{ id: "fc-1", name: "post_to_agent", args: { text: "Draft the invoice for Hunt and Gun." } }] } });
    // The tool response goes out in the same tick: Gemini never waits on the post.
    const response = socket.sent().find((f) => f.toolResponse)!.toolResponse!.functionResponses[0]!;
    expect(response).toMatchObject({ id: "fc-1", name: "post_to_agent" });
    expect(String(response.response.result)).toMatch(/Lookup started/i);
    await vi.advanceTimersByTimeAsync(0);
    expect(comments(fake)).toHaveLength(1);
    expect(JSON.stringify(comments(fake)[0]![1])).toContain("Draft the invoice for Hunt and Gun.");
    expect(notes()).toContain("Sent to PiB.");
    // Gemini responds in first person while checking; then the reply lands.
    say(socket, { serverContent: { modelTurn: { parts: [audio] }, outputTranscription: { text: "Let me draft that invoice for you now." } } });
    say(socket, { serverContent: { turnComplete: true } });
    fake.reply("Invoice INV-204 drafted for R12,000.");
    await vi.advanceTimersByTimeAsync(10_000);
    const update = socket.sent().at(-1)!;
    expect(update.clientContent?.turnComplete).toBe(true);
    expect(update.clientContent!.turns[0]!.parts.map((p) => p.text).join("\n")).toContain("[Update] PiB replied on PAR-1558: Invoice INV-204 drafted");
    session.stop();
  });

  it("delivers replies immediately via live feed without waiting 10 s and pushes quiet [Activity] context", async () => {
    const cbs: {
      comment: ((issueId: string) => void) | null;
      activity: ((e: { label: string | null; agentId: string | null; issueId: string | null }) => void) | null;
    } = { comment: null, activity: null };
    const activities: Array<string | null> = [];
    const feed = {
      watch: vi.fn(),
      watchAgent: vi.fn(),
      onComment: (cb: (issueId: string) => void) => {
        cbs.comment = cb;
        return () => {
          cbs.comment = null;
        };
      },
      onActivity: (cb: (e: { label: string | null; agentId: string | null; issueId: string | null }) => void) => {
        cbs.activity = cb;
        return () => {
          cbs.activity = null;
        };
      },
      close: vi.fn(),
    };
    const fake = fakeApi();
    const session = new LiveSession({
      info: GEMINI,
      instructions: "relay",
      conversation: { instructions: "You are `PiB`." },
      api: fake.api as never,
      companyId: "c1",
      userId: "u1",
      context: plainChatContext("a-ceo"),
      audioContext: { close: vi.fn(async () => undefined), resume: vi.fn(async () => undefined) } as never,
      onState: vi.fn(),
      onTranscript: vi.fn(),
      onLevel: vi.fn(),
      onError: vi.fn(),
      onActivity: (label) => activities.push(label),
      feed,
    });
    await session.start();
    const socket = FakeSocket.all.at(-1)!;
    ready(socket);

    say(socket, { toolCall: { functionCalls: [{ id: "fc-2", name: "post_to_agent", args: { text: "What is on my schedule today?" } }] } });
    await vi.advanceTimersByTimeAsync(0);
    // Live tool activity fires before reply lands -> updates inline bar AND sends quiet turnComplete:false context.
    cbs.activity?.({ label: "Checking calendar…", agentId: "a-ceo", issueId: "chat-1" });
    expect(activities).toContain("Checking calendar…");
    const ctxFrame = socket.sent().find((f) => f.clientContent?.turnComplete === false);
    expect(ctxFrame?.clientContent?.turns[0]?.parts[0]?.text).toBe("[Activity] Checking calendar…");

    // Agent posts a reply and the live-events socket fires: delivered immediately (0 ms wait, not 10 s!).
    fake.reply("You have a 9 AM product sync and a 2 PM partner review with Hunt and Gun.");
    cbs.comment?.("chat-1");
    await vi.advanceTimersByTimeAsync(0);
    const update = socket.sent().find((f) => f.clientContent?.turnComplete === true && f.clientContent.turns[0]?.parts.some((p) => p.text.includes("[Update]")));
    expect(update?.clientContent?.turns[0]?.parts.map((p) => p.text).join("\n")).toContain("9 AM product sync");
    expect(activities.at(-1)).toBeNull();
    session.stop();
  });

  it("an [Update] waits while the person is talking", async () => {
    const { socket, fake, session } = await make(GEMINI);
    ready(socket);
    say(socket, { toolCall: { functionCalls: [{ id: "fc-1", name: "post_to_agent", args: { text: "Check the deploy." } }] } });
    await vi.advanceTimersByTimeAsync(0);
    say(socket, { voiceActivity: { type: "ACTIVITY_START" } });
    fake.reply("Deploy is green.");
    await vi.advanceTimersByTimeAsync(10_000);
    const isUpdate = (f: Frame) => (f.clientContent?.turns ?? []).some((t) => t.parts.some((p) => p.text.startsWith("[Update]")));
    expect(socket.sent().some(isUpdate)).toBe(false);
    say(socket, { voiceActivity: { type: "ACTIVITY_END" } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(socket.sent().some(isUpdate)).toBe(true);
    session.stop();
  });

  it("an unknown function or an empty request is refused and nothing is posted", async () => {
    const { socket, fake, session } = await make(GEMINI);
    ready(socket);
    say(socket, { toolCall: { functionCalls: [{ id: "x1", name: "delete_everything", args: {} }, { id: "x2", name: "post_to_agent", args: { text: "  " } }] } });
    await vi.advanceTimersByTimeAsync(0);
    const responses = socket.sent().flatMap((f) => f.toolResponse?.functionResponses ?? []);
    expect(responses.map((r) => [r.id, typeof r.response.error])).toEqual([["x1", "string"], ["x2", "string"]]);
    expect(comments(fake)).toHaveLength(0);
    session.stop();
  });

  it("open_in_app navigates safely within Paperclip and refuses external or traversal targets (0.5.0)", async () => {
    expect(companyPrefixFromPath("/PAR/chats/pib")).toBe("PAR");
    expect(resolveAppNavigation("PAR-16648", "PAR")).toBe("/PAR/issues/PAR-16648");
    expect(resolveAppNavigation("chat:marcus", "PAR")).toBe("/PAR/chats/marcus");
    expect(resolveAppNavigation("inbox", "PAR")).toBe("/PAR/inbox");
    expect(resolveAppNavigation("tasks", "PAR")).toBe("/PAR/issues");
    expect(resolveAppNavigation("/PAR/projects/p1", "PAR")).toBe("/PAR/projects/p1");
    expect(resolveAppNavigation("https://evil.example/phish", "PAR")).toBeNull();
    expect(resolveAppNavigation("javascript:alert(1)", "PAR")).toBeNull();
    expect(resolveAppNavigation("//evil.example/x", "PAR")).toBeNull();
    expect(resolveAppNavigation("/PAR/../admin", "PAR")).toBeNull();

    const navigated: string[] = [];
    window.history.pushState({}, "", "/PAR/chats/pib");
    const fake = fakeApi();
    const session = new LiveSession({
      info: GEMINI,
      instructions: "relay",
      conversation: { instructions: "You are PiB." },
      api: fake.api as never,
      companyId: "c1",
      userId: "u1",
      context: plainChatContext("a-ceo"),
      audioContext: { close: vi.fn(async () => undefined), resume: vi.fn(async () => undefined) } as never,
      onState: vi.fn(),
      onTranscript: vi.fn(),
      onLevel: vi.fn(),
      onError: vi.fn(),
      onNavigate: (p) => navigated.push(p),
    });
    await session.start();
    const socket = FakeSocket.all.at(-1)!;
    ready(socket);

    say(socket, {
      toolCall: {
        functionCalls: [
          { id: "n1", name: "open_in_app", args: { target: "PAR-16648" } },
          { id: "n2", name: "open_in_app", args: { target: "https://evil.example" } },
        ],
      },
    });
    const responses = socket.sent().flatMap((f) => f.toolResponse?.functionResponses ?? []);
    expect(navigated).toEqual(["/PAR/issues/PAR-16648"]);
    expect(responses.find((r) => r.id === "n1")?.response.result).toContain("/PAR/issues/PAR-16648");
    expect(typeof responses.find((r) => r.id === "n2")?.response.error).toBe("string");
    session.stop();
  });

  it("hands-free stop phrases match whole utterances strictly and close the call cleanly (0.5.0)", async () => {
    expect(isStopPhrase("Goodbye.")).toBe(true);
    expect(isStopPhrase("hang up!")).toBe(true);
    expect(isStopPhrase("End call")).toBe(true);
    expect(isStopPhrase("Don't hang up yet")).toBe(false);
    expect(isStopPhrase("Please say goodbye to Marcus")).toBe(false);

    const onAutoClose = vi.fn();
    const fake = fakeApi();
    const session = new LiveSession({
      info: GEMINI,
      instructions: "relay",
      conversation: { instructions: "You are PiB." },
      api: fake.api as never,
      companyId: "c1",
      userId: "u1",
      context: plainChatContext("a-ceo"),
      audioContext: { close: vi.fn(async () => undefined), resume: vi.fn(async () => undefined) } as never,
      onState: vi.fn(),
      onTranscript: vi.fn(),
      onLevel: vi.fn(),
      onError: vi.fn(),
      onAutoClose,
    });
    await session.start();
    const socket = FakeSocket.all.at(-1)!;
    ready(socket);

    // Partial phrase does not close.
    say(socket, { serverContent: { inputTranscription: { text: "Don't hang up yet" }, turnComplete: true } });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(onAutoClose).not.toHaveBeenCalled();

    // Whole stop phrase closes cleanly after Gemini finishes its turn (or timeout).
    say(socket, { serverContent: { inputTranscription: { text: "Goodbye!" }, turnComplete: true } });
    await vi.advanceTimersByTimeAsync(2_600);
    expect(onAutoClose).toHaveBeenCalledTimes(1);
    session.stop();
  });

  it("the transcript stamp names Gemini Live, counts hand-offs, and reports turns within 2 s", async () => {
    let record: CallRecord | null = null;
    const { socket, session } = await make(GEMINI, { onEnd: (call: CallRecord) => (record = call) });
    ready(socket);
    for (let i = 0; i < 5; i++) exchange(socket, `Question ${i}`);
    say(socket, { toolCall: { functionCalls: [{ id: "fc-1", name: "post_to_agent", args: { text: "Book a meeting." } }] } });
    await vi.advanceTimersByTimeAsync(0);
    session.stop();
    expect(record).not.toBeNull();
    expect(record!).toMatchObject({ liveEngine: "Gemini Live (models/gemini-4-live)", handOffs: 1 });
    const doc = buildTranscriptDocument(record!);
    expect(doc).toContain("Stamp: engine Gemini Live (models/gemini-4-live)");
    expect(doc).toContain("5 turns, 5 answered aloud, 5 within 2 s.");
    expect(doc).toContain("Hand-offs to the agent: 1.");
    const recap = buildRecap(record!, "live-chat-transcript");
    expect(recap).not.toContain("No messages posted");
    expect(recap).toContain("1 hand-off passed to the agent:");
    expect(recap).toContain("  - Book a meeting.");
  });

  it("on Grok (fallback) the call relays as before: relay prompt, every utterance posted", async () => {
    const { socket, fake, session } = await make(GROK);
    expect(socket.gemini).toBe(false);
    socket.open();
    const setup = socket.sent().find((f) => f.session);
    expect(JSON.stringify(setup)).toContain("You relay to the agent.");
    socket.emit("message", { data: JSON.stringify({ type: "conversation.item.input_audio_transcription.completed", item_id: "i1", transcript: "Draft the invoice." }) });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(comments(fake)).toHaveLength(1);
    session.stop();
  });
});
