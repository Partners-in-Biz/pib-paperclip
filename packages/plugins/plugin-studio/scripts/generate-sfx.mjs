/**
 * Deterministic CC0 SFX synthesizer for Studio's bundled `pib-sfx` pack (48 kHz 16-bit stereo WAV).
 * Pure Node (zero deps, seeded PRNG): re-running produces byte-identical WAV files.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SR = 48000;
const OUT = fileURLToPath(new URL("../sfx/pib-sfx", import.meta.url));
mkdirSync(OUT, { recursive: true });

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function writeWav(name, durationSec, render) {
  const n = Math.max(1, Math.round(durationSec * SR));
  const dataBytes = n * 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(2, 22); // stereo
  buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataBytes, 40);
  const rand = mulberry32(name.split("").reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7));
  const samples = render(n, rand);
  for (let i = 0; i < n; i++) {
    const l = Math.max(-1, Math.min(1, samples[i * 2] ?? 0));
    const r = Math.max(-1, Math.min(1, samples[i * 2 + 1] ?? l));
    buf.writeInt16LE(Math.round(l * 32767), 44 + i * 4);
    buf.writeInt16LE(Math.round(r * 32767), 44 + i * 4 + 2);
  }
  writeFileSync(join(OUT, `${name}.wav`), buf);
}

/** Simple one-pole bandpass noise sweep for crisp whooshes/swishes. */
function makeWhoosh(dur, fStart, fPeak, fEnd, gain = 0.72) {
  return (n, rand) => {
    const out = new Float32Array(n * 2);
    let lpL = 0, lpR = 0, hpL = 0, hpR = 0;
    for (let i = 0; i < n; i++) {
      const p = i / n;
      const env = Math.sin(Math.PI * p) ** 1.6;
      const freq = p < 0.45 ? fStart + (fPeak - fStart) * (p / 0.45) : fPeak + (fEnd - fPeak) * ((p - 0.45) / 0.55);
      const a = Math.min(0.95, (2 * Math.PI * freq) / SR);
      const nL = rand() * 2 - 1;
      const nR = rand() * 2 - 1;
      lpL += a * (nL - lpL);
      lpR += a * (nR - lpR);
      hpL += (a * 0.25) * (lpL - hpL);
      hpR += (a * 0.25) * (lpR - hpR);
      const pan = 0.25 * Math.cos(Math.PI * p);
      out[i * 2] = (lpL - hpL) * env * gain * (1 - pan);
      out[i * 2 + 1] = (lpR - hpR) * env * gain * (1 + pan);
    }
    return out;
  };
}

/** Pitch-swept sine/triangle pop or click. */
function makePop(dur, f0, f1, decay, gain = 0.75, clickNoise = 0) {
  return (n, rand) => {
    const out = new Float32Array(n * 2);
    let phase = 0;
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      const p = i / n;
      const f = f0 * Math.pow(f1 / f0, Math.min(1, p * 1.4));
      phase += (2 * Math.PI * f) / SR;
      const attack = Math.min(1, t / 0.0025);
      const env = attack * Math.exp(-t * decay);
      const noise = clickNoise > 0 && t < 0.012 ? (rand() * 2 - 1) * clickNoise * Math.exp(-t * 320) : 0;
      const s = (Math.sin(phase) + noise) * env * gain;
      out[i * 2] = s;
      out[i * 2 + 1] = s;
    }
    return out;
  };
}

/** Harmonic bell / sparkle chime. */
function makeChime(dur, freqs, decay, gain = 0.5) {
  return (n) => {
    const out = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      const attack = Math.min(1, t / 0.004);
      let sL = 0, sR = 0;
      freqs.forEach(([f, amp, detune], k) => {
        const env = attack * Math.exp(-t * (decay + k * 1.8));
        sL += Math.sin(2 * Math.PI * f * t) * amp * env;
        sR += Math.sin(2 * Math.PI * (f + detune) * t) * amp * env;
      });
      out[i * 2] = sL * gain;
      out[i * 2 + 1] = sR * gain;
    }
    return out;
  };
}

writeWav("whoosh-fast", 0.28, makeWhoosh(0.28, 350, 2800, 450, 0.78));
writeWav("whoosh-soft", 0.45, makeWhoosh(0.45, 220, 1400, 260, 0.65));
writeWav("swish-up", 0.24, makeWhoosh(0.24, 500, 4200, 1800, 0.7));
writeWav("swoosh-deep", 0.55, makeWhoosh(0.55, 140, 820, 120, 0.85));
writeWav("pop-crisp", 0.12, makePop(0.12, 240, 920, 38, 0.82, 0.15));
writeWav("pop-soft", 0.14, makePop(0.14, 180, 520, 28, 0.72, 0.05));
writeWav("click-ui", 0.06, makePop(0.06, 1800, 600, 95, 0.65, 0.35));
writeWav("tap-wood", 0.09, makePop(0.09, 680, 320, 62, 0.75, 0.2));
writeWav("shutter", 0.14, (n, rand) => {
  const out = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const b1 = t < 0.025 ? Math.exp(-t * 180) : 0;
    const b2 = t > 0.045 && t < 0.09 ? Math.exp(-(t - 0.045) * 140) : 0;
    const s = (rand() * 2 - 1) * (b1 * 0.7 + b2 * 0.55) + Math.sin(2 * Math.PI * 1100 * t) * (b1 + b2) * 0.25;
    out[i * 2] = s;
    out[i * 2 + 1] = s;
  }
  return out;
});
writeWav("boom-sub", 0.75, makePop(0.75, 130, 38, 5.2, 0.9, 0.25));
writeWav("hit-impact", 0.42, (n, rand) => {
  const out = new Float32Array(n * 2);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const f = 190 * Math.exp(-t * 9) + 42;
    phase += (2 * Math.PI * f) / SR;
    const body = Math.sin(phase) * Math.exp(-t * 7.5) * 0.85;
    const snap = (rand() * 2 - 1) * Math.exp(-t * 45) * 0.55;
    const s = Math.tanh((body + snap) * 1.4) * 0.85;
    out[i * 2] = s;
    out[i * 2 + 1] = s;
  }
  return out;
});
writeWav("riser-short", 0.9, (n, rand) => {
  const out = new Float32Array(n * 2);
  let phase = 0, lp = 0;
  for (let i = 0; i < n; i++) {
    const p = i / n;
    const env = Math.pow(p, 2.2) * (p > 0.94 ? (1 - p) / 0.06 : 1);
    const f = 160 + 1600 * Math.pow(p, 2.5);
    phase += (2 * Math.PI * f) / SR;
    const a = Math.min(0.95, (2 * Math.PI * (300 + 4500 * p * p)) / SR);
    lp += a * ((rand() * 2 - 1) - lp);
    const s = (Math.sin(phase) * 0.45 + lp * 0.55) * env * 0.8;
    out[i * 2] = s;
    out[i * 2 + 1] = s;
  }
  return out;
});
writeWav("chime-ding", 0.65, makeChime(0.65, [[1046.5, 0.6, 1.2], [2093, 0.28, -1.5], [3136, 0.12, 2.1]], 5.5, 0.65));
writeWav("notify-spark", 0.42, (n) => {
  const out = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const n1 = t < 0.18 ? Math.sin(2 * Math.PI * 880 * t) * Math.exp(-t * 14) : 0;
    const n2 = t >= 0.09 ? Math.sin(2 * Math.PI * 1318.5 * (t - 0.09)) * Math.exp(-(t - 0.09) * 10) : 0;
    const s = (n1 * 0.55 + n2 * 0.65) * Math.min(1, t / 0.004);
    out[i * 2] = s;
    out[i * 2 + 1] = s;
  }
  return out;
});
writeWav("glitch-zap", 0.22, (n, rand) => {
  const out = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const gate = Math.floor(t * 90) % 2 === 0 ? 1 : 0.25;
    const f = 1400 - 1100 * (i / n) + (Math.floor(t * 60) % 3) * 260;
    const sq = Math.sign(Math.sin(2 * Math.PI * f * t)) * 0.4;
    const nz = (rand() * 2 - 1) * 0.35;
    const env = Math.exp(-t * 12) * gate;
    out[i * 2] = (sq + nz) * env * 0.65;
    out[i * 2 + 1] = (sq - nz) * env * 0.65;
  }
  return out;
});
writeWav("typewriter-tick", 0.05, makePop(0.05, 2400, 900, 120, 0.62, 0.45));

console.log("Generated 16 CC0 SFX WAVs in", OUT);
