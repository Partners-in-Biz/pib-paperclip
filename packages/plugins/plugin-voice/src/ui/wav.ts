/** 16-bit mono PCM → WAV file bytes (44-byte header), for the `transcribe` action (`audio/wav`). */
import { TTS_SAMPLE_RATE } from "../limits.js";

export function encodeWav(samples: Int16Array, sampleRate = TTS_SAMPLE_RATE): ArrayBuffer {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i += 1) view.setInt16(44 + i * 2, samples[i]!, true);
  return buffer;
}

/**
 * PCM16 mono from one rate to a lower (or equal) one: a [1, 2, 1] / 4 smoothing pass against aliasing, then
 * linear interpolation. Speech needs nothing above 8 kHz, so 24 kHz to 16 kHz keeps what STT reads.
 */
export function resamplePcm16(samples: Int16Array, fromRate: number, toRate: number): Int16Array {
  if (fromRate === toRate || samples.length === 0) return samples;
  const n = samples.length;
  const at = (i: number) => samples[Math.min(n - 1, Math.max(0, i))]!;
  const smooth = toRate < fromRate;
  const value = (i: number) => (smooth ? (at(i - 1) + 2 * at(i) + at(i + 1)) / 4 : at(i));
  const outLength = Math.max(1, Math.floor((n * toRate) / fromRate));
  const out = new Int16Array(outLength);
  const step = fromRate / toRate;
  for (let j = 0; j < outLength; j += 1) {
    const pos = j * step;
    const i = Math.floor(pos);
    const frac = pos - i;
    const v = value(i) * (1 - frac) + value(i + 1) * frac;
    out[j] = Math.max(-32768, Math.min(32767, Math.round(v)));
  }
  return out;
}

/** Join PCM16 frames (as the mic capture delivers them) into one sample array. */
export function concatPcm16(frames: ArrayBuffer[]): Int16Array {
  const total = frames.reduce((sum, frame) => sum + frame.byteLength / 2, 0);
  const out = new Int16Array(total);
  let offset = 0;
  for (const frame of frames) {
    out.set(new Int16Array(frame), offset);
    offset += frame.byteLength / 2;
  }
  return out;
}
