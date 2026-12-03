import { MicCapture, Player } from "./audio.js";
import { AgentChat, clip, type ApiClient, type ChatTarget } from "./agent-chat.js";
import { errorMessage, errorText } from "./error-text.js";
import type { CallContext } from "./call-context.js";
import { pruneBuffers, readBuffer, writeBuffer } from "./transcript-buffer.js";
import type { LiveTransport, LiveTransportEvents } from "./live-transport.js";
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

/** Gemini sent `setupComplete` in 0.5-1.1 s in T0; past this the call restarts on Grok. */
export const GEMINI_SETUP_TIMEOUT_MS = 10_000;

export interface LiveSessionInfo {
  /** Absent on an older worker: Grok. */
  provider?: "grok" | "gemini";
  /** Set when the call asked for Gemini and the worker returned Grok instead. */
  fallbackReason?: LiveFallbackReason;
  token: string;
  url: string;
  voice: string;
  language: string;
  keyterms: string[];
  /** The company voice: used once if the realtime socket refuses the agent's own voice id. */
  companyVoice?: string;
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

  constructor(private readonly opts: LiveSessionOptions) {
    this.info = opts.info;
    this.player = new Player(opts.audioContext);
    pruneBuffers();
    this.player.onLevel = (lvl) => {
      this.voiceLevel = lvl;
      if (lvl === 0 && this.state === "speaking" && !this.responseActive) this.setState("listening");
    };
    this.chat = new AgentChat({ api: opts.api, companyId: opts.companyId, agentRef: opts.agentRef ?? null, context: opts.context });
  }

  get muted(): boolean {
    return this.mic?.muted ?? false;
  }

  setMuted(muted: boolean): void {
    if (this.mic) this.mic.muted = muted;
  }

  async start(): Promise<void> {
    // Mic and socket start together; frames before `open` are dropped, which is fine
    // because the first thing that happens is the voice greeting.
    this.mic = this.makeMic();
    const micReady = this.mic.start();
    this.openSocket(this.info);
    // Warm the chat issue so the first turn goes out at once; a failure is retried on that send.
    for (const note of this.opts.context.notes) this.addNote(note);
    void this.chat.begin().then((target) => this.announceTarget(target), () => undefined);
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

  private turnRows(): { liveTurns?: LiveTurnRow[] } {
    return this.liveTurns.length > 0 ? { liveTurns: this.liveTurns.map((t) => ({ ...t })) } : {};
  }

  /** Handlers ignore a transport that is no longer `this.transport`, so a replaced one cannot end the call. */
  private openSocket(info: LiveSessionInfo): void {
    this.noteFallback(info);
    const gemini = info.provider === "gemini" && !this.geminiOff;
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
    if (gemini) {
      this.setupTimer = window.setTimeout(() => {
        this.setupTimer = null;
        if (live() && !ready && preAudio()) void this.fallBackToGrok("did not answer in time");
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
      },
      fault: () => {
        if (!live()) return;
        if (preAudio()) void this.fallBackToGrok(opened ? "dropped before it spoke" : "could not connect");
        else this.onDrop("The voice connection dropped.");
      },
      close: (e) => {
        console.warn("[pib-voice] socket closed", { code: e.code, reason: e.reason, wasClean: e.wasClean, ending: this.closed });
        if (!live()) return;
        if (preAudio()) {
          const why = e.reason ? `${e.code}: ${clip(e.reason, 80)}` : String(e.code);
          void this.fallBackToGrok(
            !opened ? "could not connect" : !ready ? (e.code === 1000 ? "closed before the session was set up" : `refused the session setup (${why})`) : "closed before it spoke",
          );
          return;
        }
        this.onDrop(e.code === 1008 || e.code === 4001 ? "The voice pass expired or was refused." : "The voice connection closed.");
      },
      audio: (pcm, sampleRate) => {
        if (!live()) return;
        if (gemini) this.geminiHeard = true;
        this.player.enqueue(pcm, sampleRate);
        this.markFirstAudio();
        this.setState("speaking");
        this.bumpIdle();
      },
      speechStarted: () => {
        if (!live()) return;
        // Barge-in: the person talks over the voice, so it stops at once.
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
        if (final && text.trim()) this.queueTurn(itemId, text.trim());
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
    this.addNote(FALLBACK_NOTES[reason] ?? `Gemini Live is not available (${clip(String(reason), 40)}); this call runs on Grok.`);
  }

  /**
   * Gemini failed before its first audio (socket refused, setup refused, closed before `setupComplete`, no answer):
   * restart the same call on Grok once, with a note. Gemini is not tried again in this call. The slice stays counted.
   */
  private async fallBackToGrok(why: string): Promise<void> {
    const grok = this.opts.grokInfo;
    if (this.closed || this.geminiOff || !grok) return;
    this.geminiOff = true;
    this.clearSetupTimer();
    const old = this.transport;
    this.transport = null;
    old?.close();
    this.connectedAt = 0;
    this.responseActive = false;
    this.player.flush();
    this.addNote(`Gemini Live ${why}; restarted this call on Grok.`);
    this.setState("connecting");
    try {
      const info = await grok();
      if (this.closed) return;
      this.info = info;
      this.openSocket(info);
    } catch (err) {
      if (this.closed) return;
      // Retry (or the page coming back) tries Grok again through `reconnect`.
      this.dropped = true;
      this.setState("disconnected");
      this.opts.onError(errorMessage(err) ? `Could not start Grok: ${errorText(err)}` : "Could not start Grok.");
    }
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
    this.dropped = true;
    this.reconnecting = false;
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
      const info = await (this.geminiOff && this.opts.grokInfo ? this.opts.grokInfo : refresh)();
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
    this.clearSetupTimer();
    this.flushTurns();
    this.mic?.stop();
    this.player.flush();
    this.transport?.close(1000, "done");
    void this.opts.audioContext.close().catch(() => undefined);
    this.setState("ended");
    this.finish();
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
    this.clearSetupTimer();
    this.flushTurns();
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
    transport.configure({ info: this.info, instructions: this.opts.instructions });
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

  /** Speaks replies that arrived while the voice was talking. */
  private async afterResponse(): Promise<void> {
    if (this.queuedUpdates.length > 0) {
      await this.player.idle();
      this.deliverUpdates();
      return;
    }
    if (!this.player.playing) this.setState("listening");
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
    if (this.watched.has(issueId)) return;
    this.watched.set(issueId, { ref, lastSeenId: null, lastSeenAt: new Date().toISOString() });
  }

  /** New agent comments on watched tasks since the last check. */
  private async collectReplies(): Promise<Array<{ ref: string; from: string; text: string }>> {
    const found: Array<{ ref: string; from: string; text: string }> = [];
    for (const [issueId, w] of this.watched) {
      const query = w.lastSeenId ? `after=${encodeURIComponent(w.lastSeenId)}&order=asc&limit=10` : "order=desc&limit=10";
      const rows = await this.opts.api.get<Array<{ id: string; body: string; authorAgentId?: string | null; createdAt?: string | null }>>(
        `/issues/${issueId}/comments?${query}`,
      );
      const ordered = w.lastSeenId ? rows : [...rows].reverse();
      for (const row of ordered) {
        const isNew = w.lastSeenId !== null || (row.createdAt ?? "") > w.lastSeenAt;
        if (isNew && row.authorAgentId) {
          found.push({ ref: w.ref, from: await this.agentNameFor(row.authorAgentId), text: clip(row.body, 800) });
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

  private async pollReplies(): Promise<void> {
    if (this.closed || this.watched.size === 0) return;
    let replies: Array<{ ref: string; from: string; text: string }>;
    try {
      replies = await this.collectReplies();
    } catch {
      return; // A missed poll is retried on the next tick.
    }
    if (replies.length === 0) {
      this.noteStillWorking();
      return;
    }
    this.awaitingSince = null;
    for (const r of replies) {
      this.queuedUpdates.push(`[Update] ${r.from} replied on ${r.ref}: ${r.text}`);
      this.addNote(`${r.from} replied on ${r.ref}.`);
    }
    if (!this.responseActive && !this.player.playing) this.deliverUpdates();
  }

  /** Long runs: once per wait, the voice says the agent is still on it (the reply is spoken when it lands). */
  private noteStillWorking(): void {
    if (this.awaitingSince === null || this.workingSaid) return;
    if (Date.now() - this.awaitingSince < (this.opts.workingNoticeMs ?? WORKING_NOTICE_MS)) return;
    this.workingSaid = true;
    this.queuedUpdates.push("[Status] The agent is still working on it. Say so in a few words; you will tell them when it replies.");
    if (!this.responseActive && !this.player.playing) this.deliverUpdates();
  }

  private deliverUpdates(): void {
    // While the socket is down the queue stays: `send` drops frames, and the greeting after a reconnect
    // ends in `afterResponse`, which delivers what was kept.
    if (this.closed || this.transport?.state !== "open") return;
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
