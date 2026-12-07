import { MicCapture, Player } from "./audio.js";
import type { UnheardReply } from "./pending-reply.js";
import { AgentChat, clip, type ApiClient, type ChatTarget } from "./agent-chat.js";
import { errorMessage, errorText } from "./error-text.js";
import type { CallContext } from "./call-context.js";
import { ReplyFeed, type AgentActivityEvent } from "./reply-feed.js";
import { pruneBuffers, readBuffer, writeBuffer } from "./transcript-buffer.js";
import type { LiveToolCall, LiveTransport, LiveTransportEvents } from "./live-transport.js";
import { GEMINI_OPEN_IN_APP, GEMINI_POST_TO_AGENT } from "../namespace.js";
import { GeminiLiveTransport } from "./live-transport-gemini.js";
import { XaiLiveTransport } from "./live-transport-xai.js";
import type { CallRecord, LiveTurnRow, LogEntry, SaveTarget } from "./transcript-report.js";
import { newUuid } from "./uuid.js";
import type { WakeGuard } from "./wake-lock.js";

/** `disconnected` and `reconnecting` are recoverable; `ended` and `error` are final. */
export type LiveState = "connecting" | "listening" | "thinking" | "speaking" | "reconnecting" | "disconnected" | "ended" | "error";

export interface TranscriptEntry {
  id: string;
  who: "you" | "voice" | "note";
  text: string;
  final: boolean;
}

/** Why a call that asked for Gemini runs on Grok (the worker's `LiveFallbackReason`, `actions.ts`). */
export type LiveFallbackReason = "no_key" | "budget_day" | "budget_month" | "state_error" | "mint_failed";

/** One line in the transcript per reason (plan PAR-16196 T3a). */
export const FALLBACK_NOTES: Record<LiveFallbackReason, string> = {
  no_key: "Gemini Live has no key in Voice settings; this call runs on Grok.",
  budget_day: "Today's Gemini Live budget is used up; this call runs on Grok.",
  budget_month: "This month's Gemini Live budget is used up; this call runs on Grok.",
  state_error: "The Gemini Live budget could not be checked; this call runs on Grok.",
  mint_failed: "Gemini Live could not start a session; this call runs on Grok.",
};

/** The same reasons once the call has run on Gemini: a slice renewal was refused (plan PAR-16196 T3b). */
export const SWITCH_NOTES: Record<LiveFallbackReason, string> = {
  no_key: "Gemini Live has no key in Voice settings any more; continuing on Grok.",
  budget_day: "Today's Gemini Live budget is used up; continuing on Grok.",
  budget_month: "This month's Gemini Live budget is used up; continuing on Grok.",
  state_error: "The Gemini Live budget could not be checked; continuing on Grok.",
  mint_failed: "Gemini Live could not renew the session; continuing on Grok.",
};
export const RESUME_FAILED_NOTE = "Gemini Live could not resume the call; continuing on Grok.";

/** The renewal `live-session` call goes out this long before the token's `expireTime` (Google cuts at -0.2 s). */
export const GEMINI_RENEW_LEAD_MS = 30_000;
/** The switch to the renewed token waits for a turn boundary, but no later than this before `expireTime`. */
export const GEMINI_SWITCH_DEADLINE_MS = 10_000;

/** Gemini sent `setupComplete` in 0.5-1.1 s in T0; past this the call restarts on Grok. */
export const GEMINI_SETUP_TIMEOUT_MS = 10_000;

export interface LiveSessionInfo {
  /** Absent on an older worker: Grok. */
  provider?: "grok" | "gemini";
  /** Set when the call asked for Gemini and the worker returned Grok instead. */
  fallbackReason?: LiveFallbackReason;
  token: string;
  /** Unix seconds when the token stops working (Gemini: the slice end, when Google cuts the socket). */
  expiresAt?: number;
  url: string;
  voice: string;
  language: string;
  keyterms: string[];
  /** The company voice: used once if the realtime socket refuses the agent's own voice id. */
  companyVoice?: string;
  /** Gemini: the company allows screen share (`liveScreenShareEnabled`, plan T5). */
  screenShare?: boolean;
  /** Gemini: the model the token is locked to (for the transcript stamp). */
  model?: string;
  /** Per-agent voice delivery style (from the agent's Voice tab `Style` field). */
  voiceStyle?: string;
}

/** What the transcript stamp calls the engine that spoke. */
export function engineLabel(info: LiveSessionInfo, onGemini: boolean): string {
  return onGemini ? `Gemini Live (${info.model ?? "gemini"})` : "Grok live";
}

export interface LiveSessionOptions {
  info: LiveSessionInfo;
  instructions: string;
  api: ApiClient;
  companyId: string;
  userId: string | null;
  /** Where the call was opened, resolved once by the panel and frozen. */
  context: CallContext;
  /** Agent whose Agent Chat gets every turn (id, url key or name). Null: the company's CEO. */
  agentRef?: string | null;
  /** Created inside the tap handler so iOS lets it play. */
  audioContext: AudioContext;
  onState: (state: LiveState) => void;
  onTranscript: (entries: TranscriptEntry[]) => void;
  /** The chat's agent is not the one the call asked for (404 on its chat): the header should switch. */
  onAgentChange?: (agent: { id: string | null; name: string }) => void;
  /** The chat issue the turns go to, once resolved (a chat-page call saves its transcript there). */
  onTarget?: (target: ChatTarget) => void;
  onLevel: (mic: number, voice: number) => void;
  onError: (message: string) => void;
  /** Once, when the call ends for any reason, with the whole call (the panel keeps only the last 60 lines). */
  onEnd?: (call: CallRecord, targets: SaveTarget[]) => void;
  /** The call ended while an agent reply was still awaited; the panel keeps it to offer as audio on the next open. */
  onUnheard?: (items: UnheardReply[]) => void;
  /** Screen lock started in the opening tap; released when the call ends or fails. */
  wakeLock?: WakeGuard;
  /**
   * Mints a fresh secret for a reconnect (the first one is single-use and short-lived). Without it a dropped
   * socket ends the call, as before.
   */
  refreshInfo?: () => Promise<LiveSessionInfo>;
  /** How often watched tasks are checked for agent replies. */
  replyPollMs?: number;
  /** Quiet time after a finished utterance before it is sent, so one request split by a pause is one message. */
  sendDelayMs?: number;
  /** With no reply after this long, the voice says once that the agent is still working on it. */
  workingNoticeMs?: number;
  /**
   * Called about every `autosaveMs` while the call has new lines, with the call so far. The host writes the
   * document only (never a comment); `onEnd` stays the one place the recap comment is posted.
   */
  onAutosave?: (call: CallRecord) => void | Promise<void>;
  autosaveMs?: number;
  /**
   * Grok info for this call whatever the company setting (`live-session` with `provider: "grok"`). Used once when
   * Gemini fails before its first audio, and for every reconnect after that. Without it a Gemini failure is a drop.
   */
  grokInfo?: () => Promise<LiveSessionInfo>;
  /** One provider connection per (re)open. Default: Gemini for `provider: "gemini"`, else xAI. */
  createTransport?: (info: LiveSessionInfo) => LiveTransport;
  /**
   * Whether the call can take screen frames now: on Gemini with screen share allowed (plan T5). Called on every
   * socket the call opens; false as soon as the call moves to Grok.
   */
  onScreenShare?: (available: boolean) => void;
  /**
   * PAR-16828: on a Gemini socket the voice is a real conversation. Gemini answers by itself with these instructions
   * (the call-start briefing), what the person says is not posted, and only a `post_to_agent` call goes to the agent.
   * A call that moves to Grok goes back to `instructions` and passes every utterance on, as before.
   */
  conversation?: { instructions: string };
  /** Optional live-events feed override for tests; defaults to `ReplyFeed`. */
  feed?: {
    watch(issueId: string | null): void;
    watchAgent?(agentId: string | null): void;
    onComment(cb: (issueId: string) => void): () => void;
    onActivity?(cb: (event: AgentActivityEvent) => void): () => void;
    close(): void;
  };
  /** Live human-readable agent lookup status (e.g. "Checking calendar…"), or null when idle. */
  onActivity?: (label: string | null) => void;
  /** Safe same-origin SPA navigation triggered by `open_in_app` (0.5.0). */
  onNavigate?: (path: string) => void;
  /** Called when the person ends the call hands-free via a stop phrase (0.5.0). */
  onAutoClose?: () => void;
}

/** How a socket was opened: a new session, a resume with the last handle, or plan B after a failed resume. */
type OpenMode = "fresh" | "resume" | "planB";

/** Where a Gemini call moves at the next turn boundary: a renewed (or the same) token, or Grok. */
interface PendingSwitch {
  /** Null: Grok, through `grokInfo`. */
  info: LiveSessionInfo | null;
  note: string | null;
}

interface Turn {
  itemId: string;
  text: string;
}

interface Watched {
  ref: string;
  lastSeenId: string | null;
  lastSeenAt: string;
}

/** Agent comments are markdown; the voice gets plain whole sentences, never a cut-off list. */
export function speakable(body: string | null | undefined, max = 800): string {
  const t = (body ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/^\s{0,3}#{1,6}\s*/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*(?:[-*+•]|\d+[.)])\s+/gm, "")
    .replace(/^\s*\|?[-:| ]{3,}\|?\s*$/gm, " ")
    .replace(/[*_~]{1,3}([^*_~\n]+)[*_~]{1,3}/g, "$1")
    .replace(/\|/g, ", ")
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => (/[.!?:;]$/.test(l) ? l : `${l}.`))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return `${end > max / 3 ? cut.slice(0, end + 1) : cut.replace(/\s\S*$/, "")} The rest is on the task.`;
}

/** Hang up after this much silence on both sides, so a pocketed phone does not run up a bill. */
const IDLE_HANGUP_MS = 4 * 60 * 1000;
/** Earlier turns replayed into a new session after a drop. */
const REPLAY_TURNS = 20;
/** A connection that lived this long counts as healthy, so its next drop gets a fresh automatic attempt. */
const STABLE_MS = 10_000;
/** How often the call so far is written to the task document. */
const AUTOSAVE_MS = 30_000;
const SEND_DELAY_MS = 1_200;
const WORKING_NOTICE_MS = 40_000;
const SEND_ATTEMPTS = 3;
/** Findings budget passed into Gemini Live `[Update]` turns (fuller than 800 so findings are spoken aloud cleanly). */
const CONVERSATION_UPDATE_CHARS = 2_400;
/** Minimum gap between quiet `[Activity]` context pushes into Gemini Live. */
const ACTIVITY_CONTEXT_MIN_MS = 8_000;
/** Re-reads after a live comment event if Postgres commit visibility lags slightly behind the WS broadcast. */
const FEED_REFETCH_MS = [1_000, 3_000] as const;
/** Grace period after a hands-free stop phrase so Gemini can finish saying goodbye before closing. */
const STOP_PHRASE_CLOSE_MS = 2_500;

const STOP_PHRASES = new Set([
  "goodbye",
  "bye",
  "bye bye",
  "end call",
  "end the call",
  "hang up",
  "stop voice",
  "stop call",
  "stop listening",
]);

/** Strict whole-utterance match (mirrors Hermes Voice Mode stop_phrases): never fires mid-sentence. */
export function isStopPhrase(text: string): boolean {
  const normalized = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return STOP_PHRASES.has(normalized);
}

const APP_VIEW_ROUTES: Record<string, string> = {
  dashboard: "dashboard",
  inbox: "inbox",
  tasks: "issues",
  issues: "issues",
  agents: "agents",
  projects: "projects",
  goals: "goals",
  costs: "costs",
};

/** Company URL prefix from the current pathname (e.g. `/PAR/chats/pib` -> `PAR`). */
export function companyPrefixFromPath(pathname: string): string | null {
  const m = /^\/([A-Za-z][A-Za-z0-9_-]{0,15})(?:\/|$)/.exec(pathname);
  return m ? m[1]! : null;
}

/**
 * Strictly validates an `open_in_app` navigation target into a safe same-origin Paperclip path.
 * Never returns external URLs, protocol schemes, double-slash paths, or traversal segments.
 */
export function resolveAppNavigation(rawTarget: string, companyPrefix: string | null): string | null {
  const target = rawTarget.trim();
  if (!target || target.length > 120) return null;
  if (/^[a-z]+:/i.test(target) && !/^chat:/i.test(target)) return null;
  if (target.includes("..") || target.includes("?") || target.includes("#") || target.includes("\\")) return null;

  // Task identifier, e.g. "PAR-16648" -> "/PAR/issues/PAR-16648"
  const taskMatch = /^([A-Za-z][A-Za-z0-9]{0,9})-(\d{1,8})$/.exec(target);
  if (taskMatch) {
    const prefix = taskMatch[1]!.toUpperCase();
    return `/${prefix}/issues/${prefix}-${taskMatch[2]}`;
  }

  // Chat target, e.g. "chat:marcus" -> "/PAR/chats/marcus"
  const chatMatch = /^chat:([A-Za-z0-9._-]{1,64})$/i.exec(target);
  if (chatMatch && companyPrefix) {
    return `/${companyPrefix}/chats/${encodeURIComponent(chatMatch[1]!.toLowerCase())}`;
  }

  // Named workspace view, e.g. "inbox", "dashboard", "tasks"
  const mappedView = APP_VIEW_ROUTES[target.toLowerCase()];
  if (mappedView && companyPrefix) {
    return `/${companyPrefix}/${mappedView}`;
  }

  // Explicit relative Paperclip path, e.g. "/PAR/issues/PAR-16648"
  if (target.startsWith("/") && !target.startsWith("//") && /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9._-]+)*$/.test(target)) {
    return target;
  }

  return null;
}

/** The token still has a moment left (no `expiresAt`: assume it does). */
function tokenLive(info: LiveSessionInfo): boolean {
  return !info.expiresAt || info.expiresAt * 1000 - Date.now() > 2_000;
}

export class LiveSession {
  private transport: LiveTransport | null = null;
  private mic: MicCapture | null = null;
  private player: Player;
  private chat: AgentChat;
  private fellBackSaid = false;
  private transcript: TranscriptEntry[] = [];
  private state: LiveState = "connecting";
  /** Finished utterances not yet sent to the agent. */
  private turns: Turn[] = [];
  private sendTimer: number | null = null;
  /** Agent Chat issues this call posted to: their replies are spoken, but the recap is not posted there. */
  private chatIssues = new Set<string>();
  /** When the oldest unanswered send went out; null when the agent has replied since. */
  private awaitingSince: number | null = null;
  private workingSaid = false;
  private responseActive = false;
  private queuedUpdates: string[] = [];
  private heldNoted = false;
  private lastTarget: ChatTarget | null = null;
  private watched = new Map<string, Watched>();
  private pollTimer: number | null = null;
  private autosaveTimer: number | null = null;
  /** Lines changed since the last autosave started. */
  private unsaved = false;
  private idleTimer: number | null = null;
  private voiceLevel = 0;
  private closed = false;
  private readonly startedAt = Date.now();
  private readonly fullLog = new Map<string, LogEntry>();
  private ended = false;
  private info: LiveSessionInfo;
  /** The socket dropped and nothing has replaced it yet. */
  private dropped = false;
  private reconnecting = false;
  /** The automatic attempt of this outage was used; only Retry (or a healthy connection) re-arms it. */
  private autoTried = false;
  private droppedHidden = false;
  private replayOnOpen = false;
  private connectedAt = 0;
  private voiceRetried = false;
  /** One row per spoken turn: when the person stopped and how long the first audio took. */
  private readonly liveTurns: LiveTurnRow[] = [];
  /** The latest turn that has no audio yet. */
  private pendingTurn: LiveTurnRow | null = null;
  /** The call runs on Grok from here on: no Gemini retry in this call. */
  private geminiOff = false;
  /** Gemini audio has played in this call: a later failure is a drop, not a pre-audio fallback. */
  private geminiHeard = false;
  private setupTimer: number | null = null;
  private readonly fallbackNoted = new Set<string>();
  /** The latest Gemini resume handle. Memory only: never logged, stored, put in the transcript or sent to the worker. */
  private lastHandle: string | null = null;
  private openMode: OpenMode = "fresh";
  /** The resume comes after a drop (the transcript says so), not a planned switch. */
  private announceResume = false;
  /** Plan B (a fresh Gemini session with the replay) was used after a failed resume; the next failure goes to Grok. */
  private planBTried = false;
  private renewTimer: number | null = null;
  private switchTimer: number | null = null;
  private switchDeadline = Infinity;
  private renewing: Promise<void> | null = null;
  private pendingSwitch: PendingSwitch | null = null;
  /** The person is talking (speech started, not stopped): not a turn boundary. */
  private userSpeaking = false;
  /** Last value given to `onScreenShare` (null: not told yet). */
  private screenAvailable: boolean | null = null;
  /** Engines that spoke in this call, in order (the transcript stamp). */
  private readonly engines: string[] = [];
  /** `post_to_agent` calls answered in this call. */
  private handOffs = 0;
  private handOffTexts: string[] = [];
  private readonly feed: NonNullable<LiveSessionOptions["feed"]>;
  private unsubComment: (() => void) | null = null;
  private unsubActivity: (() => void) | null = null;
  private readonly seenReplies = new Set<string>();
  private polling: Promise<number> | null = null;
  private pollAgain = false;
  private readonly refetchTimers = new Set<number>();
  private lastActivityLabel: string | null = null;
  private lastActivitySentAt = 0;
  private pendingAutoClose = false;
  private autoCloseTimer: number | null = null;

  constructor(private readonly opts: LiveSessionOptions) {
    this.info = opts.info;
    this.player = new Player(opts.audioContext);
    pruneBuffers();
    this.player.onLevel = (lvl) => {
      this.voiceLevel = lvl;
      if (lvl === 0 && this.state === "speaking" && !this.responseActive) this.setState("listening");
      if (lvl === 0) this.maybeSwitch();
    };
    this.chat = new AgentChat({ api: opts.api, companyId: opts.companyId, agentRef: opts.agentRef ?? null, context: opts.context });
    this.feed = opts.feed ?? new ReplyFeed({ companyId: opts.companyId });
  }

  get muted(): boolean {
    return this.mic?.muted ?? false;
  }

  setMuted(muted: boolean): void {
    if (this.mic) this.mic.muted = muted;
  }

  /** One JPEG frame of the shared screen (base64). Sent only on an open Gemini socket that allows it; true if sent. */
  sendScreenFrame(jpegBase64: string): boolean {
    if (this.closed || this.geminiOff || this.info.provider !== "gemini" || this.info.screenShare !== true) return false;
    const transport = this.transport;
    if (transport?.state !== "open" || !transport.sendVideo) return false;
    transport.sendVideo(jpegBase64);
    return true;
  }

  private setScreenAvailable(available: boolean): void {
    if (available === this.screenAvailable) return;
    this.screenAvailable = available;
    this.opts.onScreenShare?.(available);
  }

  async start(): Promise<void> {
    // Mic and socket start together; frames before `open` are dropped, which is fine
    // because the first thing that happens is the voice greeting.
    this.mic = this.makeMic();
    const micReady = this.mic.start();
    this.openSocket(this.info);
    this.unsubComment = this.feed.onComment((issueId) => this.onFeedComment(issueId));
    this.unsubActivity = this.feed.onActivity?.((evt) => this.onFeedActivity(evt)) ?? null;
    // Warm the chat issue so the first turn goes out at once; a failure is retried on that send.
    for (const note of this.opts.context.notes) this.addNote(note);
    void this.chat.begin().then((target) => {
      this.announceTarget(target);
      this.feed.watchAgent?.(target.agentId);
      if (target.kind !== "task") void this.chat.startCall(target);
    }, () => undefined);
    if (this.opts.refreshInfo) document.addEventListener("visibilitychange", this.onVisibility);

    try {
      await micReady;
    } catch {
      this.fail("Microphone access was blocked. Allow the mic for this site and try again.");
      return;
    }
    if (this.closed) return;
    this.pollTimer = window.setInterval(() => void this.pollReplies(), this.opts.replyPollMs ?? 10_000);
    if (this.opts.onAutosave) {
      this.autosaveTimer = window.setInterval(() => this.autosave(), this.opts.autosaveMs ?? AUTOSAVE_MS);
    }
    this.bumpIdle();
  }

  /** Document only, and only when something was said since the last one; a failure is left for the final save. */
  private autosave(): void {
    if (this.closed || !this.unsaved) return;
    this.unsaved = false;
    const call: CallRecord = { entries: [...this.fullLog.values()].map((e) => ({ ...e })), startedAt: this.startedAt, endedAt: Date.now(), ...this.turnRows() };
    try {
      void Promise.resolve(this.opts.onAutosave?.(call)).catch(() => {
        this.unsaved = true;
      });
    } catch {
      this.unsaved = true;
    }
  }

  private makeMic(): MicCapture {
    return new MicCapture(this.opts.audioContext, (pcm, lvl) => {
      this.opts.onLevel(lvl, this.voiceLevel);
      if (lvl > 0.08) this.bumpIdle();
      if (this.transport?.state === "open") this.transport.sendAudio(pcm);
    });
  }

  private turnRows(): { liveTurns?: LiveTurnRow[]; liveEngine?: string; handOffs?: number } {
    return {
      ...(this.liveTurns.length > 0 ? { liveTurns: this.liveTurns.map((t) => ({ ...t })) } : {}),
      ...(this.engines.length > 0 ? { liveEngine: this.engines.join(", then ") } : {}),
      ...(this.handOffs > 0 ? { handOffs: this.handOffs, handOffTexts: [...this.handOffTexts] } : {}),
    };
  }

  /** The current socket is the Gemini conversation (not the pass-everything-on voice). */
  private conversing(): boolean {
    return !!this.opts.conversation && this.info.provider === "gemini" && !this.geminiOff;
  }

  /**
   * Handles locked Gemini Live tools:
   * - `post_to_agent` (PAR-16828): answered at once so Gemini keeps talking; posts in background.
   * - `open_in_app` (0.5.0): navigates Paperclip to a safe same-origin task/chat/view above the waveform bar.
   */
  private onToolCall(transport: LiveTransport, call: LiveToolCall): void {
    const answer = (response: Record<string, unknown>) => transport.sendToolResponse?.(call.id, call.name, response);
    if (call.name === GEMINI_OPEN_IN_APP) {
      const raw = typeof call.args.target === "string" ? call.args.target.trim() : "";
      const prefix =
        (typeof window !== "undefined" ? companyPrefixFromPath(window.location.pathname) : null) ??
        (this.lastTarget?.ref ? /^([A-Za-z][A-Za-z0-9]{0,9})-\d+$/.exec(this.lastTarget.ref)?.[1]?.toUpperCase() ?? null : null);
      const path = resolveAppNavigation(raw, prefix);
      if (!path) {
        answer({ error: "Invalid screen target. Use a task id like PAR-123, chat:<agent>, or inbox/dashboard/tasks." });
        return;
      }
      try {
        this.opts.onNavigate?.(path);
      } catch {
        answer({ error: "Could not open that screen right now." });
        return;
      }
      this.addNote(`Opened ${path} on screen.`);
      answer({ result: `Opened ${path} on screen for the person.` });
      return;
    }
    if (call.name !== GEMINI_POST_TO_AGENT) {
      answer({ error: "Unknown function." });
      return;
    }
    const text = typeof call.args.text === "string" ? call.args.text.trim() : "";
    if (!text) {
      answer({ error: "Nothing to pass on: ask what they want done." });
      return;
    }
    this.handOffs += 1;
    this.handOffTexts.push(text);
    this.setActivity("Looking that up…", false);
    answer({
      result: "Lookup started in the background. Speak naturally in first person while checking; your findings will arrive as an [Update].",
    });
    void this.sendTurn(text);
  }

  /** Handlers ignore a transport that is no longer `this.transport`, so a replaced one cannot end the call. */
  private openSocket(info: LiveSessionInfo, mode: OpenMode = "fresh"): void {
    this.noteFallback(info);
    const gemini = info.provider === "gemini" && !this.geminiOff;
    this.setScreenAvailable(gemini && info.screenShare === true);
    this.openMode = gemini ? mode : "fresh";
    const make = this.opts.createTransport ?? ((i: LiveSessionInfo) => (i.provider === "gemini" ? new GeminiLiveTransport() : new XaiLiveTransport()));
    const transport = make(info);
    this.transport = transport;
    this.dropped = false;
    this.clearSetupTimer();
    const live = (): boolean => transport === this.transport && !this.closed;
    let opened = false;
    let ready = false;
    /** Gemini has not spoken yet in this call, and Grok is there to take over. */
    const preAudio = (): boolean => gemini && !this.geminiHeard && !this.geminiOff && !!this.opts.grokInfo;
    /** A resume or plan B socket that never got `setupComplete`: the next step of the plan, not a drop. */
    const setupFailed = (): boolean => {
      if (!gemini || ready || this.openMode === "fresh") return false;
      if (this.openMode === "resume") void this.resumeFailed();
      else void this.toGrok(RESUME_FAILED_NOTE, null, true);
      return true;
    };
    if (gemini) {
      this.setupTimer = window.setTimeout(() => {
        this.setupTimer = null;
        if (!live() || ready) return;
        if (preAudio()) void this.fallBackToGrok("did not answer in time");
        else setupFailed();
      }, GEMINI_SETUP_TIMEOUT_MS);
    }
    const events: LiveTransportEvents = {
      open: () => {
        if (transport !== this.transport) return;
        opened = true;
        this.connectedAt = Date.now();
        this.reconnecting = false;
        this.configure();
      },
      ready: () => {
        if (transport !== this.transport) return;
        ready = true;
        this.clearSetupTimer();
        if (!gemini) return;
        this.scheduleRenewal();
        // Nothing is said after a resume, so replies that came in while the socket was down go out now.
        if (this.openMode === "resume" && this.queuedUpdates.length > 0 && !this.player.playing) this.deliverUpdates();
      },
      fault: () => {
        if (!live()) return;
        this.keepHandle();
        if (preAudio()) void this.fallBackToGrok(opened ? "dropped before it spoke" : "could not connect");
        else if (setupFailed()) return;
        else if (gemini && this.pendingSwitch && !this.reconnecting) this.switchNow();
        else this.onDrop("The voice connection dropped.");
      },
      close: (e) => {
        console.warn("[pib-voice] socket closed", { code: e.code, reason: e.reason, wasClean: e.wasClean, ending: this.closed });
        if (!live()) return;
        this.keepHandle();
        if (preAudio()) {
          const why = e.reason ? `${e.code}: ${clip(e.reason, 80)}` : String(e.code);
          void this.fallBackToGrok(
            !opened ? "could not connect" : !ready ? (e.code === 1000 ? "closed before the session was set up" : `refused the session setup (${why})`) : "closed before it spoke",
          );
          return;
        }
        if (setupFailed()) return;
        // The slice cut (Google closes at `expireTime` without a `goAway`) before the switch: switch at once.
        if (gemini && this.pendingSwitch && !this.reconnecting) {
          this.switchNow();
          return;
        }
        this.onDrop(e.code === 1008 || e.code === 4001 ? "The voice pass expired or was refused." : "The voice connection closed.");
      },
      audio: (pcm, sampleRate) => {
        if (!live()) return;
        if (gemini) this.geminiHeard = true;
        const engine = engineLabel(info, gemini);
        if (this.engines[this.engines.length - 1] !== engine) this.engines.push(engine);
        this.player.enqueue(pcm, sampleRate);
        this.markFirstAudio();
        this.setState("speaking");
        this.bumpIdle();
      },
      speechStarted: () => {
        if (!live()) return;
        // Barge-in: the person talks over the voice, so it stops at once.
        this.userSpeaking = true;
        this.player.flush();
        this.setState("listening");
        this.bumpIdle();
        // They are still talking: hold what they said so far and send it with the rest.
        if (this.sendTimer !== null) window.clearTimeout(this.sendTimer);
        this.sendTimer = null;
      },
      interrupted: () => {
        if (live()) this.player.flush();
      },
      speechStopped: () => {
        if (!live()) return;
        this.userSpeaking = false;
        this.markSpeechEnd();
        this.setState("thinking");
        // Noise can start speech without a transcript; held words still go out once it is quiet again.
        if (this.turns.length > 0 && this.sendTimer === null) {
          this.sendTimer = window.setTimeout(() => this.flushTurns(), 3 * (this.opts.sendDelayMs ?? SEND_DELAY_MS));
        }
      },
      transcriptIn: (itemId, text, final) => {
        if (!live()) return;
        if (text.trim()) this.upsert(itemId, "you", text, final);
        if (final && text.trim() && isStopPhrase(text)) {
          this.armAutoClose();
          return;
        }
        // In the conversation Gemini answers itself; only `post_to_agent` reaches the agent.
        if (final && text.trim() && !(gemini && this.opts.conversation)) this.queueTurn(itemId, text.trim());
      },
      transcriptOut: (id, text, final) => {
        if (live()) this.upsert(id, "voice", text, final);
      },
      busy: () => {
        if (!live()) return;
        this.responseActive = true;
        this.setState("thinking");
      },
      idle: () => {
        if (!live()) return;
        this.responseActive = false;
        void this.afterResponse();
      },
      error: (text, code) => {
        if (live()) this.onProviderError(text, code);
      },
      toolCall: (call) => {
        if (live()) this.onToolCall(transport, call);
      },
      goAway: (timeLeftMs) => {
        if (!live() || !gemini) return;
        // Google will close this socket: resume (same token while it lasts) at the next turn boundary, or just before.
        if (!this.pendingSwitch && !this.renewing) this.pendingSwitch = { info: this.info, note: null };
        this.setSwitchDeadline(Math.max(0, (timeLeftMs ?? 5_000) - 1_000));
        this.maybeSwitch();
      },
    };
    transport.open(info, events);
  }

  private clearSetupTimer(): void {
    if (this.setupTimer !== null) window.clearTimeout(this.setupTimer);
    this.setupTimer = null;
  }

  /** The worker gave Grok for a call that asked for Gemini: say why once, and stay on Grok for this call. */
  private noteFallback(info: LiveSessionInfo): void {
    if (info.provider === "gemini") return;
    const reason = info.fallbackReason;
    if (!reason) return;
    this.geminiOff = true;
    if (this.fallbackNoted.has(reason)) return;
    this.fallbackNoted.add(reason);
    // A call that already ran on Gemini continues on Grok (slice renewal refused); one that did not, starts there.
    const notes = this.geminiHeard ? SWITCH_NOTES : FALLBACK_NOTES;
    this.addNote(notes[reason] ?? `Gemini Live is not available (${clip(String(reason), 40)}); this call ${this.geminiHeard ? "continues" : "runs"} on Grok.`);
  }

  /**
   * Gemini failed before its first audio (socket refused, setup refused, closed before `setupComplete`, no answer):
   * restart the same call on Grok once, with a note. Gemini is not tried again in this call. The slice stays counted.
   */
  private async fallBackToGrok(why: string): Promise<void> {
    await this.toGrok(`Gemini Live ${why}; restarted this call on Grok.`, null, false);
  }

  /**
   * Moves the call to Grok for good: `info` when the worker already gave Grok (a refused renewal), else `grokInfo`.
   * `replay` puts the last turns in front of Grok (mid-call); a note says why unless `noteFallback` will.
   */
  private async toGrok(note: string | null, info: LiveSessionInfo | null, replay: boolean): Promise<void> {
    const grok = this.opts.grokInfo;
    if (this.closed || this.geminiOff || (!info && !grok)) return;
    this.geminiOff = true;
    this.setScreenAvailable(false);
    this.clearSetupTimer();
    this.clearRenewal();
    const old = this.transport;
    this.transport = null;
    old?.close();
    this.connectedAt = 0;
    this.responseActive = false;
    this.userSpeaking = false;
    this.player.flush();
    if (note) this.addNote(note);
    this.setState(replay ? "reconnecting" : "connecting");
    try {
      const next = info ?? (await grok!());
      if (this.closed) return;
      this.info = next;
      this.replayOnOpen = replay;
      this.openSocket(next);
    } catch (err) {
      if (this.closed) return;
      // Retry (or the page coming back) tries Grok again through `reconnect`.
      this.reconnecting = false;
      this.dropped = true;
      this.setState("disconnected");
      this.opts.onError(errorMessage(err) ? `Could not start Grok: ${errorText(err)}` : "Could not start Grok.");
    }
  }

  /** Grok info the worker gave for a Gemini call: its reason goes in the note (through `noteFallback`). */
  private grokNote(info: LiveSessionInfo): string | null {
    return info.fallbackReason ? null : "Gemini Live is no longer the voice engine; continuing on Grok.";
  }

  /** Reads the handle off the current socket before it is replaced. */
  private keepHandle(): void {
    const handle = this.transport?.resumeHandle;
    if (handle) this.lastHandle = handle;
  }

  /** A Gemini call that can pick its session up again with the last handle. */
  private canResume(): boolean {
    return !this.geminiOff && this.info.provider === "gemini" && this.lastHandle !== null;
  }

  /** The slice timer: `live-session` at `expireTime` -30 s (plan A renewal; T0 check 7). */
  private scheduleRenewal(): void {
    if (this.renewTimer !== null) window.clearTimeout(this.renewTimer);
    this.renewTimer = null;
    const expiresAt = this.info.expiresAt;
    if (!expiresAt || !this.opts.refreshInfo || this.geminiOff || this.info.provider !== "gemini") return;
    const wait = Math.max(0, expiresAt * 1000 - GEMINI_RENEW_LEAD_MS - Date.now());
    this.renewTimer = window.setTimeout(() => {
      this.renewTimer = null;
      void this.renew(true);
    }, wait);
  }

  /**
   * Asks the worker for the next slice. Gemini: switch to the new token with the last handle at the next turn
   * boundary, no later than `expireTime` -10 s. Grok (budget used up, state error, mint failure): the same switch
   * goes to Grok with the replay. `withDeadline` false: the socket is already gone, the caller switches at once.
   */
  private renew(withDeadline: boolean): Promise<void> {
    const refresh = this.opts.refreshInfo;
    if (this.renewing) return this.renewing;
    // A renewed token (or Grok) is already waiting; a `goAway` on the current token can still be renewed.
    if (this.closed || this.geminiOff || !refresh || (this.pendingSwitch && this.pendingSwitch.info !== this.info)) return Promise.resolve();
    const expiresAt = (this.info.expiresAt ?? 0) * 1000;
    const run = (async () => {
      let next: LiveSessionInfo | null = null;
      try {
        // No arguments from here: the resume handle can never reach the worker.
        next = await refresh();
      } catch {
        next = null;
      }
      if (this.closed || this.geminiOff) return;
      const note = !next ? SWITCH_NOTES.mint_failed : next.provider === "gemini" ? null : this.grokNote(next);
      this.pendingSwitch = { info: next, note };
      if (withDeadline) this.setSwitchDeadline(Math.max(0, expiresAt - GEMINI_SWITCH_DEADLINE_MS - Date.now()));
      this.maybeSwitch();
    })().finally(() => {
      this.renewing = null;
    });
    this.renewing = run;
    return run;
  }

  /** Keeps the earliest forced-switch time. */
  private setSwitchDeadline(inMs: number): void {
    const at = Date.now() + inMs;
    if (this.switchTimer !== null && at >= this.switchDeadline) return;
    if (this.switchTimer !== null) window.clearTimeout(this.switchTimer);
    this.switchDeadline = at;
    this.switchTimer = window.setTimeout(() => {
      this.switchTimer = null;
      this.switchDeadline = Infinity;
      // While a reconnect runs it takes the pending switch itself.
      if (!this.reconnecting && !this.dropped) this.switchNow();
    }, inMs);
  }

  private clearRenewal(): void {
    if (this.renewTimer !== null) window.clearTimeout(this.renewTimer);
    if (this.switchTimer !== null) window.clearTimeout(this.switchTimer);
    this.renewTimer = null;
    this.switchTimer = null;
    this.switchDeadline = Infinity;
    this.pendingSwitch = null;
  }

  /** IDLE, nothing playing, nobody talking, and the socket up. */
  private maybeSwitch(): void {
    if (!this.pendingSwitch || this.closed || this.reconnecting || this.dropped) return;
    if (this.state !== "listening" || this.userSpeaking || this.responseActive || this.player.playing) return;
    if (this.transport?.state !== "open") return;
    this.switchNow();
  }

  /** Leaves the current socket for the pending target: the same session on a new (or the same) token, or Grok. */
  private switchNow(): void {
    const target = this.pendingSwitch;
    if (!target || this.closed) return;
    this.keepHandle();
    this.clearRenewal();
    if (target.info?.provider !== "gemini") {
      void this.toGrok(target.note, target.info, true);
      return;
    }
    const old = this.transport;
    this.transport = null;
    old?.close();
    this.responseActive = false;
    this.userSpeaking = false;
    this.info = target.info;
    if (this.lastHandle) {
      this.openSocket(target.info, "resume");
    } else {
      // No handle yet (should not happen after setup): a fresh session with the replay.
      this.replayOnOpen = true;
      this.openSocket(target.info, "planB");
    }
  }

  /**
   * A resume was refused (closed or no `setupComplete`): plan B once per call, a new `live-session` and a fresh
   * session with the last 20 turns replayed. Plan B used up, or the worker gives Grok: Grok with the replay.
   */
  private async resumeFailed(): Promise<void> {
    const refresh = this.opts.refreshInfo;
    this.clearSetupTimer();
    const old = this.transport;
    this.transport = null;
    old?.close();
    this.clearRenewal();
    this.responseActive = false;
    if (this.closed) return;
    if (this.planBTried || !refresh) {
      await this.toGrok(RESUME_FAILED_NOTE, null, true);
      return;
    }
    this.planBTried = true;
    this.setState("reconnecting");
    let info: LiveSessionInfo;
    try {
      info = await refresh();
    } catch {
      if (!this.closed) await this.toGrok(RESUME_FAILED_NOTE, null, true);
      return;
    }
    if (this.closed) return;
    if (info.provider !== "gemini") {
      await this.toGrok(this.grokNote(info), info, true);
      return;
    }
    this.info = info;
    // A fresh session: the old handle belongs to the session that could not be resumed.
    this.lastHandle = null;
    this.replayOnOpen = true;
    this.openSocket(info, "planB");
  }

  /** The person stopped talking: a turn opens (or the unanswered one is moved to this end). */
  private markSpeechEnd(): void {
    const now = Date.now();
    if (this.pendingTurn) {
      this.pendingTurn.endAt = now;
      return;
    }
    const row: LiveTurnRow = { n: this.liveTurns.length + 1, endAt: now, firstAudioMs: null };
    this.liveTurns.push(row);
    this.pendingTurn = row;
  }

  /** First audio chunk after the end of speech: closes the turn. Greetings and later updates have no open turn. */
  private markFirstAudio(): void {
    if (!this.pendingTurn) return;
    this.pendingTurn.firstAudioMs = Math.max(0, Date.now() - this.pendingTurn.endAt);
    this.pendingTurn = null;
  }

  /**
   * The socket is gone while the call is still wanted: a screen lock, a network blip or the provider's own
   * session limit. One automatic attempt while the page is visible (or when it becomes visible again), then
   * the Retry button. No backoff loop: timers do not run while a phone is locked.
   */
  private onDrop(message: string): void {
    if (this.closed || this.dropped) return;
    if (!this.opts.refreshInfo) {
      this.fail(`${message} Try again.`);
      return;
    }
    this.keepHandle();
    this.dropped = true;
    this.reconnecting = false;
    this.userSpeaking = false;
    if (this.connectedAt > 0 && Date.now() - this.connectedAt > STABLE_MS) this.autoTried = false;
    this.connectedAt = 0;
    this.droppedHidden = this.droppedHidden || document.visibilityState === "hidden";
    this.responseActive = false;
    this.player.flush();
    this.transport?.close();
    this.setState("disconnected");
    this.opts.onError(message);
    this.bumpIdle();
    if (document.visibilityState === "visible" && !this.autoTried) void this.reconnect(true);
  }

  private readonly onVisibility = (): void => {
    if (this.closed || document.visibilityState !== "visible") return;
    void this.opts.audioContext.resume?.()?.catch?.(() => undefined);
    if (!this.dropped) {
      // A frozen page can miss the close event: a socket that is not open is a drop.
      const ready = this.transport?.state;
      if (!this.reconnecting && ready === "closed") {
        this.droppedHidden = true;
        this.onDrop("The voice connection closed.");
      }
      return;
    }
    if (this.state === "disconnected" && !this.autoTried) void this.reconnect(true);
  };

  /** The Retry button. */
  retry(): void {
    if (this.state === "disconnected") void this.reconnect(false);
  }

  private async reconnect(auto: boolean): Promise<void> {
    const refresh = this.opts.refreshInfo;
    if (this.closed || this.reconnecting || !refresh) return;
    this.reconnecting = true;
    if (auto) this.autoTried = true;
    this.setState("reconnecting");
    try {
      const resume = this.canResume();
      if (resume) {
        // Plan A: the same session with the last handle, on the current token while it lasts (also past
        // `newSessionExpireTime`, T0 check 6), else on the renewed one (a renewal in flight is awaited, not repeated).
        if ((!this.pendingSwitch || this.pendingSwitch.info === this.info) && !tokenLive(this.info)) await this.renew(false);
        if (this.closed) return;
      }
      const info = resume ? this.info : await (this.geminiOff && this.opts.grokInfo ? this.opts.grokInfo : refresh)();
      if (this.closed) return;
      if (this.droppedHidden) {
        // A locked phone can leave the mic track ended; start it again now that the page is back.
        const muted = this.mic?.muted ?? false;
        this.mic?.stop();
        this.mic = this.makeMic();
        this.mic.muted = muted;
        await this.mic.start();
        if (this.closed) return;
        this.droppedHidden = false;
      }
      if (resume) {
        this.dropped = false;
        this.announceResume = true;
        if (this.pendingSwitch) {
          this.reconnecting = false;
          this.switchNow();
        } else {
          this.openSocket(this.info, "resume");
        }
        return;
      }
      // A voice the socket refused stays replaced after a reconnect.
      this.info = this.voiceRetried && info.companyVoice ? { ...info, voice: info.companyVoice } : info;
      this.replayOnOpen = true;
      this.openSocket(info);
    } catch (err) {
      this.reconnecting = false;
      if (this.closed) return;
      this.setState("disconnected");
      this.opts.onError(errorMessage(err) ? `Could not reconnect: ${errorText(err)}` : "Could not reconnect.");
    }
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.opts.wakeLock?.release();
    if (this.pollTimer !== null) window.clearInterval(this.pollTimer);
    if (this.idleTimer !== null) window.clearTimeout(this.idleTimer);
    this.clearAutoClose();
    this.clearRefetchTimers();
    this.unsubComment?.();
    this.unsubActivity?.();
    this.feed.close();
    this.setActivity(null, false);
    this.clearSetupTimer();
    this.clearRenewal();
    this.flushTurns();
    this.noteUnheardReplies();
    this.mic?.stop();
    this.player.flush();
    this.transport?.close(1000, "done");
    void this.opts.audioContext.close().catch(() => undefined);
    this.setState("ended");
    this.finish();
  }

  /** A reply the call never spoke stays on the task; say so in the transcript. */
  private noteUnheardReplies(): void {
    if (this.awaitingSince !== null || this.queuedUpdates.some((u) => u.startsWith("[Update]"))) {
      this.addNote("Call ended before the agent's reply was spoken. It will be offered to play when you open the call again.");
      const items = [...this.watched].map(([issueId, w]) => ({
        issueId,
        ref: w.ref,
        agentId: this.lastTarget?.agentId ?? null,
        agentName: this.lastTarget?.agentName ?? "The agent",
        since: w.lastSeenAt,
      }));
      try {
        this.opts.onUnheard?.(items);
      } catch {
        // Keeping the reply for later must never break hanging up.
      }
    }
  }

  /** Hands the whole call to the host once, however the call ended. */
  private finish(): void {
    if (this.ended) return;
    this.ended = true;
    if (this.autosaveTimer !== null) window.clearInterval(this.autosaveTimer);
    // The turns are already in the agent chat; a recap comment there would wake the agent again.
    const targets: SaveTarget[] = [...this.watched]
      .filter(([issueId]) => !this.chatIssues.has(issueId))
      .map(([issueId, w]) => ({ issueId, ref: w.ref }));
    try {
      this.opts.onEnd?.({ entries: [...this.fullLog.values()], startedAt: this.startedAt, endedAt: Date.now(), ...this.turnRows() }, targets);
    } catch {
      // Saving the transcript must never break hanging up.
    }
  }

  private setState(state: LiveState): void {
    if (this.state === state || this.state === "ended" || this.state === "error") return;
    this.state = state;
    this.opts.onState(state);
  }

  private fail(message: string): void {
    if (this.closed) return;
    this.opts.onError(message);
    this.closed = true;
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.opts.wakeLock?.release();
    if (this.pollTimer !== null) window.clearInterval(this.pollTimer);
    if (this.idleTimer !== null) window.clearTimeout(this.idleTimer);
    this.clearAutoClose();
    this.clearRefetchTimers();
    this.unsubComment?.();
    this.unsubActivity?.();
    this.feed.close();
    this.setActivity(null, false);
    this.clearSetupTimer();
    this.clearRenewal();
    this.flushTurns();
    this.noteUnheardReplies();
    this.mic?.stop();
    this.player.flush();
    this.transport?.close();
    this.state = "error";
    this.opts.onState("error");
    this.finish();
  }

  private lastBump = 0;

  /** Called on every audio frame, so it re-arms the timer at most once a second. */
  private bumpIdle(): void {
    if (this.closed) return;
    const now = Date.now();
    if (this.idleTimer !== null && now - this.lastBump < 1000) return;
    this.lastBump = now;
    if (this.idleTimer !== null) window.clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(() => {
      this.addNote("Hung up after four quiet minutes.");
      this.stop();
    }, IDLE_HANGUP_MS);
  }

  private configure(): void {
    const transport = this.transport;
    if (!transport) return;
    const resumeHandle = this.openMode === "resume" ? this.lastHandle : null;
    const instructions = this.conversing() ? this.opts.conversation!.instructions : this.opts.instructions;
    transport.configure({ info: this.info, instructions, ...(resumeHandle ? { resumeHandle } : {}) });
    if (resumeHandle) {
      // The same Gemini session goes on: no greeting and no replay; it already has the conversation.
      this.replayOnOpen = false;
      if (this.announceResume) this.addNote("Reconnected.");
      this.announceResume = false;
      this.setState(this.player.playing ? "speaking" : "listening");
      return;
    }
    const replay = this.replayOnOpen ? this.replayText() : null;
    this.replayOnOpen = false;
    if (replay) {
      // One context message instead of re-created turns: no guessing the provider's assistant item shape.
      transport.sendUpdate(replay);
      this.addNote("Reconnected.");
      transport.respond("The connection dropped and is back. Say in a few words that you are back. Do not repeat earlier answers.");
    } else {
      // Open with a one-line greeting so the person knows it is listening.
      transport.respond("Greet them in one short sentence and ask what they need.");
    }
    this.setState("thinking");
  }

  /** The last turns of this call, from the localStorage copy (falls back to memory when storage is blocked). */
  private replayText(): string | null {
    const stored = readBuffer(this.startedAt)?.entries;
    const entries = stored && stored.length > 0 ? stored : [...this.fullLog.values()];
    const turns = entries.filter((e) => e.who !== "note" && e.text.trim()).slice(-REPLAY_TURNS);
    if (turns.length === 0) return null;
    const lines = turns.map((e) => `${e.who === "you" ? "Person" : "You"}: ${clip(e.text, 600)}`);
    return `[Context] Earlier in this same call, before the connection dropped:\n${lines.join("\n")}`;
  }

  private onProviderError(text: string, code: string): void {
    // Some TTS voice ids are not realtime voices: try the company voice once.
    const fallback = this.info.companyVoice;
    if (!this.voiceRetried && fallback && fallback !== this.info.voice && /voice/i.test(`${text} ${code}`)) {
      this.voiceRetried = true;
      this.info = { ...this.info, voice: fallback };
      this.configure();
      return;
    }
    // Config errors leave the session running on the previous settings; show, do not hang up.
    this.addNote(`Voice service: ${clip(text, 200)}`);
  }

  /** Speaks replies that arrived while the voice was talking; finishes hands-free stop phrases cleanly. */
  private async afterResponse(): Promise<void> {
    if (this.pendingAutoClose) {
      await this.player.idle();
      if (!this.closed) this.finishAutoClose();
      return;
    }
    if (this.queuedUpdates.length > 0) {
      await this.player.idle();
      this.deliverUpdates();
      return;
    }
    if (!this.player.playing) this.setState("listening");
    this.maybeSwitch();
  }

  private armAutoClose(): void {
    if (this.closed || this.pendingAutoClose) return;
    this.pendingAutoClose = true;
    this.addNote("Ending voice chat.");
    this.autoCloseTimer = window.setTimeout(() => {
      this.autoCloseTimer = null;
      if (!this.closed) this.finishAutoClose();
    }, STOP_PHRASE_CLOSE_MS);
  }

  private clearAutoClose(): void {
    this.pendingAutoClose = false;
    if (this.autoCloseTimer !== null) window.clearTimeout(this.autoCloseTimer);
    this.autoCloseTimer = null;
  }

  private finishAutoClose(): void {
    this.clearAutoClose();
    this.stop();
    this.opts.onAutoClose?.();
  }

  /** Code, not the model, sends every finished utterance; a short quiet window joins a sentence split by a pause. */
  private queueTurn(itemId: string, text: string): void {
    if (this.closed) return;
    const existing = this.turns.find((t) => t.itemId === itemId);
    if (existing) existing.text = text;
    else this.turns.push({ itemId, text });
    if (this.sendTimer !== null) window.clearTimeout(this.sendTimer);
    this.sendTimer = window.setTimeout(() => this.flushTurns(), this.opts.sendDelayMs ?? SEND_DELAY_MS);
  }

  /** Sends what is queued as one message. Also runs on hang-up, so the last thing said is never lost. */
  private flushTurns(): void {
    if (this.sendTimer !== null) window.clearTimeout(this.sendTimer);
    this.sendTimer = null;
    const turns = this.turns.splice(0);
    if (turns.length === 0) return;
    void this.sendTurn(turns.map((t) => t.text).join(" "));
  }

  private async sendTurn(text: string): Promise<void> {
    const requestId = newUuid();
    let lastError: unknown = null;
    for (let attempt = 0; attempt < SEND_ATTEMPTS; attempt++) {
      try {
        const { target, note } = await this.chat.post(text, requestId);
        if (note) this.addNote(`${note.charAt(0).toUpperCase()}${note.slice(1)}`);
        this.announceTarget(target);
        this.chatIssues.add(target.issueId);
        this.watch(target.issueId, target.ref);
        if (this.awaitingSince === null) {
          this.awaitingSince = Date.now();
          this.workingSaid = false;
        }
        this.addNote(`Sent to ${target.agentName}.`);
        return;
      } catch (err) {
        lastError = err;
      }
    }
    const reason = errorText(lastError);
    this.addNote(`Not sent: ${reason}`);
    if (this.closed) return;
    this.queuedUpdates.push(`[Status] That last request did not reach the agent (${reason}). Tell the person in one sentence and ask them to say it again.`);
    if (!this.responseActive && !this.player.playing) this.deliverUpdates();
  }

  private watch(issueId: string, ref: string): void {
    if (!this.watched.has(issueId)) {
      this.watched.set(issueId, { ref, lastSeenId: null, lastSeenAt: new Date().toISOString() });
    }
    this.feed.watch(issueId);
  }

  private clearRefetchTimers(): void {
    for (const id of this.refetchTimers) window.clearTimeout(id);
    this.refetchTimers.clear();
  }

  private setActivity(label: string | null, pushContext: boolean): void {
    if (label !== this.lastActivityLabel) {
      this.lastActivityLabel = label;
      this.opts.onActivity?.(label);
    }
    if (!pushContext || !label || !this.conversing() || this.awaitingSince === null) return;
    const now = Date.now();
    if (now - this.lastActivitySentAt < ACTIVITY_CONTEXT_MIN_MS) return;
    if (this.transport?.state !== "open" || !this.transport.sendContext) return;
    this.lastActivitySentAt = now;
    this.transport.sendContext(`[Activity] ${label}`);
  }

  private onFeedActivity(evt: AgentActivityEvent): void {
    if (this.closed) return;
    if (evt.label === null) {
      this.setActivity(null, false);
      // A run just finished: check right away in case the comment landed before the activity.logged event.
      if (this.watched.size > 0) void this.pollReplies();
      return;
    }
    if (this.awaitingSince !== null || this.watched.size > 0) {
      this.setActivity(evt.label, true);
    }
  }

  private onFeedComment(issueId: string): void {
    if (this.closed || !this.watched.has(issueId)) return;
    void (async () => {
      if ((await this.pollReplies()) > 0) return;
      let waited = 0;
      for (const at of FEED_REFETCH_MS) {
        const delay = at - waited;
        waited = at;
        await new Promise<void>((resolve) => {
          const id = window.setTimeout(() => {
            this.refetchTimers.delete(id);
            resolve();
          }, delay);
          this.refetchTimers.add(id);
        });
        if (this.closed || (await this.pollReplies()) > 0) return;
      }
    })();
  }

  /** New agent comments on watched tasks since the last check. */
  private async collectReplies(): Promise<Array<{ ref: string; from: string; text: string }>> {
    const found: Array<{ ref: string; from: string; text: string }> = [];
    const maxChars = this.conversing() ? CONVERSATION_UPDATE_CHARS : 800;
    for (const [issueId, w] of this.watched) {
      const query = w.lastSeenId ? `after=${encodeURIComponent(w.lastSeenId)}&order=asc&limit=10` : "order=desc&limit=10";
      const rows = await this.opts.api.get<Array<{ id: string; body: string; authorAgentId?: string | null; createdAt?: string | null }>>(
        `/issues/${issueId}/comments?${query}`,
      );
      const ordered = w.lastSeenId ? rows : [...rows].reverse();
      for (const row of ordered) {
        if (!row?.id || this.seenReplies.has(row.id)) continue;
        const isNew = w.lastSeenId !== null || (row.createdAt ?? "") > w.lastSeenAt;
        if (isNew && row.authorAgentId) {
          this.seenReplies.add(row.id);
          found.push({ ref: w.ref, from: await this.agentNameFor(row.authorAgentId), text: speakable(row.body, maxChars) });
        }
      }
      const last = ordered[ordered.length - 1];
      if (last) w.lastSeenId = last.id;
    }
    return found;
  }

  private agentNames: Map<string, string> | null = null;

  private async agentNameFor(agentId: string): Promise<string> {
    if (!this.agentNames) {
      const agents = await this.opts.api.get<Array<{ id: string; name: string }>>(`/companies/${this.opts.companyId}/agents`);
      this.agentNames = new Map(agents.map((a) => [a.id, a.name]));
    }
    return this.agentNames.get(agentId) ?? "An agent";
  }

  /** Nothing is speaking and the person is not talking: an update can go out now. */
  private canDeliver(): boolean {
    return !this.responseActive && !this.player.playing && !this.userSpeaking;
  }

  private pollReplies(): Promise<number> {
    if (this.closed || this.watched.size === 0) return Promise.resolve(0);
    if (this.polling) {
      this.pollAgain = true;
      return this.polling;
    }
    const run = (async () => {
      let total = 0;
      do {
        this.pollAgain = false;
        total += await this.pollRepliesOnce();
      } while (this.pollAgain && !this.closed);
      return total;
    })();
    this.polling = run.finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  private async pollRepliesOnce(): Promise<number> {
    if (this.closed || this.watched.size === 0) return 0;
    // Updates held while the person was talking go out at the next quiet tick.
    if (this.queuedUpdates.length > 0 && this.canDeliver()) this.deliverUpdates();
    let replies: Array<{ ref: string; from: string; text: string }>;
    try {
      replies = await this.collectReplies();
    } catch {
      return 0; // A missed poll is retried on the next tick.
    }
    if (replies.length === 0) {
      this.noteStillWorking();
      return 0;
    }
    this.awaitingSince = null;
    this.setActivity(null, false);
    for (const r of replies) {
      this.queuedUpdates.push(
        r.text
          ? `[Update] ${r.from} replied on ${r.ref}: ${r.text}`
          : `[Update] ${r.from} replied on ${r.ref}. The reply is not speakable; tell the person in one sentence that the details are visible on screen.`,
      );
      this.addNote(`${r.from} replied on ${r.ref}.`);
    }
    if (this.canDeliver()) this.deliverUpdates();
    return replies.length;
  }

  /** Long runs: once per wait, the voice says the agent is still on it (the reply is spoken when it lands). */
  private noteStillWorking(): void {
    // The conversation already said it passed the request on, and talks about other things meanwhile.
    if (this.awaitingSince === null || this.workingSaid || this.conversing()) return;
    if (Date.now() - this.awaitingSince < (this.opts.workingNoticeMs ?? WORKING_NOTICE_MS)) return;
    this.workingSaid = true;
    this.queuedUpdates.push("[Status] The agent is still working on it. Say so in a few words; you will tell them when it replies.");
    if (!this.responseActive && !this.player.playing) this.deliverUpdates();
  }

  private deliverUpdates(): void {
    // While the socket is down the queue stays: `send` drops frames, and the greeting after a reconnect
    // ends in `afterResponse`, which delivers what was kept.
    if (this.closed) return;
    if (this.transport?.state !== "open") {
      if (this.queuedUpdates.length > 0 && !this.heldNoted) {
        this.heldNoted = true;
        this.addNote("A reply arrived while the connection was down; it will be spoken when the call reconnects.");
      }
      return;
    }
    this.heldNoted = false;
    const updates = this.queuedUpdates.splice(0);
    if (updates.length === 0) return;
    this.transport.sendUpdate(updates.join("\n\n"));
    this.transport.respond();
  }

  private upsert(id: string, who: TranscriptEntry["who"], text: string, final: boolean): void {
    const existing = this.transcript.find((e) => e.id === id);
    if (existing) {
      existing.text = text;
      existing.final = final || existing.final;
    } else {
      this.transcript.push({ id, who, text, final });
    }
    const logged = this.fullLog.get(id);
    if (logged) logged.text = text;
    else this.fullLog.set(id, { who, text, at: Date.now() });
    this.unsaved = true;
    writeBuffer(this.startedAt, [...this.fullLog.values()]);
    // Keep the panel light on a long call.
    if (this.transcript.length > 60) this.transcript.splice(0, this.transcript.length - 60);
    this.opts.onTranscript([...this.transcript]);
  }

  /** Says once that the call is with the default agent because the asked-for one could not be reached. */
  private announceTarget(target: ChatTarget): void {
    this.lastTarget = target;
    if (!this.closed) this.opts.onTarget?.(target);
    if (!target.fellBack || this.fellBackSaid || this.closed) return;
    this.fellBackSaid = true;
    this.addNote(`Could not reach ${target.fellBack.from}; talking with ${target.agentName} instead.`);
    this.opts.onAgentChange?.({ id: target.agentId, name: target.agentName });
  }

  private addNote(text: string): void {
    this.upsert(`note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, "note", text, true);
  }
}
