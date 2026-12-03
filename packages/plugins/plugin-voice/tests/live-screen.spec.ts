// @vitest-environment jsdom
/** Screen share capture (plan PAR-16196 T5): the prompt, JPEG frames at <= 1024 px and <= 1/s, and every way it stops. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canvasGrabber, frameSize, SCREEN_FRAME_INTERVAL_MS, SCREEN_JPEG_QUALITY, SCREEN_MAX_EDGE, SCREEN_RESEND_MS, SCREEN_TICK_MS, ScreenShare } from "../src/ui/live-screen.js";

class FakeTrack {
  stopped = false;
  listeners: Array<() => void> = [];
  stop = vi.fn(() => {
    this.stopped = true;
  });
  addEventListener(_type: string, fn: () => void) {
    this.listeners.push(fn);
  }
  /** The browser's "Stop sharing" bar. */
  end() {
    for (const fn of this.listeners) fn();
  }
}

function fakeStream() {
  const track = new FakeTrack();
  const stream = { getVideoTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
  return { stream, track };
}

const video = () => ({ muted: false, playsInline: false, srcObject: null, play: vi.fn(async () => undefined), videoWidth: 1920, videoHeight: 1080 }) as unknown as HTMLVideoElement;

function share(opts: { grant?: boolean; grab?: () => string | null } = {}) {
  const { stream, track } = fakeStream();
  const getDisplayMedia = vi.fn((_constraints?: DisplayMediaStreamOptions) => (opts.grant === false ? Promise.reject(new DOMException("Permission denied", "NotAllowedError")) : Promise.resolve(stream)));
  const sent: string[] = [];
  const onStop = vi.fn();
  let n = 0;
  const s = new ScreenShare({
    sendFrame: (f) => sent.push(f),
    onStop,
    mediaDevices: { getDisplayMedia } as never,
    grab: opts.grab ?? (() => `frame-${(n += 1)}`),
    createVideo: video,
  });
  return { s, getDisplayMedia, sent, onStop, track };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("frameSize", () => {
  it("scales the longest edge down to 1024 and never up", () => {
    expect(SCREEN_MAX_EDGE).toBe(1024);
    expect(frameSize(1920, 1080)).toEqual({ width: 1024, height: 576 });
    expect(frameSize(1080, 1920)).toEqual({ width: 576, height: 1024 });
    expect(frameSize(3840, 2160)).toEqual({ width: 1024, height: 576 });
    expect(frameSize(800, 600)).toEqual({ width: 800, height: 600 });
    expect(frameSize(1024, 1024)).toEqual({ width: 1024, height: 1024 });
  });
});

describe("canvasGrabber", () => {
  it("draws at <= 1024 px and encodes JPEG, base64 without the data: prefix", () => {
    const drawImage = vi.fn();
    const sizes: Array<[number, number]> = [];
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
      return { drawImage } as never;
    });
    const toDataURL = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(function (this: HTMLCanvasElement) {
      sizes.push([this.width, this.height]);
      return "data:image/jpeg;base64,QUJD";
    });
    const grab = canvasGrabber();
    expect(grab(video())).toBe("QUJD");
    expect(toDataURL).toHaveBeenCalledWith("image/jpeg", SCREEN_JPEG_QUALITY);
    expect(sizes).toEqual([[1024, 576]]);
    expect(drawImage.mock.calls[0]!.slice(1)).toEqual([0, 0, 1024, 576]);
  });

  it("sends nothing when the browser cannot encode JPEG, or no picture is there yet", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({ drawImage: vi.fn() }) as never);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(() => "data:image/png;base64,QUJD");
    const grab = canvasGrabber();
    expect(grab(video())).toBeNull();
    expect(grab({ ...video(), videoWidth: 0, videoHeight: 0 } as HTMLVideoElement)).toBeNull();
  });
});

describe("ScreenShare", () => {
  it("asks for the screen synchronously inside start(): screen only, no audio", () => {
    const { s, getDisplayMedia } = share();
    void s.start();
    // No await in between: a browser gesture check would still see the tap (rule PAR-6510).
    expect(getDisplayMedia).toHaveBeenCalledTimes(1);
    expect(getDisplayMedia.mock.calls[0]![0]).toMatchObject({ audio: false });
    s.stop();
  });

  it("sends at most one frame a second (fake clock), the first one soon after the grant", async () => {
    const { s, sent } = share();
    expect(await s.start()).toBe(true);
    expect(s.sharing).toBe(true);
    vi.advanceTimersByTime(SCREEN_TICK_MS);
    expect(sent).toEqual(["frame-1"]);
    vi.advanceTimersByTime(10 * SCREEN_FRAME_INTERVAL_MS - SCREEN_TICK_MS);
    expect(sent).toHaveLength(10);
    s.stop();
  });

  it("two sends are a full second apart even when encoding a frame takes time", async () => {
    const at: number[] = [];
    // Each encode takes 60 or 300 ms of clock time, as a canvas JPEG encode can on a slow phone.
    let n = 0;
    const { s } = share({
      grab: () => {
        vi.setSystemTime(Date.now() + ((n += 1) % 2 ? 300 : 60));
        at.push(Date.now());
        return `f${n}`;
      },
    });
    const sentAt: number[] = [];
    (s as unknown as { opts: { sendFrame: (f: string) => void } }).opts.sendFrame = () => void sentAt.push(Date.now());
    await s.start();
    vi.advanceTimersByTime(20_000);
    expect(sentAt.length).toBeGreaterThanOrEqual(15);
    const gaps = sentAt.slice(1).map((t, i) => t - sentAt[i]!);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(SCREEN_FRAME_INTERVAL_MS);
    s.stop();
  });

  it("an unchanged screen goes again only every 5 s", async () => {
    const { s, sent } = share({ grab: () => "same" });
    await s.start();
    vi.advanceTimersByTime(10_000);
    // t = 0.25 s, 5.25 s; the next would be 10.25 s.
    expect(SCREEN_RESEND_MS).toBe(5_000);
    expect(sent).toEqual(["same", "same"]);
    s.stop();
  });

  it("sends nothing when off: never started, or after stop()", async () => {
    const off = share();
    vi.advanceTimersByTime(30_000);
    expect(off.getDisplayMedia).not.toHaveBeenCalled();
    expect(off.sent).toHaveLength(0);

    const { s, sent, track, onStop } = share();
    await s.start();
    vi.advanceTimersByTime(3_000);
    expect(sent).toHaveLength(3);
    s.stop();
    vi.advanceTimersByTime(30_000);
    expect(sent).toHaveLength(3);
    expect(track.stop).toHaveBeenCalled();
    expect(s.sharing).toBe(false);
    // The person's own stop needs no note.
    expect(onStop).not.toHaveBeenCalled();
  });

  it("a refused prompt: denied once, false, no frames", async () => {
    const { s, sent, onStop } = share({ grant: false });
    expect(await s.start()).toBe(false);
    vi.advanceTimersByTime(5_000);
    expect(sent).toHaveLength(0);
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledWith("denied");
  });

  it("a getDisplayMedia that throws at once is a denial too", async () => {
    const onStop = vi.fn();
    const s = new ScreenShare({
      sendFrame: vi.fn(),
      onStop,
      mediaDevices: {
        getDisplayMedia: () => {
          throw new TypeError("not in a gesture");
        },
      } as never,
    });
    expect(await s.start()).toBe(false);
    expect(onStop).toHaveBeenCalledWith("denied");
  });

  it("the browser's stop bar ends it with a note and frames stop", async () => {
    const { s, sent, onStop, track } = share();
    await s.start();
    vi.advanceTimersByTime(2_000);
    track.end();
    vi.advanceTimersByTime(10_000);
    expect(sent).toHaveLength(2);
    expect(onStop).toHaveBeenCalledWith("ended");
    expect(track.stop).toHaveBeenCalled();
  });

  it("no getDisplayMedia (a phone browser): unsupported, no throw", async () => {
    const onStop = vi.fn();
    const s = new ScreenShare({ sendFrame: vi.fn(), onStop, mediaDevices: null });
    expect(await s.start()).toBe(false);
    expect(onStop).toHaveBeenCalledWith("unsupported");
  });

  it("stopped while the prompt is open: the granted screen is handed straight back", async () => {
    const { s, sent, track } = share();
    const started = s.start();
    s.stop();
    expect(await started).toBe(false);
    expect(track.stop).toHaveBeenCalled();
    vi.advanceTimersByTime(5_000);
    expect(sent).toHaveLength(0);
  });
});
