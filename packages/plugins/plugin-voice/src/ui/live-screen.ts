/**
 * Opt-in screen share for a Gemini Live call (plan PAR-16196 T5, Q3). Screen only: no camera, no screen audio.
 * Frames are JPEG, longest edge at most SCREEN_MAX_EDGE px, at most one per SCREEN_FRAME_INTERVAL_MS. They go
 * to the call's transport and are never stored. When this is off, no frame goes out.
 */

/** At most one frame a second (plan: "<= 1/s"), measured between sends. */
export const SCREEN_FRAME_INTERVAL_MS = 1_000;
/** How often the capture checks for a frame due; small, so a frame goes soon after the second is up. */
export const SCREEN_TICK_MS = 250;
/** Longest edge of a sent frame, px. A smaller screen is sent at its own size. */
export const SCREEN_MAX_EDGE = 1_024;
export const SCREEN_JPEG_QUALITY = 0.7;
/**
 * An unchanged screen is not sent again every second (each frame costs tokens and fills the capped context), but
 * at least this often, so the model keeps a recent picture after the sliding window drops older frames.
 */
export const SCREEN_RESEND_MS = 5_000;

/** Why sharing stopped: the person's own toggle, a refused or failed prompt, the browser's stop bar, no support. */
export type ScreenStopReason = "user" | "denied" | "ended" | "unsupported";

export const SCREEN_NOTES: Record<Exclude<ScreenStopReason, "user">, string> = {
  denied: "Screen sharing was not started. The call continues.",
  ended: "Screen sharing stopped. The call continues.",
  unsupported: "This browser cannot share its screen. The call continues.",
};

/** Scales (w, h) down so the longest edge is at most `max`; never up. Whole pixels, at least 1. */
export function frameSize(width: number, height: number, max: number = SCREEN_MAX_EDGE): { width: number; height: number } {
  const longest = Math.max(width, height);
  const scale = longest > max ? max / longest : 1;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** One JPEG frame of the video as base64 (no `data:` prefix), or null when no picture is there yet. */
export type FrameGrabber = (video: HTMLVideoElement) => string | null;

export function canvasGrabber(doc: Document = document): FrameGrabber {
  const canvas = doc.createElement("canvas");
  return (video) => {
    if (!video.videoWidth || !video.videoHeight) return null;
    const size = frameSize(video.videoWidth, video.videoHeight);
    canvas.width = size.width;
    canvas.height = size.height;
    const g = canvas.getContext("2d");
    if (!g) return null;
    g.drawImage(video, 0, 0, size.width, size.height);
    const url = canvas.toDataURL("image/jpeg", SCREEN_JPEG_QUALITY);
    const comma = url.indexOf(",");
    // A browser that cannot encode JPEG falls back to PNG: send nothing rather than a mislabelled frame.
    return url.startsWith("data:image/jpeg") && comma > 0 ? url.slice(comma + 1) : null;
  };
}

export interface ScreenShareOptions {
  /** Sends one JPEG frame (base64) to the call. */
  sendFrame: (jpegBase64: string) => void;
  /** Once, when sharing stops for any reason but `stop()`. */
  onStop: (reason: Exclude<ScreenStopReason, "user">) => void;
  mediaDevices?: Pick<MediaDevices, "getDisplayMedia"> | null;
  grab?: FrameGrabber;
  createVideo?: () => HTMLVideoElement;
}

export class ScreenShare {
  private stream: MediaStream | null = null;
  private video: HTMLVideoElement | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastFrame: string | null = null;
  private lastSentAt = 0;
  private done = false;

  constructor(private readonly opts: ScreenShareOptions) {}

  get sharing(): boolean {
    return this.stream !== null && !this.done;
  }

  /**
   * Asks for a screen. Call it straight from the click handler: `getDisplayMedia` runs before any `await`, so the
   * browser sees the person's tap (rule PAR-6510). Resolves true once frames flow, false when it did not start.
   */
  start(): Promise<boolean> {
    const media = this.opts.mediaDevices === undefined ? (typeof navigator !== "undefined" ? navigator.mediaDevices : null) : this.opts.mediaDevices;
    if (!media || typeof media.getDisplayMedia !== "function") {
      this.end("unsupported");
      return Promise.resolve(false);
    }
    let request: Promise<MediaStream>;
    try {
      request = media.getDisplayMedia({ video: { frameRate: { ideal: 1, max: 5 } }, audio: false });
    } catch {
      this.end("denied");
      return Promise.resolve(false);
    }
    return request.then(
      (stream) => {
        if (this.done) {
          // Stopped (or the call moved off Gemini) while the prompt was open: hand the screen straight back.
          for (const track of stream.getTracks()) track.stop();
          return false;
        }
        this.begin(stream);
        return true;
      },
      () => {
        this.end("denied");
        return false;
      },
    );
  }

  /** The person turned it off, the call ended or left Gemini. No note. */
  stop(): void {
    this.done = true;
    this.release();
  }

  private begin(stream: MediaStream): void {
    this.stream = stream;
    const track = stream.getVideoTracks()[0];
    if (!track) {
      this.end("ended");
      return;
    }
    // The browser's own "Stop sharing" bar, or the shared window closing.
    track.addEventListener("ended", () => this.end("ended"));
    const video = this.opts.createVideo ? this.opts.createVideo() : document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    void Promise.resolve(video.play?.()).catch(() => undefined);
    this.video = video;
    const grab = this.opts.grab ?? canvasGrabber();
    this.timer = setInterval(() => this.tick(grab), SCREEN_TICK_MS);
  }

  private tick(grab: FrameGrabber): void {
    if (this.done || !this.video) return;
    const now = Date.now();
    if (now - this.lastSentAt < SCREEN_FRAME_INTERVAL_MS) return;
    let frame: string | null;
    try {
      frame = grab(this.video);
    } catch {
      frame = null;
    }
    if (!frame) return;
    if (frame === this.lastFrame && now - this.lastSentAt < SCREEN_RESEND_MS) return;
    this.lastFrame = frame;
    // The send time, after the encode: the next frame waits a full interval from here, so two sends are >= 1 s apart.
    this.lastSentAt = Date.now();
    this.opts.sendFrame(frame);
  }

  private end(reason: Exclude<ScreenStopReason, "user">): void {
    if (this.done) return;
    this.done = true;
    this.release();
    this.opts.onStop(reason);
  }

  private release(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    for (const track of this.stream?.getTracks() ?? []) {
      try {
        track.stop();
      } catch {
        // Already stopped.
      }
    }
    this.stream = null;
    if (this.video) this.video.srcObject = null;
    this.video = null;
    this.lastFrame = null;
  }
}
