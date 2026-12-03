#!/usr/bin/env python3
"""Write placeholder inputs for a smoke render into <out_dir>.

Poses: idle / talk / point / wave on one shared 600x1200 canvas (feet at the
same spot), the registration the real turnaround-kit PNGs must follow.
Prop: a 120x75 cm desk with a laptop. Audio: a voice-like narration stand-in
(4 phrases with pauses, 44.1 kHz on purpose so the rig's 48 kHz resample is
exercised) and a 4 s pad loop for music. Deterministic: no randomness.
Swap all of these for real brand poses, Gemini TTS and Lyria music.
"""
from __future__ import annotations

import math
import os
import sys
import wave

import numpy as np
from PIL import Image, ImageDraw

CW, CH, FEET = 600, 1200, 1180
SKIN, BODY, LEGS, INK = (241, 194, 150, 255), (20, 184, 166, 255), (30, 41, 59, 255), (15, 23, 42, 255)


def figure(arm: str, mouth_open: bool) -> Image.Image:
    im = Image.new("RGBA", (CW, CH), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    cx = CW // 2
    d.rounded_rectangle((cx - 70, 700, cx - 12, FEET), 24, fill=LEGS)      # legs
    d.rounded_rectangle((cx + 12, 700, cx + 70, FEET), 24, fill=LEGS)
    d.rounded_rectangle((cx - 120, 360, cx + 120, 740), 60, fill=BODY)     # torso
    d.text((cx - 62, 520), "PLACEHOLDER", fill=INK)
    d.line((cx - 120, 400, cx - 170, 640), fill=BODY, width=44)            # left arm down
    if arm == "point":
        d.line((cx + 120, 400, cx + 260, 330), fill=BODY, width=44)
        d.ellipse((cx + 238, 306, cx + 286, 354), fill=SKIN)
    elif arm == "wave":
        d.line((cx + 120, 400, cx + 200, 180), fill=BODY, width=44)
        d.ellipse((cx + 174, 140, cx + 230, 196), fill=SKIN)
    else:
        d.line((cx + 120, 400, cx + 170, 640), fill=BODY, width=44)
    d.ellipse((cx - 110, 120, cx + 110, 340), fill=SKIN)                   # head
    d.ellipse((cx - 55, 200, cx - 25, 232), fill=INK)
    d.ellipse((cx + 25, 200, cx + 55, 232), fill=INK)
    if mouth_open:
        d.ellipse((cx - 30, 262, cx + 30, 310), fill=INK)
    else:
        d.arc((cx - 40, 250, cx + 40, 300), 20, 160, fill=INK, width=8)
    return im


def desk() -> Image.Image:
    im = Image.new("RGBA", (480, 300), (0, 0, 0, 0))   # 120x75 cm at 4 px/cm
    d = ImageDraw.Draw(im)
    d.rectangle((0, 40, 479, 70), fill=(120, 84, 52, 255))
    d.rectangle((20, 70, 50, 299), fill=(92, 64, 40, 255))
    d.rectangle((430, 70, 460, 299), fill=(92, 64, 40, 255))
    d.polygon([(170, 40), (310, 40), (290, 0), (190, 0)], fill=(148, 163, 184, 255))
    return im


def write_wav(path: str, data: np.ndarray, sr: int) -> None:
    pcm = (np.clip(data, -1, 1) * 32767).astype("<i2")
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm.tobytes())


def narration(sr: int = 44100) -> np.ndarray:
    """Four phrases of syllable bursts (glottal pulse + vowel formants), 0.5 s gaps."""
    phrases = [7, 9, 6, 10]
    out = [np.zeros(int(0.4 * sr))]
    for p, n in enumerate(phrases):
        for k in range(n):
            dur = 0.16 + 0.05 * ((k * 7 + p) % 3)
            t = np.arange(int(dur * sr)) / sr
            f0 = 130 + 25 * math.sin(k + p)
            src = sum(np.sin(2 * math.pi * f0 * h * t) / h for h in range(1, 12))
            vowel = (700, 1200) if (k + p) % 2 else (400, 2000)
            form = sum(np.sin(2 * math.pi * f * t) for f in vowel) * 0.3
            env = np.sin(math.pi * t / dur) ** 1.5
            out += [0.35 * env * (src * 0.6 + form * src * 0.4), np.zeros(int(0.04 * sr))]
        out.append(np.zeros(int(0.5 * sr)))
    return np.concatenate(out)


def pad_loop(sr: int = 44100, seconds: float = 4.0) -> np.ndarray:
    t = np.arange(int(seconds * sr)) / sr
    chord = sum(np.sin(2 * math.pi * f * t) for f in (220.0, 277.18, 329.63, 440.0)) / 4
    pulse = 0.6 + 0.4 * np.sin(2 * math.pi * t * 2) ** 2   # 120 bpm swell; loops seamlessly
    return 0.5 * chord * pulse


def main(out_dir: str) -> int:
    os.makedirs(out_dir, exist_ok=True)
    for name, arm, mouth in (("idle", "down", False), ("talk", "down", True),
                             ("point", "point", True), ("wave", "wave", False)):
        figure(arm, mouth).save(os.path.join(out_dir, f"pose_{name}.png"))
    desk().save(os.path.join(out_dir, "prop_desk.png"))
    write_wav(os.path.join(out_dir, "vo.wav"), narration(), 44100)
    write_wav(os.path.join(out_dir, "music_loop.wav"), pad_loop(), 44100)
    print(out_dir)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else "placeholder"))
