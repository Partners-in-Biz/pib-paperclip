// @vitest-environment jsdom
/**
 * The panel's Share screen toggle (plan PAR-16196 T5): only on Gemini with sharing allowed, capture asked inside the
 * tap, a denial or stopped share is a note and the call goes on, a "Sharing screen" pill, off at every call start.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const h = vi.hoisted(() => ({
  sessions: [] as Array<{ opts: Record<string, (...args: unknown[]) => unknown>; frames: string[]; stopped: number }>,
}));

vi.mock("../src/ui/actions.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/ui/actions.js")>();
  const answers: Record<string, unknown> = {
    "get-my-voice-mode": { mode: "classic", geminiConfigured: true, liveProvider: "gemini" },
    "live-session": { provider: "gemini", token: "t", url: "wss://g", voice: "Kore", language: "en", keyterms: [], screenShare: true },
  };
  const cache = new Map<string, (p?: unknown) => Promise<unknown>>();
  const useVoiceAction = (key: string) => {
    if (!cache.has(key)) cache.set(key, async () => answers[key] ?? {});
    return cache.get(key)!;
  };
  return { ...real, useVoiceAction };
});
vi.mock("../src/ui/live-session.js", () => ({
  LiveSession: class {
    frames: string[] = [];
    stopped = 0;
    constructor(public opts: Record<string, (...args: unknown[]) => unknown>) {
      h.sessions.push(this);
    }
    async start() {}
    stop() {
      this.stopped += 1;
    }
    setMuted() {}
    sendScreenFrame(frame: string) {
      this.frames.push(frame);
      return true;
    }
  },
}));
vi.mock("@paperclipai/plugin-sdk/ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@paperclipai/plugin-sdk/ui")>()),
  usePluginData: () => ({ data: null, loading: true, error: null, refresh: () => {} }),
}));

const { LivePanel } = await import("../src/ui/index.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

class FakeTrack {
  listeners: Array<() => void> = [];
  stop = vi.fn();
  addEventListener(_t: string, fn: () => void) {
    this.listeners.push(fn);
  }
  end() {
    for (const fn of this.listeners) fn();
  }
}
let track: FakeTrack;
let answer: "grant" | "deny";
const getDisplayMedia = vi.fn(() => {
  track = new FakeTrack();
  const stream = { getVideoTracks: () => [track], getTracks: () => [track] };
  return answer === "grant" ? Promise.resolve(stream) : Promise.reject(new DOMException("denied", "NotAllowedError"));
});

beforeEach(() => {
  Element.prototype.scrollTo = () => {};
  h.sessions.length = 0;
  answer = "grant";
  getDisplayMedia.mockClear();
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getDisplayMedia } });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => undefined);
  window.history.pushState({}, "", "/PAR/chats/pib");
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const path = String(url).replace(/^\/api/, "");
      if (path === `/companies/${COMPANY}/agents`) return Promise.resolve(json([{ id: "a-ceo", name: "PiB", role: "ceo", status: "idle" }]));
      return Promise.resolve(json({}));
    }),
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const flush = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
const audioContext = { state: "running", close: vi.fn(async () => undefined), resume: vi.fn(async () => undefined) } as unknown as AudioContext;
const mount = async () => {
  await act(() => root.render(<LivePanel companyId={COMPANY} userId="u1" audioContext={audioContext} wakeLock={null} wakeNotice={null} onClose={() => {}} onSwitch={() => {}} />));
  await flush();
};
const toggle = () => document.querySelector<HTMLButtonElement>('button[data-pib-voice="share-screen"]');
const pill = () => document.querySelector('[data-pib-voice="sharing-screen"]');
const session = () => h.sessions.at(-1)!;
const available = (v: boolean) => act(async () => void session().opts.onScreenShare!(v));

describe("LivePanel screen share", () => {
  it("no toggle until the session says the call is on Gemini with sharing allowed; off at call start", async () => {
    await mount();
    expect(h.sessions).toHaveLength(1);
    expect(toggle()).toBeNull();
    await available(true);
    expect(toggle()?.getAttribute("aria-label")).toBe("Share screen");
    expect(toggle()?.getAttribute("aria-pressed")).toBe("false");
    expect(pill()).toBeNull();
    await available(false);
    expect(toggle()).toBeNull();
  });

  it("asks for the screen inside the tap, then shows the pill and sends frames to the call", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({ drawImage: vi.fn() }) as never);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(() => "data:image/jpeg;base64,QUJD");
    await mount();
    await available(true);
    vi.useFakeTimers();
    try {
      act(() => toggle()!.click());
      // Synchronously, in the click (rule PAR-6510): no await between the tap and the prompt.
      expect(getDisplayMedia).toHaveBeenCalledTimes(1);
      await flush();
      expect(pill()?.textContent).toContain("Sharing screen");
      expect(toggle()?.getAttribute("aria-label")).toBe("Stop sharing screen");
      // jsdom video has no size: give it one so a frame can be drawn.
      Object.defineProperty(HTMLVideoElement.prototype, "videoWidth", { configurable: true, get: () => 1920 });
      Object.defineProperty(HTMLVideoElement.prototype, "videoHeight", { configurable: true, get: () => 1080 });
      await act(async () => {
        vi.advanceTimersByTime(3_000);
      });
      expect(session().frames.length).toBeGreaterThan(0);
      expect(session().frames.length).toBeLessThanOrEqual(3);
      // Turning it off: no pill, no more frames, no note.
      act(() => toggle()!.click());
      const sent = session().frames.length;
      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
      expect(session().frames.length).toBe(sent);
      expect(pill()).toBeNull();
      expect(track.stop).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      delete (HTMLVideoElement.prototype as { videoWidth?: number }).videoWidth;
      delete (HTMLVideoElement.prototype as { videoHeight?: number }).videoHeight;
    }
  });

  it("a refused prompt is a note and the call goes on", async () => {
    answer = "deny";
    await mount();
    await available(true);
    act(() => toggle()!.click());
    await flush();
    expect(pill()).toBeNull();
    expect(document.body.textContent).toContain("Screen sharing was not started. The call continues.");
    expect(session().stopped).toBe(0);
    expect(document.querySelector('button[aria-label="End call"]')).not.toBeNull();
    expect(toggle()?.getAttribute("aria-pressed")).toBe("false");
  });

  it("the browser's stop bar turns it off with a note; the call goes on", async () => {
    await mount();
    await available(true);
    act(() => toggle()!.click());
    await flush();
    expect(pill()).not.toBeNull();
    await act(async () => track.end());
    expect(pill()).toBeNull();
    expect(document.body.textContent).toContain("Screen sharing stopped. The call continues.");
    expect(session().stopped).toBe(0);
  });

  it("the call leaving Gemini stops the share with a note and hides the toggle", async () => {
    await mount();
    await available(true);
    act(() => toggle()!.click());
    await flush();
    await available(false);
    expect(pill()).toBeNull();
    expect(toggle()).toBeNull();
    expect(track.stop).toHaveBeenCalled();
    expect(document.body.textContent).toContain("Screen sharing stopped: this call is no longer on Gemini Live.");
  });
});
