// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { MicCapture } from "../src/ui/audio.js";

describe("MicCapture", () => {
  it("releases the mic when stopped before the permission prompt resolves", async () => {
    const track = { stop: vi.fn() };
    let resolve!: (s: unknown) => void;
    Object.defineProperty(globalThis.navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: () => new Promise((r) => (resolve = r)) },
    });
    const mic = new MicCapture({} as AudioContext, () => undefined);
    const started = mic.start();
    mic.stop();
    resolve({ getTracks: () => [track] });
    await started;
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it("keeps sending frames while muted, as silence (Gemini closes a session with no client frames)", async () => {
    Object.defineProperty(globalThis.navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => ({ getTracks: () => [] }) },
    });
    const node = () => ({ connect: vi.fn(), disconnect: vi.fn() });
    const processor = { ...node(), onaudioprocess: null as null | ((e: unknown) => void) };
    const context = {
      sampleRate: 24000,
      destination: {},
      createMediaStreamSource: node,
      createScriptProcessor: () => processor,
      createGain: () => ({ ...node(), gain: { value: 1 } }),
    } as unknown as AudioContext;
    const frames: Array<[ArrayBuffer, number]> = [];
    const mic = new MicCapture(context, (pcm, lvl) => frames.push([pcm, lvl]));
    await mic.start();
    const speech = { inputBuffer: { getChannelData: () => new Float32Array(480).fill(0.5) } };
    processor.onaudioprocess!(speech);
    mic.muted = true;
    processor.onaudioprocess!(speech);
    expect(frames).toHaveLength(2);
    expect(new Int16Array(frames[0]![0]).some((s) => s !== 0)).toBe(true);
    expect(frames[1]![0].byteLength).toBe(960);
    expect(new Int16Array(frames[1]![0]).every((s) => s === 0)).toBe(true);
    expect(frames[1]![1]).toBe(0);
  });
});
