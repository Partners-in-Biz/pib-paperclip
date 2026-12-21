/**
 * Direct voice (plan PAR-14808, T4): the person talks to the agent itself. Each utterance is transcribed and
 * posted as the person's own comment in the agent's chat; the agent's own reply comments are read out word for
 * word (after `speech-text`) in that agent's voice. No realtime model sits in between.
 *
 * Reply delivery: the person's live-events socket (`ReplyFeed`) and an always-on poll both read new comments
 * into one `seen` set, so a comment is spoken at most once however it arrived.
 *
 * On a task call whose task is open and on its agent's desk, turns post on the task (PAR-15051 T1b). There a
 * comment is a reply only when the run that wrote it was woken by one of this call's turns.
 */
import { base64ToArrayBuffer, floatToPcm16, MicCapture, Player } from "./audio.js";
import type { UnheardReply } from "./pending-reply.js";
import { ONE_MOMENT_MP3_BASE64 } from "./assets/one-moment.js";
import { AgentChat, type ApiClient, type ChatTarget } from "./agent-chat.js";
import type { CallContext } from "./call-context.js";
import { BargeInDetector, Endpointer } from "./endpointing.js";
import { errorText } from "./error-text.js";
import { ReplyFeed } from "./reply-feed.js";
import { chunk, REST_IN_CHAT, toSpeech } from "./speech-text.js";
import { pruneBuffers, writeBuffer } from "./transcript-buffer.js";
import type { TranscriptEntry } from "./live-session.js";
import { RECAP_MARKER, type CallRecord, type LogEntry, type SaveTarget } from "./transcript-report.js";
import { parseServerTime, TurnClock, timingStamp, type ReplyVia, type TurnOutcome, type TurnRow } from "./turn-timing.js";
import { newUuid } from "./uuid.js";
import type { WakeGuard } from "./wake-lock.js";
import { concatPcm16, encodeWav, resamplePcm16 } from "./wav.js";
import { PLUGIN_VERSION } from "../namespace.js";
import {
  DIRECT_REFETCH_MS,
  DIRECT_AWAIT_FAST_MS,
  DIRECT_AWAIT_POLL_MS,
  DIRECT_REPLY_POLL_MS,
  GEMINI_PREFETCH,
  DIRECT_SEND_ATTEMPTS,
  ENDPOINT_END_QUIET_MS,
  ENDPOINT_PREROLL_MS,
  FILLER_AFTER_MS,
  MIN_SPEECH_MS,
  PHANTOM_TRANSCRIPTS,
  SPEECH_FIRST_CHUNK_CHARS,
  STT_RETRY_MIN_PEAK,
  STT_RETRY_MIN_SPEECH_MS,
  STT_SAMPLE_RATE,
  TTS_SAMPLE_RATE,
  XAI_SPEAK_ATTEMPTS,
} from "../limits.js";

export type DirectState = "starting" | "listening" | "hearing" | "sending" | "working" | "speaking" | "ended" | "error";
export type SpeakProvider = "gemini" | "grok";

export type SpeakFn = (params: { agentId: string; text: string; provider: SpeakProvider }) => Promise<unknown>;
export type TranscribeFn = (params: { audio: string; mimeType: string }) => Promise<unknown>;

export const GEMINI_FALLBACK_NOTICE = "Gemini voice unavailable, using Grok.";
export const SOUND_BLOCKED_NOTICE = "Your browser is blocking sound. Tap the screen once, then ask again.";
export const READ_FAILED_NOTICE = "Cannot read the agent's reply right now. It will show in the chat.";
export const FILLER_UNAVAILABLE_NOTICE = "One moment line unavailable";
/** Said aloud when neither Gemini nor Grok would voice a reply because a voice budget or daily limit refused it (PAR-21697). */
export const VOICE_BUDGET_LINE = "Voice budget reached, I'll answer in the chat.";
/** Said aloud when no voice path could voice a reply for another reason (PAR-21697). */
export const VOICE_FAILED_LINE = "I can't read this one out. The answer is in the chat.";
/** Said aloud when a real utterance came back empty from speech-to-text twice (PAR-21697). */
export const NOT_HEARD_LINE = "Sorry, I didn't catch that. Please say it again.";

/**
 * The browser's own voice: the last resort when every provider refused, so a refusal is still said aloud
 * (PAR-21697). No network, no spend. Resolves false when the browser has none.
 */
export interface LocalVoice {
  say(text: string): Promise<boolean>;
  cancel(): void;
}

const LOCAL_SAY_MAX_MS = 10_000;

export const browserVoice: LocalVoice = {
  say(text) {
    const synth = typeof window !== "undefined" ? window.speechSynthesis : undefined;
    if (!synth || typeof SpeechSynthesisUtterance === "undefined") return Promise.resolve(false);
    return new Promise((resolve) => {
      let done = false;
      const end = (ok: boolean) => {
        if (done) return;
        done = true;
        resolve(ok);
      };
      try {
        const u = new SpeechSynthesisUtterance(text);
        u.lang = "en";
        u.onend = () => end(true);
        u.onerror = () => end(false);
        synth.speak(u);
        setTimeout(() => end(true), LOCAL_SAY_MAX_MS);
      } catch {
        end(false);
      }
    });
  },
  cancel() {
    try {
      if (typeof window !== "undefined") window.speechSynthesis?.cancel();
    } catch {
      // Nothing to stop.
    }
  },
};
/** Reads of the chat that fail this many times in a row are shown to the person, not just retried. */
const READ_FAILS_BEFORE_NOTICE = 3;
const RESUME_WAIT_MS = 1_500;

/** The live-event side of the reply path; `ReplyFeed` in the browser, a fake in tests. */
export interface FeedLike {
  watch(issueId: string | null): void;
  onComment(cb: (issueId: string) => void): () => void;
  close(): void;
}

export interface CommentRow {
  id: string;
  body?: string | null;
  authorAgentId?: string | null;
  origin?: string | null;
  deletedAt?: string | null;
  createdAt?: string | null;
  createdByRunId?: string | null;
}

/** The constants a call ran under, stamped on its timing rows. */
const TIMING_CONSTANTS = {
  quietMs: ENDPOINT_END_QUIET_MS,
  firstChunkChars: SPEECH_FIRST_CHUNK_CHARS,
  awaitPollMs: DIRECT_AWAIT_POLL_MS,
  fastWindowMs: DIRECT_AWAIT_FAST_MS,
  geminiPrefetch: GEMINI_PREFETCH,
  minSpeechMs: MIN_SPEECH_MS,
};

interface ReplyItem {
  kind?: "reply";
  text: string;
  commentId: string;
  /** Whose voice speaks it: the comment's author, else the issue's agent. */
  agentId: string | null;
}

/** An issue this call posted a turn on, read for replies from its first turn on. */
interface WatchedIssue {
  target: ChatTarget;
  anchorId: string | null;
  anchorAt: number | null;
}

interface RunRow {
  runId?: unknown;
  id?: unknown;
  wakeCommentIds?: unknown;
  wakeCommentId?: unknown;
}

/** The local "One moment" line for one turn: played through the same player, never posted, never a reply. */
interface FillerJob {
  kind: "filler";
  turn: TurnRow;
}

/** A short spoken line of the call's own (not heard, budget reached): providers first, then the browser voice. */
interface LineJob {
  kind: "line";
  text: string;
  /** Skip the providers: they just refused (the budget line). */
  localOnly?: boolean;
}

type Clip = { pcm: ArrayBuffer; rate: number; providerMs?: number };

interface AudioClock {
  currentTime?: number;
  outputLatency?: number;
  baseLatency?: number;
}

export interface DirectSessionOptions {
  api: ApiClient;
  companyId: string;
  /** Where the call was opened, resolved once by the panel and frozen. */
  context: CallContext;
  /** Agent whose chat gets every turn (id, url key or name). Null: the company's CEO. */
  agentRef: string | null;
  /** Voice engine the call starts on; any Gemini failure moves the rest of the call to Grok. */
  provider: SpeakProvider;
  /** Created inside the tap handler so iOS lets it play. */
  audioContext: AudioContext;
  speak: SpeakFn;
  transcribe: TranscribeFn;
  /** Read on every frame, so the panel toggle applies at once. Default on. */
  interruptByTalking?: () => boolean;
  onState: (state: DirectState) => void;
  onTranscript: (entries: TranscriptEntry[]) => void;
  onLevel: (mic: number, voice: number) => void;
  onError: (message: string) => void;
  /** One line under the status ("The rest is in the chat"), or null to clear it. */
  onNotice?: (message: string | null) => void;
  /** The chat's agent is not the one the call asked for (404 on its chat): the header should switch. */
  onAgentChange?: (agent: { id: string | null; name: string }) => void;
  /** The chat issue the turns go to, once resolved (a chat-page call saves its transcript there). */
  onTarget?: (target: ChatTarget) => void;
  /** When the speaker began waiting for a reply's first chunk, or null once it has it (or gave up). */
  onVoicing?: (since: number | null) => void;
  /** When the latest turn was posted and the agent's reply began to be awaited, or null once a reply is read. */
  onWaiting?: (since: number | null) => void;
  onEnd?: (call: CallRecord, targets: SaveTarget[]) => void;
  /** The call ended while an agent reply was still awaited; the panel keeps it to offer as audio on the next open. */
  onUnheard?: (items: UnheardReply[]) => void;
  onAutosave?: (call: CallRecord) => void | Promise<void>;
  autosaveMs?: number;
  wakeLock?: WakeGuard;
  feed?: FeedLike;
  replyPollMs?: number;
  /** The last-resort voice for the call's own lines; default the browser's speech synthesis. */
  localVoice?: LocalVoice;
}

const IDLE_HANGUP_MS = 4 * 60 * 1000;
/** A reply still awaited after this long no longer keeps a silent call open. */
const MAX_AWAIT_MS = 15 * 60 * 1000;
const AUTOSAVE_MS = 30_000;
const PAGE = 100;
const MAX_PAGES = 10;

const round3 = (n: number) => Math.round(n * 1000) / 1000;

const PHANTOMS = new Set(PHANTOM_TRANSCRIPTS);

/** The whole transcript, case and punctuation ignored, is one of the STT phantom phrases (PAR-15051 M1 item 8). */
export function isPhantom(text: string): boolean {
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return PHANTOMS.has(words);
}

function bytesToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** What to say when no provider would voice a reply: the budget line for a cap or daily limit, else the plain one. */
export function refusedLine(failure: string): string {
  return /\b(budget|daily_limit)\b/.test(failure) ? VOICE_BUDGET_LINE : VOICE_FAILED_LINE;
}

export class DirectSession {
  private mic: MicCapture | null = null;
  private readonly player: Player;
  private readonly chat: AgentChat;
  private readonly feed: FeedLike;
  private readonly endpointer = new Endpointer();
  private readonly barge = new BargeInDetector();
  private state: DirectState = "starting";
  private closed = false;
  private fellBackSaid = false;
  private ended = false;
  private provider: SpeakProvider;
  private fallbackNoticed = false;

  /** Recent frames before speech was detected, and the utterance being heard. */
  private preroll: ArrayBuffer[] = [];
  private prerollMs = 0;
  private utterance: ArrayBuffer[] | null = null;
  private pendingSends = 0;
  /** Utterances dropped as noise (under MIN_SPEECH_MS of speech): no row, counted in the stamp only. */
  private noiseDropped = 0;
  /** Transcripts dropped as speech-to-text phantom phrases ("Thank you."): no post, no row, counted in the stamp. */
  private phantomDropped = 0;
  /** The transcribe calls run one at a time, in the order the turns ended (PAR-15051 M1). */
  private sttLine: Promise<unknown> = Promise.resolve();
  /** Turns whose filler time came; each gets the filler at most once, when nothing blocks it. */
  private readonly fillerDue = new Set<TurnRow>();
  /**
   * A filler played and nothing has been said since (PAR-21697): no second "One moment" until a reply or a line
   * plays, so the filler never loops with nothing after it.
   */
  private fillerOpen = false;
  private readonly localVoice: LocalVoice;

  /** Where the latest turn went. */
  private target: ChatTarget | null = null;
  /** Every issue a turn went to (a task call can move to the chat mid-call), each with its first posted comment. */
  private readonly watched = new Map<string, WatchedIssue>();
  /** Run id to the comment ids that woke it, read once per run (`GET /issues/:id/runs?runIds=`). */
  private readonly runWakes = new Map<string, Set<string>>();
  /** The agent the header shows; a change (task reassigned, fallback to the chat) is passed on. */
  private shownAgentId: string | null | undefined = undefined;
  private readonly seen = new Set<string>();
  private awaitingSince: number | null = null;
  /** When the latest turn was posted; the fast reply poll runs for DIRECT_AWAIT_FAST_MS after it. */
  private lastTurnPostedAt: number | null = null;
  private fetching: Promise<number> | null = null;
  private fetchAgain = false;
  private readVia: ReplyVia = "poll";
  private readFails = 0;
  /** Why the last chunk could not be voiced: the provider's outcome or the call's error. Shown in the transcript. */
  private speakFailure = "";
  /** A budget or daily limit refused one of the tries for the current chunk (any engine). */
  private budgetRefused = false;

  private replyQueue: Array<ReplyItem | FillerJob | LineJob> = [];
  /** The reply the speaker is on now (null between replies and during the filler). */
  private voicing: ReplyItem | null = null;
  private voiceAgentId: string | null = null;
  /** The decoded "One moment" line; null until decoded, or when it could not be. */
  private fillerClip: Clip | null = null;
  private readonly clock = new TurnClock();
  private utteranceStartAt: number | undefined;
  private speakingLoop = false;
  /** Bumped by barge-in: audio fetched or queued for an older value is dropped. */
  private speakGen = 0;
  private voiceLevel = 0;

  private pollTimer: number | null = null;
  private autosaveTimer: number | null = null;
  private idleTimer: number | null = null;
  private lastBump = 0;
  private readonly timers = new Set<number>();
  private unsubscribeFeed: (() => void) | null = null;
  private unsaved = false;
  private readonly startedAt = Date.now();
  private transcript: TranscriptEntry[] = [];
  private readonly fullLog = new Map<string, LogEntry>();

  constructor(private readonly opts: DirectSessionOptions) {
    this.provider = opts.provider;
    this.localVoice = opts.localVoice ?? browserVoice;
    if (opts.context.agentId) this.shownAgentId = opts.context.agentId;
    this.player = new Player(opts.audioContext);
    this.player.onLevel = (lvl) => {
      this.voiceLevel = lvl;
    };
    this.chat = new AgentChat({ api: opts.api, companyId: opts.companyId, agentRef: opts.agentRef, context: opts.context, direct: true });
    this.feed = opts.feed ?? new ReplyFeed({ companyId: opts.companyId });
    pruneBuffers();
  }

  get muted(): boolean {
    return this.mic?.muted ?? false;
  }

  setMuted(muted: boolean): void {
    if (this.mic) this.mic.muted = muted;
  }

  /** The engine replies are spoken with now (Gemini falls back to Grok for the rest of the call). */
  get currentProvider(): SpeakProvider {
    return this.provider;
  }

  async start(): Promise<void> {
    this.mic = new MicCapture(this.opts.audioContext, (pcm, lvl) => this.onFrame(pcm, lvl));
    this.unsubscribeFeed = this.feed.onComment((issueId) => this.onEvent(issueId));
    for (const note of this.opts.context.notes) this.addNote(note);
    void this.chat.begin().then((target) => {
      this.announceTarget(target);
      // The call-start route prepares the chat; a task call posts on the task and needs no chat.
      if (target.kind !== "task") void this.chat.startCall(target);
    }, () => undefined);
    void this.decodeFiller();
    document.addEventListener("visibilitychange", this.onVisibility);
    try {
      await this.mic.start();
    } catch {
      this.fail("Microphone access was blocked. Allow the mic for this site and try again.");
      return;
    }
    if (this.closed) return;
    this.schedulePoll();
    if (this.opts.onAutosave) this.autosaveTimer = window.setInterval(() => this.autosave(), this.opts.autosaveMs ?? AUTOSAVE_MS);
    this.bumpIdle();
    this.refresh();
  }

  /** Next reply read: fast while inside the window after the latest turn post, slow otherwise. */
  private schedulePoll(): void {
    if (this.closed) return;
    if (this.pollTimer !== null) window.clearTimeout(this.pollTimer);
    const slow = this.opts.replyPollMs ?? DIRECT_REPLY_POLL_MS;
    const fast = this.lastTurnPostedAt !== null && Date.now() - this.lastTurnPostedAt < DIRECT_AWAIT_FAST_MS;
    this.pollTimer = window.setTimeout(() => {
      this.pollTimer = null;
      void this.fetchNew("poll");
      this.schedulePoll();
    }, fast ? Math.min(DIRECT_AWAIT_POLL_MS, slow) : slow);
  }

  /** Decoded once per call; a clip that cannot be decoded means no filler and one note. */
  private async decodeFiller(): Promise<void> {
    try {
      const buffer = await this.opts.audioContext.decodeAudioData(base64ToArrayBuffer(ONE_MOMENT_MP3_BASE64));
      this.fillerClip = { pcm: floatToPcm16(buffer.getChannelData(0)), rate: buffer.sampleRate };
    } catch {
      if (!this.closed) this.addNote(FILLER_UNAVAILABLE_NOTICE);
    }
  }

  stop(): void {
    if (this.closed) return;
    this.teardown();
    this.setState("ended");
    this.finish();
  }

  /** Tap (or voice) barge-in: stop playback, drop what is queued, ignore any audio still being fetched. */
  interrupt(): void {
    if (this.closed || !this.speakingLoop) return;
    const dropped = [this.voicing, ...this.replyQueue].filter((job): job is ReplyItem => !!job && job.kind !== "filler" && job.kind !== "line");
    for (const job of dropped) this.miss(this.clock.turnForReply(job.commentId), "talked_over", "reply stopped, you spoke over it.");
    this.speakGen += 1;
    this.replyQueue = [];
    this.player.flush();
    this.localVoice.cancel();
    this.barge.reset();
    this.endpointer.reset();
    this.refresh();
  }

  // -------------------------------------------------------------------------
  // Listening
  // -------------------------------------------------------------------------

  private onFrame(pcm: ArrayBuffer, lvl: number): void {
    if (this.closed) return;
    this.opts.onLevel(lvl, this.voiceLevel);
    if (lvl > 0.08) this.bumpIdle();
    const frameMs = (pcm.byteLength / 2 / TTS_SAMPLE_RATE) * 1000;
    this.preroll.push(pcm);
    this.prerollMs += frameMs;
    while (this.preroll.length > 1 && this.prerollMs - (this.preroll[0]!.byteLength / 2 / TTS_SAMPLE_RATE) * 1000 >= ENDPOINT_PREROLL_MS) {
      this.prerollMs -= (this.preroll.shift()!.byteLength / 2 / TTS_SAMPLE_RATE) * 1000;
    }
    if (this.speakingLoop) {
      // While the agent speaks only a clear barge-in counts; its own voice in the mic must not become a turn.
      if ((this.opts.interruptByTalking?.() ?? true) && this.barge.push(lvl, frameMs)) this.interrupt();
      return;
    }
    const event = this.endpointer.push(lvl, frameMs);
    if (event === "start") {
      this.utteranceStartAt = Date.now();
      this.utterance = [...this.preroll];
      this.refresh();
    } else if (this.utterance) this.utterance.push(pcm);
    if ((event === "end" || event === "cap") && this.utterance) {
      const frames = this.utterance;
      this.utterance = null;
      const stats = this.endpointer.lastUtterance;
      if (stats && stats.speechMs < MIN_SPEECH_MS) {
        // A noise burst (a cough, a click, room noise): no transcribe call, no row, no note; the stamp counts it.
        this.noiseDropped += 1;
        if (this.clock.size > 0) this.changed();
        this.refresh();
        this.tryFiller();
        return;
      }
      // The row exists from the end of speech, so the filler timer and a not-heard outcome have a turn to belong to.
      const turn = this.clock.addTurn({
        startAt: this.utteranceStartAt,
        endAt: Date.now(),
        endKind: event,
        ...(stats ? { speechMs: Math.round(stats.speechMs), peakLevel: round3(stats.peakLevel), startLevel: round3(stats.startLevel) } : {}),
      });
      this.changed();
      this.scheduleFiller(turn);
      void this.sendUtterance(frames, turn);
      this.tryFiller();
    }
  }

  /** Runs one transcribe call after every earlier one has settled; a call ended meanwhile makes none. */
  private inSttLine<T>(call: () => Promise<T>): Promise<T> {
    const run = this.sttLine.then(() => {
      if (this.closed) throw new Error("the call ended");
      return call();
    });
    this.sttLine = run.catch(() => undefined);
    return run;
  }

  private async sendUtterance(frames: ArrayBuffer[], turn: TurnRow): Promise<void> {
    this.pendingSends += 1;
    this.refresh();
    try {
      let text = "";
      let failure: string | null = null;
      const realSpeech = (turn.speechMs ?? 0) >= STT_RETRY_MIN_SPEECH_MS && (turn.peakLevel ?? 0) >= STT_RETRY_MIN_PEAK;
      try {
        // 16 kHz mono, a third smaller than the 24 kHz capture; the wait for an earlier turn's call counts in stt.rest.
        const audio = bytesToBase64(encodeWav(resamplePcm16(concatPcm16(frames), TTS_SAMPLE_RATE, STT_SAMPLE_RATE), STT_SAMPLE_RATE));
        const once = async () => {
          const out = (await this.inSttLine(() => this.opts.transcribe({ audio, mimeType: "audio/wav" }))) as { text?: unknown; providerMs?: unknown; duration?: unknown };
          if (typeof out?.providerMs === "number") turn.sttProviderMs = out.providerMs;
          if (typeof out?.duration === "number") turn.sttAudioS = round3(out.duration);
          return typeof out?.text === "string" ? out.text.trim() : "";
        };
        text = await once();
        // PAR-21697: real speech that came back empty gets one more try before it is called not heard.
        if (!text && realSpeech && !this.closed) {
          turn.sttRetried = true;
          text = await once();
        }
      } catch (err) {
        failure = errorText(err);
      }
      if (this.closed) return;
      if (!text) {
        this.miss(turn, "not_heard", failure ? `not heard (${failure}).` : "not heard, nothing was transcribed.");
        // Said aloud only for real speech, so room noise does not make the call talk.
        if (realSpeech) this.sayLine({ kind: "line", text: NOT_HEARD_LINE });
        return;
      }
      if (isPhantom(text)) {
        this.phantomDropped += 1;
        this.fillerDue.delete(turn);
        this.clock.drop(turn);
        this.changed();
        return;
      }
      turn.textAt = Date.now();
      this.changed();
      this.upsert(`you-${newUuid()}`, "you", text, true);
      // Its filler may have been due while speech-to-text ran: it waits for text, so a not-heard turn never gets one.
      this.tryFiller();
      await this.postTurn(text, turn);
    } finally {
      this.pendingSends -= 1;
      this.refresh();
    }
  }

  private async postTurn(text: string, turn: TurnRow): Promise<void> {
    const requestId = newUuid();
    let lastError: unknown = null;
    for (let attempt = 0; attempt < DIRECT_SEND_ATTEMPTS; attempt += 1) {
      try {
        const postStartAt = Date.now();
        const posted = await this.chat.post(text, requestId);
        turn.postStartAt = postStartAt;
        turn.postedAt = Date.now();
        turn.postAttempts = attempt + 1;
        if (posted.timing?.routeMs !== undefined) turn.postRouteMs = posted.timing.routeMs;
        if (posted.timing?.resolveMs !== undefined) turn.postResolveMs = posted.timing.resolveMs;
        if (posted.timing?.commentMs !== undefined) turn.postCommentMs = posted.timing.commentMs;
        turn.serverPostedAt = parseServerTime(posted.createdAt);
        if (posted.commentId) turn.commentId = posted.commentId;
        this.changed();
        this.target = posted.target;
        if (posted.note) this.addNote(`Turn ${turn.n}: ${posted.note}`, turn.n);
        this.announceTarget(posted.target);
        if (posted.commentId) this.seen.add(posted.commentId);
        let w = this.watched.get(posted.target.issueId);
        if (!w) {
          w = { target: posted.target, anchorId: null, anchorAt: null };
          this.watched.set(posted.target.issueId, w);
        }
        w.target = posted.target;
        if (!w.anchorId && posted.commentId) w.anchorId = posted.commentId;
        if (w.anchorAt === null) {
          const at = posted.createdAt ? Date.parse(posted.createdAt) : NaN;
          w.anchorAt = Number.isFinite(at) ? at : Date.now();
        }
        this.setAwaiting(Date.now());
        this.lastTurnPostedAt = this.awaitingSince;
        this.schedulePoll();
        this.feed.watch(posted.target.issueId);
        return;
      } catch (err) {
        lastError = err;
      }
    }
    turn.postAttempts = DIRECT_SEND_ATTEMPTS;
    const reason = errorText(lastError);
    this.miss(turn, "not_sent", `not sent (${reason}).`);
    this.opts.onNotice?.(`That did not reach the agent (${reason}). Say it again.`);
  }

  // -------------------------------------------------------------------------
  // Waiting for the reply
  // -------------------------------------------------------------------------

  private onEvent(issueId: string): void {
    if (this.closed || !this.watched.has(issueId)) return;
    void (async () => {
      if ((await this.fetchNew("event")) > 0) return;
      // The event can land before the comment row is readable: look again shortly.
      let waited = 0;
      for (const at of DIRECT_REFETCH_MS) {
        await this.sleep(at - waited);
        waited = at;
        if (this.closed || (await this.fetchNew("event")) > 0) return;
      }
    })();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const id = window.setTimeout(() => {
        this.timers.delete(id);
        resolve();
      }, ms);
      this.timers.add(id);
    });
  }

  /** One read at a time; a read asked for while one runs runs once more after it. Resolves to new replies found. */
  private fetchNew(via: ReplyVia = "poll"): Promise<number> {
    if (this.closed || this.watched.size === 0) return Promise.resolve(0);
    // A read already running re-runs for this caller, so the latest caller's route is the one recorded.
    this.readVia = via;
    if (this.fetching) {
      this.fetchAgain = true;
      return this.fetching;
    }
    const run = (async () => {
      let found = 0;
      do {
        this.fetchAgain = false;
        try {
          found += await this.readReplies(this.readVia);
          this.readFails = 0;
        } catch (err) {
          // A missed read is retried by the next poll; a read that keeps failing is said out loud.
          this.readFails += 1;
          if (this.readFails === READ_FAILS_BEFORE_NOTICE && !this.closed) {
            this.addNote(`Could not read the reply: ${errorText(err)}`);
            this.opts.onNotice?.(READ_FAILED_NOTICE);
          }
        }
      } while (this.fetchAgain && !this.closed);
      return found;
    })();
    this.fetching = run.finally(() => {
      this.fetching = null;
    });
    return this.fetching;
  }

  /** Everything after this call's first turn on each issue, so a row that commits late is still found; `seen` drops repeats. */
  private async readReplies(via: ReplyVia): Promise<number> {
    let found = 0;
    for (const w of [...this.watched.values()]) found += await this.readIssue(w, via);
    if (found > 0) this.refresh();
    return found;
  }

  private async readIssue(w: WatchedIssue, via: ReplyVia): Promise<number> {
    let after = w.anchorId;
    let found = 0;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const query = after ? `after=${encodeURIComponent(after)}&order=asc&limit=${PAGE}` : `order=desc&limit=${PAGE}`;
      const rows = await this.opts.api.get<CommentRow[]>(`/issues/${w.target.issueId}/comments?${query}`);
      if (this.closed) return found;
      const ordered = after ? rows : [...rows].reverse();
      for (const row of ordered) {
        if (!row?.id || this.seen.has(row.id)) continue;
        // A failed run read throws before the row is marked seen, so the next read tries it again.
        const answers = await this.replyTo(row, w);
        if (this.closed) return found;
        this.seen.add(row.id);
        if (!answers) continue;
        found += 1;
        this.clock.noteReply({ id: row.id, runId: row.createdByRunId, createdAt: row.createdAt }, Date.now(), via, answers.turn?.n);
        if (answers.together.length > 0) this.answeredTogether(answers.together, answers.turn!);
        this.changed();
        this.setAwaiting(null);
        const body = String(row.body ?? "");
        this.upsert(`agent-${row.id}`, "voice", body.trim(), true);
        const speech = toSpeech(body);
        if (speech) {
          this.replyQueue.push({ text: speech, commentId: row.id, agentId: row.authorAgentId ?? w.target.agentId });
          if (!this.speakingLoop) void this.runSpeaker();
        }
      }
      if (!after || rows.length < PAGE) break;
      after = rows[rows.length - 1]!.id;
    }
    return found;
  }

  /**
   * Whether a comment answers this call. On the chat: the chat agent's own comment, not the receipt, not deleted,
   * written after the turn. On a task: written by a run that one of this call's turns woke, whoever the agent is;
   * that run's last turn gets the reply and its earlier turns were answered with it.
   */
  private async replyTo(row: CommentRow, w: WatchedIssue): Promise<{ turn?: TurnRow; together: TurnRow[] } | null> {
    if (row.origin === "fast_response" || row.deletedAt) return null;
    if (w.target.kind === "task") {
      if (!row.createdByRunId || String(row.body ?? "").includes(RECAP_MARKER)) return null;
      const woke = await this.wakesOf(w.target.issueId, row.createdByRunId);
      const turns: TurnRow[] = [];
      for (let n = 1; n <= this.clock.size; n += 1) {
        const t = this.clock.turn(n);
        if (t?.commentId && woke.has(t.commentId)) turns.push(t);
      }
      const last = turns[turns.length - 1];
      return last ? { turn: last, together: turns.slice(0, -1) } : null;
    }
    if (!row.authorAgentId) return null;
    if (w.target.agentId && row.authorAgentId !== w.target.agentId) return null;
    const at = row.createdAt ? Date.parse(row.createdAt) : NaN;
    return w.anchorAt === null || !Number.isFinite(at) || at >= w.anchorAt ? { together: [] } : null;
  }

  /** The comment ids that woke a run, read once per run and kept for the call. */
  private async wakesOf(issueId: string, runId: string): Promise<Set<string>> {
    const known = this.runWakes.get(runId);
    if (known) return known;
    const runs = await this.opts.api.get<RunRow[]>(`/issues/${issueId}/runs?runIds=${encodeURIComponent(runId)}`);
    const run = (Array.isArray(runs) ? runs : []).find((r) => r?.runId === runId || r?.id === runId);
    const ids = new Set<string>();
    if (Array.isArray(run?.wakeCommentIds)) for (const id of run.wakeCommentIds) if (typeof id === "string") ids.add(id);
    if (typeof run?.wakeCommentId === "string") ids.add(run.wakeCommentId);
    this.runWakes.set(runId, ids);
    return ids;
  }

  /** One run answered several turns: the earlier ones are `answered_together`, said once. */
  private answeredTogether(earlier: TurnRow[], last: TurnRow): void {
    const marked = earlier.filter((t) => this.setOutcome(t, "answered_together"));
    if (marked.length > 0) this.addNote(`Turns ${earlier[0]!.n}-${last.n} were answered in one reply.`, last.n);
  }

  // -------------------------------------------------------------------------
  // Speaking
  // -------------------------------------------------------------------------

  private async runSpeaker(): Promise<void> {
    this.speakingLoop = true;
    this.barge.reset();
    this.refresh();
    try {
      while (!this.closed && this.replyQueue.length > 0) {
        const item = this.replyQueue.shift()!;
        if (item.kind === "filler") await this.playFiller(item, this.speakGen);
        else if (item.kind === "line") await this.playLine(item, this.speakGen);
        else {
          this.voicing = item;
          this.voiceAgentId = item.agentId;
          try {
            await this.speakReply(item, this.speakGen);
          } finally {
            this.voicing = null;
            this.opts.onVoicing?.(null);
          }
        }
      }
    } finally {
      this.speakingLoop = false;
      this.endpointer.reset();
      // Speech cut by the reply starting is not a turn; the next start would replace it anyway.
      this.utterance = null;
      this.bumpIdle();
      this.refresh();
      this.tryFiller();
    }
  }

  /** Chunks in order; a chunk that cannot be voiced ends the reply there, never a gap in the middle. */
  private async speakReply(item: ReplyItem, gen: number): Promise<void> {
    const marks = this.clock.speakMarks(item.commentId);
    marks.speakStartAt = Date.now();
    this.changed();
    this.opts.onVoicing?.(marks.speakStartAt);
    const chunks = chunk(item.text);
    let prevEnd: number | null = null;
    let gap = 0;
    let next: Promise<Clip | null> | null = null;
    for (let i = 0; i < chunks.length; i += 1) {
      const audio = await (next ?? this.chunkAudio(chunks[i]!, gen));
      next = null;
      if (gen !== this.speakGen || this.closed) return;
      // Only chunk 0 decides the turn: once it played, a later failure leaves the turn voiced.
      const turn = i === 0 ? this.clock.turnForReply(item.commentId) : undefined;
      if (!audio) {
        const failed = this.speakFailure ? `${REST_IN_CHAT} (voice failed: ${this.speakFailure})` : REST_IN_CHAT;
        this.miss(turn, "voice_failed", `the reply could not be voiced (${this.speakFailure || "no audio"}). ${REST_IN_CHAT}`, failed);
        this.opts.onNotice?.(REST_IN_CHAT);
        // PAR-21697: every path refused, so say why aloud (browser voice: the providers just said no).
        if (i === 0) await this.playLine({ kind: "line", text: this.budgetRefused ? VOICE_BUDGET_LINE : refusedLine(this.speakFailure), localOnly: true }, gen);
        return;
      }
      if (i === 0) {
        marks.audioAt = Date.now();
        marks.provider = this.provider;
        if (audio.providerMs !== undefined) marks.ttsProviderMs = audio.providerMs;
        this.opts.onVoicing?.(null);
        this.changed();
      }
      if (!(await this.soundReady())) {
        this.miss(turn, "sound_blocked", SOUND_BLOCKED_NOTICE, SOUND_BLOCKED_NOTICE);
        this.opts.onNotice?.(SOUND_BLOCKED_NOTICE);
        return;
      }
      const slot = this.player.enqueue(audio.pcm, audio.rate);
      // The reply is playing: the filler has its follow-up (PAR-21697).
      this.fillerOpen = false;
      if (slot) {
        const ctx = this.opts.audioContext as unknown as AudioClock;
        if (i === 0) {
          const latency = ctx.outputLatency || ctx.baseLatency || 0;
          marks.playAt = Math.round(Date.now() + (slot.startAt - (ctx.currentTime ?? 0) + latency) * 1000);
          marks.latencyKnown = typeof ctx.outputLatency === "number";
          if (turn) this.setOutcome(turn, "voiced");
          this.changed();
        } else if (prevEnd !== null) {
          gap += Math.max(0, slot.startAt - prevEnd);
          marks.gap = Math.round(gap * 1000);
        }
        prevEnd = slot.endAt;
      }
      this.bumpIdle();
      // Prefetch the next chunk while this one plays (Gemini too when GEMINI_PREFETCH; a non-ok falls back to Grok).
      if (i + 1 < chunks.length && (this.provider === "grok" || GEMINI_PREFETCH)) next = this.chunkAudio(chunks[i + 1]!, gen);
      await this.player.idle();
      if (gen !== this.speakGen || this.closed) return;
    }
  }

  /** Gemini first when chosen; any non-ok moves this chunk and the rest of the call to Grok, tried twice. */
  private async chunkAudio(text: string, gen: number): Promise<Clip | null> {
    this.budgetRefused = false;
    if (this.provider === "gemini") {
      const out = await this.callSpeak(text, "gemini");
      if (out) return out;
      this.provider = "grok";
      if (!this.fallbackNoticed) {
        this.fallbackNoticed = true;
        this.addNote(this.speakFailure ? `${GEMINI_FALLBACK_NOTICE} (${this.speakFailure})` : GEMINI_FALLBACK_NOTICE);
        this.opts.onNotice?.(GEMINI_FALLBACK_NOTICE);
      }
    }
    for (let attempt = 0; attempt < XAI_SPEAK_ATTEMPTS; attempt += 1) {
      if (gen !== this.speakGen || this.closed) return null;
      const out = await this.callSpeak(text, "grok");
      if (out) return out;
    }
    return null;
  }

  private async callSpeak(text: string, provider: SpeakProvider): Promise<Clip | null> {
    // Before the first post (a not-heard first turn) the chat resolved at start still names the agent.
    const agentId = this.voiceAgentId ?? this.target?.agentId ?? this.shownAgentId;
    if (!agentId) {
      this.speakFailure = "no agent on this chat";
      return null;
    }
    try {
      const out = (await this.opts.speak({ agentId, text, provider, ...(this.opts.context.kind === "task" && this.opts.context.issueId ? { issueId: this.opts.context.issueId } : {}) })) as { audio?: unknown; sampleRate?: unknown; error?: unknown; providerMs?: unknown } | null;
      if (typeof out?.audio !== "string" || !out.audio) {
        this.speakFailure = `${provider} ${typeof out?.error === "string" ? out.error : "returned no audio"}`;
        if (out?.error === "budget" || out?.error === "daily_limit") this.budgetRefused = true;
        return null;
      }
      return {
        pcm: base64ToArrayBuffer(out.audio),
        rate: typeof out.sampleRate === "number" ? out.sampleRate : TTS_SAMPLE_RATE,
        ...(typeof out.providerMs === "number" ? { providerMs: out.providerMs } : {}),
      };
    } catch (err) {
      this.speakFailure = `${provider} ${errorText(err)}`;
      return null;
    }
  }

  /** Turn `n`'s filler timer, from its end of speech; it covers the transcribe, the agent and a slow chunk 0. */
  private scheduleFiller(turn: TurnRow): void {
    const id = window.setTimeout(() => {
      this.timers.delete(id);
      this.fillerDue.add(turn);
      this.tryFiller();
    }, Math.max(0, turn.endAt + FILLER_AFTER_MS - Date.now()));
    this.timers.add(id);
  }

  /**
   * Plays "One moment" for the oldest turn whose filler time came and that still waits: no outcome (a not-heard or
   * answered turn never blocks it) and no reply played. While the person speaks or audio plays or is queued it
   * waits, and this runs again when that clears (end of speech, end of playback). At most once per turn. A send
   * still in flight does not block it: that wait is what it is for.
   */
  private tryFiller(): void {
    if (this.closed || !this.fillerClip || this.fillerDue.size === 0) return;
    if (this.utterance !== null || this.speakingLoop || this.replyQueue.length > 0) return;
    const rows = this.clock.rows();
    for (const turn of [...this.fillerDue].sort((a, b) => a.n - b.n)) {
      // Still in speech-to-text: it may come back not heard, and a filler with nothing after it is what PAR-21697 fixed.
      if (this.clock.has(turn) && turn.textAt === undefined && !turn.outcome) continue;
      this.fillerDue.delete(turn);
      if (!this.clock.has(turn) || turn.fillerAt !== undefined || turn.outcome || rows[turn.n - 1]?.playAt !== undefined) continue;
      // One "One moment" until something follows it; a second turn while waiting gets none.
      if (this.fillerOpen) continue;
      this.replyQueue.push({ kind: "filler", turn });
      void this.runSpeaker();
      return;
    }
  }

  /** Queues one of the call's own lines; it plays after what is queued, in the speaker loop. */
  private sayLine(job: LineJob): void {
    if (this.closed) return;
    this.replyQueue.push(job);
    if (!this.speakingLoop) void this.runSpeaker();
  }

  /** The line through the providers (Gemini, then Grok), else the browser voice; it counts as the filler's follow-up. */
  private async playLine(job: LineJob, gen: number): Promise<void> {
    if (this.closed || gen !== this.speakGen) return;
    this.fillerOpen = false;
    const audio = job.localOnly ? null : await this.chunkAudio(job.text, gen);
    if (this.closed || gen !== this.speakGen) return;
    if (audio && (await this.soundReady())) {
      this.player.enqueue(audio.pcm, audio.rate);
      this.bumpIdle();
      await this.player.idle();
      return;
    }
    await this.localVoice.say(job.text);
    this.bumpIdle();
  }

  /** Inside the speaker loop, so a barge-in stops it and the mic never hears it as a turn. */
  private async playFiller(job: FillerJob, gen: number): Promise<void> {
    const clip = this.fillerClip;
    if (!clip || !(await this.soundReady()) || gen !== this.speakGen || this.closed) return;
    this.player.enqueue(clip.pcm, clip.rate);
    job.turn.fillerAt = Date.now();
    this.fillerOpen = true;
    this.changed();
    await this.player.idle();
  }

  /** A context the browser holds suspended plays nothing and never ends a buffer: try to wake it, else say so. */
  private async soundReady(): Promise<boolean> {
    const context = this.opts.audioContext;
    if (!context.state || context.state === "running") return true;
    try {
      // iOS can leave resume() pending outside a tap, so it gets a short time, not the whole call.
      await Promise.race([context.resume?.(), this.sleep(RESUME_WAIT_MS)]);
    } catch {
      // Judged by the state below.
    }
    return (context.state as string) === "running";
  }

  // -------------------------------------------------------------------------
  // Lifecycle, state and transcript
  // -------------------------------------------------------------------------

  private readonly onVisibility = (): void => {
    if (this.closed || document.visibilityState !== "visible") return;
    void this.opts.audioContext.resume?.()?.catch?.(() => undefined);
    void this.fetchNew();
  };

  private refresh(): void {
    if (this.closed) return;
    if (this.speakingLoop) this.setState("speaking");
    else if (this.utterance) this.setState("hearing");
    else if (this.pendingSends > 0) this.setState("sending");
    else if (this.awaitingSince !== null) this.setState("working");
    else this.setState("listening");
  }

  /** The reply wait, passed on so the panel can count it (`<agent> is thinking… N s`). */
  private setAwaiting(since: number | null): void {
    if (this.awaitingSince === since) return;
    this.awaitingSince = since;
    if (!this.closed) this.opts.onWaiting?.(since);
  }

  private setState(state: DirectState): void {
    if (this.state === state || this.state === "ended" || this.state === "error") return;
    this.state = state;
    this.opts.onState(state);
  }

  private bumpIdle(): void {
    if (this.closed) return;
    const now = Date.now();
    if (this.idleTimer !== null && now - this.lastBump < 1000) return;
    this.lastBump = now;
    if (this.idleTimer !== null) window.clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(() => {
      this.idleTimer = null;
      const waiting = this.awaitingSince !== null && Date.now() - this.awaitingSince < MAX_AWAIT_MS;
      if (waiting || this.speakingLoop || this.pendingSends > 0) {
        this.bumpIdle();
        return;
      }
      this.addNote("Hung up after four quiet minutes.");
      this.stop();
    }, IDLE_HANGUP_MS);
  }

  private teardown(): void {
    this.closed = true;
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.opts.wakeLock?.release();
    if (this.pollTimer !== null) window.clearTimeout(this.pollTimer);
    if (this.idleTimer !== null) window.clearTimeout(this.idleTimer);
    for (const id of this.timers) window.clearTimeout(id);
    this.timers.clear();
    this.unsubscribeFeed?.();
    this.feed.close();
    this.speakGen += 1;
    this.replyQueue = [];
    this.localVoice.cancel();
    this.mic?.stop();
    this.player.flush();
    void this.opts.audioContext.close?.()?.catch?.(() => undefined);
  }

  private fail(message: string): void {
    if (this.closed) return;
    this.opts.onError(message);
    this.teardown();
    this.state = "error";
    this.opts.onState("error");
    this.finish();
  }

  /** Hands the whole call to the host once. The chat already holds every turn, so it is not a recap target. */
  private finish(): void {
    if (this.ended) return;
    this.ended = true;
    this.closeOutcomes();
    if (this.awaitingSince !== null) {
      this.addNote("Call ended before the agent's reply was spoken. It will be offered to play when you open the call again.");
      try {
        this.opts.onUnheard?.(
          [...this.watched].map(([issueId, w]) => ({
            issueId,
            ref: w.target.ref,
            agentId: w.target.agentId ?? null,
            agentName: w.target.agentName,
            since: new Date(w.anchorAt ?? this.awaitingSince ?? Date.now()).toISOString(),
          })),
        );
      } catch {
        // Keeping the reply for later must never break hanging up.
      }
    }
    if (this.autosaveTimer !== null) window.clearInterval(this.autosaveTimer);
    try {
      this.opts.onEnd?.({ entries: [...this.fullLog.values()], startedAt: this.startedAt, endedAt: Date.now(), ...this.timing() }, []);
    } catch {
      // Saving the transcript must never break hanging up.
    }
  }

  /** At hang-up, every posted turn still without an outcome: its reply was on its way to the speaker, or never came. */
  private closeOutcomes(): void {
    const rows = this.clock.rows();
    for (const row of rows) {
      const live = this.clock.turn(row.n);
      if (!live || live.outcome || live.postedAt === undefined) continue;
      if (row.replyServerAt === undefined) this.miss(live, "no_reply", "no reply before the call ended.");
      else if (row.speakStartAt === undefined) this.miss(live, "hung_up_voicing", "hung up before the reply was voiced.");
      else {
        const secs = ((Date.now() - row.speakStartAt) / 1000).toFixed(1);
        this.miss(live, "hung_up_voicing", `hung up while the reply was being voiced (${this.provider}, ${secs} s).`);
      }
    }
  }

  /** Sets the turn's outcome unless it has one; true when this call set it. */
  private setOutcome(turn: TurnRow, outcome: TurnOutcome): boolean {
    if (turn.outcome) return false;
    turn.outcome = outcome;
    this.changed();
    return true;
  }

  /** A miss: the outcome and one `Turn <n>:` note. A turn that already has an outcome gets `plain`, if any. */
  private miss(turn: TurnRow | undefined, outcome: TurnOutcome, text: string, plain?: string): void {
    if (turn && this.setOutcome(turn, outcome)) this.addNote(`Turn ${turn.n}: ${text}`, turn.n);
    else if (plain) this.addNote(plain);
  }

  /** A turn row changed: save it with the next autosave and write the live buffer now. */
  private changed(): void {
    this.unsaved = true;
    this.writeLive();
  }

  private writeLive(): void {
    const timing = this.timing();
    writeBuffer(this.startedAt, [...this.fullLog.values()], timing.turns ? { turns: timing.turns, timingStamp: timing.timingStamp! } : undefined);
  }

  /** The turn rows and their stamp for a saved record; nothing when the call had no turn. */
  private timing(): { turns?: TurnRow[]; timingStamp?: string } {
    if (this.clock.size === 0) return {};
    return { turns: this.clock.rows(), timingStamp: timingStamp(PLUGIN_VERSION, TIMING_CONSTANTS, { noiseDropped: this.noiseDropped, phantomDropped: this.phantomDropped }) };
  }

  private autosave(): void {
    if (this.closed || !this.unsaved) return;
    this.unsaved = false;
    const call: CallRecord = { entries: [...this.fullLog.values()].map((e) => ({ ...e })), startedAt: this.startedAt, endedAt: Date.now(), ...this.timing() };
    try {
      void Promise.resolve(this.opts.onAutosave?.(call)).catch(() => {
        this.unsaved = true;
      });
    } catch {
      this.unsaved = true;
    }
  }

  private upsert(id: string, who: TranscriptEntry["who"], text: string, final: boolean): void {
    const existing = this.transcript.find((e) => e.id === id);
    if (existing) {
      existing.text = text;
      existing.final = final || existing.final;
    } else this.transcript.push({ id, who, text, final });
    const logged = this.fullLog.get(id);
    if (logged) logged.text = text;
    else this.fullLog.set(id, { who, text, at: Date.now() });
    this.unsaved = true;
    this.writeLive();
    if (this.transcript.length > 60) this.transcript.splice(0, this.transcript.length - 60);
    this.opts.onTranscript([...this.transcript]);
  }

  /** Says once that the call is with the default agent because the asked-for one could not be reached. */
  private announceTarget(target: ChatTarget): void {
    if (!this.closed) this.opts.onTarget?.(target);
    // The task was reassigned, or a turn moved between the task and the chat: the header follows the agent.
    if (this.shownAgentId !== undefined && target.agentId !== this.shownAgentId && !this.closed && !target.fellBack) {
      this.opts.onAgentChange?.({ id: target.agentId, name: target.agentName });
    }
    this.shownAgentId = target.agentId;
    if (!target.fellBack || this.fellBackSaid || this.closed) return;
    this.fellBackSaid = true;
    const message = `Could not reach ${target.fellBack.from}; talking with ${target.agentName} instead.`;
    this.addNote(message);
    this.opts.onNotice?.(message);
    this.opts.onAgentChange?.({ id: target.agentId, name: target.agentName });
  }

  /** A note about turn `n` carries it in its id (`note-t<n>-…`). */
  private addNote(text: string, turnN?: number): void {
    this.upsert(`note-${turnN ? `t${turnN}-` : ""}${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, "note", text, true);
  }
}
