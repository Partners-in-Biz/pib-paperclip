import { base64ToArrayBuffer, LIVE_SAMPLE_RATE } from "./audio.js";
import type { LiveSessionInfo } from "./live-session.js";
import type { LiveConfig, LiveTransport, LiveTransportEvents, LiveTransportState } from "./live-transport.js";

/** The xAI realtime protocol (session.update, binary audio frames, response.* events) behind `LiveTransport`. */
export class XaiLiveTransport implements LiveTransport {
  private ws: WebSocket | null = null;
  private events: LiveTransportEvents | null = null;
  private readonly replyText = new Map<string, string>();

  get state(): LiveTransportState {
    const ready = this.ws?.readyState;
    if (ready === WebSocket.OPEN) return "open";
    if (ready === WebSocket.CONNECTING) return "connecting";
    return "closed";
  }

  open(info: LiveSessionInfo, events: LiveTransportEvents): void {
    const ws = new WebSocket(info.url, [`xai-client-secret.${info.token}`]);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    this.events = events;
    ws.addEventListener("open", () => events.open());
    ws.addEventListener("message", (event) => this.onMessage(event, events));
    ws.addEventListener("error", () => events.fault());
    ws.addEventListener("close", (event) => events.close({ code: event.code, reason: event.reason, wasClean: event.wasClean }));
  }

  configure(config: LiveConfig): void {
    const info = config.info;
    const transcription: Record<string, unknown> = {};
    if (info.keyterms.length > 0) transcription.keyterms = info.keyterms.slice(0, 100);
    if (info.language) transcription.language_hint = info.language;
    this.sendJson({
      type: "session.update",
      session: {
        voice: info.voice,
        instructions: config.instructions,
        turn_detection: { type: "server_vad" },
        audio: {
          input: {
            format: { type: "audio/pcm", rate: LIVE_SAMPLE_RATE },
            transport: "binary",
            ...(Object.keys(transcription).length > 0 ? { transcription } : {}),
          },
          output: { format: { type: "audio/pcm", rate: LIVE_SAMPLE_RATE }, transport: "binary" },
        },
      },
    });
  }

  respond(instructions?: string): void {
    this.sendJson(instructions === undefined ? { type: "response.create" } : { type: "response.create", response: { instructions } });
  }

  sendAudio(pcm: ArrayBuffer): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(pcm);
  }

  sendUpdate(text: string): void {
    this.sendJson({
      type: "conversation.item.create",
      item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
    });
  }

  close(code?: number, reason?: string): void {
    try {
      if (code === undefined) this.ws?.close();
      else this.ws?.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  private sendJson(event: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(event));
  }

  private onMessage(event: MessageEvent, events: LiveTransportEvents): void {
    if (event.data instanceof ArrayBuffer) {
      events.audio(event.data);
      return;
    }
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(String(event.data)) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = String(msg.type ?? "");
    switch (type) {
      case "input_audio_buffer.speech_started":
        events.speechStarted();
        break;
      case "input_audio_buffer.speech_stopped":
        events.speechStopped();
        break;
      case "conversation.item.input_audio_transcription.completed":
      case "conversation.item.input_audio_transcription.updated": {
        const text = typeof msg.transcript === "string" ? msg.transcript : "";
        const itemId = typeof msg.item_id === "string" ? msg.item_id : `you-${Date.now()}`;
        events.transcriptIn(itemId, text, type.endsWith("completed"));
        break;
      }
      case "response.created":
        events.busy();
        break;
      case "response.output_audio.delta":
      case "response.audio.delta":
        // JSON audio (if the server ignores the binary transport).
        if (typeof msg.delta === "string") events.audio(base64ToArrayBuffer(msg.delta));
        break;
      case "response.output_audio_transcript.delta":
      case "response.audio_transcript.delta": {
        const id = `voice-${String(msg.response_id ?? msg.item_id ?? "")}`;
        const text = `${this.replyText.get(id) ?? ""}${String(msg.delta ?? "")}`;
        this.replyText.set(id, text);
        events.transcriptOut(id, text, false);
        break;
      }
      case "response.output_audio_transcript.done":
      case "response.audio_transcript.done": {
        const id = `voice-${String(msg.response_id ?? msg.item_id ?? "")}`;
        this.replyText.delete(id);
        if (typeof msg.transcript === "string") events.transcriptOut(id, msg.transcript, true);
        break;
      }
      case "response.done":
        events.idle();
        break;
      case "error": {
        const err = (msg.error ?? {}) as { message?: unknown; code?: unknown };
        events.error(typeof err.message === "string" ? err.message : "The voice service reported an error.", String(err.code ?? ""));
        break;
      }
      default:
        break;
    }
  }
}
