import { base64ToArrayBuffer, LIVE_SAMPLE_RATE } from "./audio.js";
import type { LiveSessionInfo } from "./live-session.js";
import type { LiveConfig, LiveToolCall, LiveTransport, LiveTransportEvents, LiveTransportState } from "./live-transport.js";

/** Google closes a Live session after about 120 s without a client frame (T0, PAR-16210: 1008 inactivity). */
export const GEMINI_KEEPALIVE_CHECK_MS = 5_000;
/** With no frame sent for this long, a short silence frame goes out: the longest gap stays under 15 s. */
export const GEMINI_KEEPALIVE_IDLE_MS = 10_000;
const MIC_MIME = `audio/pcm;rate=${LIVE_SAMPLE_RATE}`;
/** 100 ms of 24 kHz PCM16 silence. */
const SILENCE_BYTES = (LIVE_SAMPLE_RATE / 10) * 2;

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

type Json = Record<string, unknown>;

/** Transcript ids must not repeat across the sockets of one call (a resume opens a new transport). */
let socketSeq = 0;

/** Google's `goAway.timeLeft` is a protobuf duration string such as "50s" or "1.5s". */
export function durationMs(value: unknown): number | null {
  const m = typeof value === "string" ? /^(\d+(?:\.\d+)?)s$/.exec(value.trim()) : null;
  return m ? Math.round(Number(m[1]) * 1000) : null;
}

const obj = (value: unknown): Json | null => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null);

/** The function calls in a `toolCall` frame; a call without an id or a name is dropped. */
export function toolCalls(frame: Json): LiveToolCall[] {
  const list = Array.isArray(frame.functionCalls) ? frame.functionCalls : [];
  const out: LiveToolCall[] = [];
  for (const raw of list) {
    const call = obj(raw);
    if (!call || typeof call.id !== "string" || typeof call.name !== "string" || !call.id || !call.name) continue;
    out.push({ id: call.id, name: call.name, args: obj(call.args) ?? {} });
  }
  return out;
}

/**
 * Gemini Live (BidiGenerateContentConstrained) behind `LiveTransport` (plan PAR-16196, Approach and T3a).
 * The token locks model, voice, VAD, transcription, context compression and tools; the browser sends only
 * `systemInstruction` and `sessionResumption`. Audio both ways is PCM16 at 24 kHz, base64 in JSON.
 * The resume handle stays in this object's memory: never logged, stored or sent to our worker.
 */
export class GeminiLiveTransport implements LiveTransport {
  private ws: WebSocket | null = null;
  private events: LiveTransportEvents | null = null;
  private setupSent = false;
  private setupDone = false;
  /** Client frames that wait for `setupComplete` (the greeting is asked for right after the setup). */
  private outbox: Json[] = [];
  /** `[Update]` and replay texts; they go out with the next `respond()` as one user turn. */
  private pendingTexts: string[] = [];
  private busy = false;
  private inN = 0;
  private inText = "";
  private outN = 0;
  private outText = "";
  private lastSentAt = 0;
  private keepAlive: ReturnType<typeof setInterval> | null = null;
  private handle: string | null = null;
  private readonly ids = `g${(socketSeq += 1)}`;

  get state(): LiveTransportState {
    const ready = this.ws?.readyState;
    if (ready === WebSocket.OPEN) return this.setupDone ? "open" : "connecting";
    if (ready === WebSocket.CONNECTING) return "connecting";
    return "closed";
  }

  /** The latest `sessionResumptionUpdate.newHandle` (T3b resumes with it). Memory only. */
  get resumeHandle(): string | null {
    return this.handle;
  }

  open(info: LiveSessionInfo, events: LiveTransportEvents): void {
    // The token goes in the URL Google asks for; this URL is never logged.
    const url = `${info.url}${info.url.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(info.token)}`;
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    this.events = events;
    ws.addEventListener("open", () => events.open());
    ws.addEventListener("message", (event) => this.onMessage(event.data, events));
    ws.addEventListener("error", () => events.fault());
    ws.addEventListener("close", (event) => {
      this.stopKeepAlive();
      events.close({ code: event.code, reason: event.reason, wasClean: event.wasClean });
    });
  }

  /**
   * The setup frame, once per socket: `systemInstruction` and `sessionResumption`, nothing else. A resume sends
   * the last handle (plan A, T0 checks 5-7); the transport keeps it until the server sends a newer one.
   */
  configure(config: LiveConfig): void {
    if (this.setupSent || this.ws?.readyState !== WebSocket.OPEN) return;
    this.setupSent = true;
    const handle = config.resumeHandle || null;
    if (handle) this.handle = handle;
    this.send({ setup: { systemInstruction: { parts: [{ text: config.instructions }] }, sessionResumption: handle ? { handle } : {} } });
  }

  respond(instructions?: string): void {
    const texts = this.pendingTexts.splice(0);
    if (instructions !== undefined) texts.push(instructions);
    if (texts.length === 0) return;
    this.queue({ clientContent: { turns: [{ role: "user", parts: texts.map((text) => ({ text })) }], turnComplete: true } });
    this.markBusy();
  }

  sendAudio(pcm: ArrayBuffer): void {
    if (!this.setupDone) return;
    this.send({ realtimeInput: { audio: { data: arrayBufferToBase64(pcm), mimeType: MIC_MIME } } });
  }

  /** A screen frame (plan T5): `realtimeInput.video`, JPEG. Dropped until `setupComplete`, never queued. */
  sendVideo(jpegBase64: string): void {
    if (!this.setupDone || !jpegBase64) return;
    this.send({ realtimeInput: { video: { data: jpegBase64, mimeType: "image/jpeg" } } });
  }

  sendUpdate(text: string): void {
    this.pendingTexts.push(text);
  }

  /** Quiet background context (`turnComplete: false`): keeps Gemini aware of live lookups without interrupting. */
  sendContext(text: string): void {
    if (!this.setupDone || !text.trim()) return;
    this.send({ clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: false } });
  }

  /** `toolResponse` for one function call; sent at once (the model waits for it). */
  sendToolResponse(id: string, name: string, response: Record<string, unknown>): void {
    this.queue({ toolResponse: { functionResponses: [{ id, name, response }] } });
  }

  close(code?: number, reason?: string): void {
    this.stopKeepAlive();
    try {
      if (code === undefined) this.ws?.close();
      else this.ws?.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  private queue(frame: Json): void {
    if (this.setupDone) this.send(frame);
    else this.outbox.push(frame);
  }

  private send(frame: Json): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(frame));
    this.lastSentAt = Date.now();
  }

  /** A muted mic already sends silence; this covers a mic that stops (a held phone call, a suspended context). */
  private startKeepAlive(): void {
    this.stopKeepAlive();
    this.keepAlive = setInterval(() => {
      if (Date.now() - this.lastSentAt >= GEMINI_KEEPALIVE_IDLE_MS) this.sendAudio(new ArrayBuffer(SILENCE_BYTES));
    }, GEMINI_KEEPALIVE_CHECK_MS);
  }

  private stopKeepAlive(): void {
    if (this.keepAlive !== null) clearInterval(this.keepAlive);
    this.keepAlive = null;
  }

  private markBusy(): void {
    if (this.busy) return;
    this.busy = true;
    this.events?.busy();
  }

  private onMessage(data: unknown, events: LiveTransportEvents): void {
    let msg: Json | null;
    try {
      // Google sends JSON in binary frames to browsers; `binaryType` makes them ArrayBuffers (tag check: any realm).
      const binary = Object.prototype.toString.call(data) === "[object ArrayBuffer]";
      const text = typeof data === "string" ? data : binary ? new TextDecoder().decode(data as ArrayBuffer) : "";
      msg = obj(JSON.parse(text));
    } catch {
      return;
    }
    if (!msg) return;
    if (msg.setupComplete !== undefined) {
      this.setupDone = true;
      this.lastSentAt = Date.now();
      this.startKeepAlive();
      events.ready();
      for (const frame of this.outbox.splice(0)) this.send(frame);
    }
    const resumption = obj(msg.sessionResumptionUpdate);
    if (resumption && typeof resumption.newHandle === "string" && resumption.newHandle && resumption.resumable !== false) {
      this.handle = resumption.newHandle;
    }
    const activity = obj(msg.voiceActivity);
    if (activity?.type === "ACTIVITY_START") events.speechStarted();
    const content = obj(msg.serverContent);
    if (content) this.onContent(content, events);
    if (activity?.type === "ACTIVITY_END") events.speechStopped();
    if (msg.goAway !== undefined) events.goAway?.(durationMs(obj(msg.goAway)?.timeLeft));
    const toolCall = obj(msg.toolCall);
    if (toolCall) for (const call of toolCalls(toolCall)) events.toolCall?.(call);
    // `usageMetadata` is not used for money (plan Approach, alternative b).
  }

  private onContent(content: Json, events: LiveTransportEvents): void {
    const heard = obj(content.inputTranscription);
    if (heard && typeof heard.text === "string" && heard.text) {
      this.inText += heard.text;
      events.transcriptIn(`you-${this.ids}-${this.inN}`, this.inText.trim(), false);
    }
    const turn = obj(content.modelTurn);
    const said = obj(content.outputTranscription);
    if (turn || (said && typeof said.text === "string")) {
      // The model answers: what the person said is settled.
      this.settleInput(events);
      this.markBusy();
    }
    const parts = Array.isArray(turn?.parts) ? turn.parts : [];
    for (const part of parts) {
      const inline = obj(obj(part)?.inlineData);
      if (!inline || typeof inline.data !== "string" || !String(inline.mimeType ?? "").startsWith("audio/pcm")) continue;
      const rate = Number(/rate=(\d+)/.exec(String(inline.mimeType))?.[1] ?? LIVE_SAMPLE_RATE);
      events.audio(base64ToArrayBuffer(inline.data), rate);
    }
    if (said && typeof said.text === "string" && said.text) {
      this.outText += said.text;
      events.transcriptOut(`voice-${this.ids}-${this.outN}`, this.outText.trim(), false);
    }
    if (content.interrupted === true) {
      this.settleOutput(events);
      events.interrupted();
    }
    if (content.turnComplete === true) {
      this.settleInput(events);
      this.settleOutput(events);
      // `interactionStatus` comes only here (T0 check 8). IN_PROGRESS: the model is not done with this exchange.
      if (content.interactionStatus === "IN_PROGRESS") {
        this.markBusy();
      } else {
        this.busy = false;
        events.idle();
      }
    }
  }

  private settleInput(events: LiveTransportEvents): void {
    const text = this.inText.trim();
    this.inText = "";
    if (!text) return;
    events.transcriptIn(`you-${this.ids}-${this.inN}`, text, true);
    this.inN += 1;
  }

  private settleOutput(events: LiveTransportEvents): void {
    const text = this.outText.trim();
    this.outText = "";
    if (!text) return;
    events.transcriptOut(`voice-${this.ids}-${this.outN}`, text, true);
    this.outN += 1;
  }
}
