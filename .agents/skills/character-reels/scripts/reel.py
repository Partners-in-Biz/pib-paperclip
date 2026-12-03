#!/usr/bin/env python3
"""character-reels rig: deterministic 1080x1920 reel renderer.

Animates registered brand pose PNGs in sync with a narration track, lays text
inside the Reels/TikTok safe zone, mixes music under the voice, and encodes with
the IG anti-compression preset (keyframe every 2 s, 48 kHz AAC, no grain).

Same spec + same input files => byte-identical raw frames (see --frame-hash).
Needs: python3 with Pillow + numpy, ffmpeg/ffprobe on PATH.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import subprocess
import sys

import numpy as np
from PIL import Image, ImageDraw, ImageFont

W, H = 1080, 1920
SAMPLE_RATE = 48000
FPS_ALLOWED = (30, 60)
KEYFRAME_SECONDS = 2
# Union of the Instagram Reels and TikTok UI overlays at 1080x1920
# (top bar, right action rail, bottom caption/username/CTA block).
# left, top, right, bottom  => margins L60 T250 R140 B420
SAFE_ZONE = (60, 250, 940, 1500)
FONT_CANDIDATES = (
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/Library/Fonts/Arial Bold.ttf",
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
)


class SpecError(ValueError):
    """The scene spec breaks a rig rule (scale, safe zone, export preset)."""


# ---------------------------------------------------------------- export preset
def gop_size(fps: int) -> int:
    if fps not in FPS_ALLOWED:
        raise SpecError(f"fps must be one of {FPS_ALLOWED}, got {fps}")
    return fps * KEYFRAME_SECONDS  # 60 @ 30 fps, 120 @ 60 fps


def video_encode_args(fps: int) -> list[str]:
    g = gop_size(fps)
    return [
        "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
        "-c:v", "libx264", "-preset", "medium", "-profile:v", "high",
        "-crf", "18", "-maxrate", "12M", "-bufsize", "24M",
        "-r", str(fps), "-g", str(g), "-keyint_min", str(g), "-sc_threshold", "0",
        "-force_key_frames", f"expr:gte(t,n_forced*{KEYFRAME_SECONDS})",
        "-x264-params", f"keyint={g}:min-keyint={g}:scenecut=0",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
    ]


def audio_encode_args() -> list[str]:
    return ["-c:a", "aac", "-b:a", "192k", "-ar", str(SAMPLE_RATE), "-ac", "2"]


# ---------------------------------------------------------------- audio sync
def decode_mono(path: str, sr: int = SAMPLE_RATE) -> np.ndarray:
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", path, "-ac", "1", "-ar", str(sr), "-f", "s16le", "-"],
        capture_output=True, check=True,
    ).stdout
    return np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0


def frame_envelope(samples: np.ndarray, fps: int, sr: int = SAMPLE_RATE) -> np.ndarray:
    """Per-video-frame loudness in 0..1 (RMS, normalised, attack/release smoothed)."""
    hop = sr // fps  # 1600 @ 30 fps, 800 @ 60 fps: exact at 48 kHz
    n = max(1, math.ceil(len(samples) / hop))
    padded = np.zeros(n * hop, dtype=np.float32)
    padded[: len(samples)] = samples
    rms = np.sqrt(np.mean(padded.reshape(n, hop) ** 2, axis=1))
    ref = float(np.percentile(rms, 95)) or 1.0
    raw = np.clip(rms / ref, 0.0, 1.0)
    out = np.zeros_like(raw)
    level = 0.0
    attack, release = 0.6, 0.25  # fast open, slower close: no mouth flicker
    for i, v in enumerate(raw):
        level += (v - level) * (attack if v > level else release)
        out[i] = level
    return out


def speech_segments(env: np.ndarray, fps: int, threshold: float = 0.15,
                    min_gap_s: float = 0.3, min_len_s: float = 0.2) -> list[tuple[float, float]]:
    """Voiced spans (seconds) from the envelope; short gaps are bridged."""
    segs: list[list[float]] = []
    start = None
    for i, v in enumerate(list(env) + [0.0]):
        if v >= threshold and start is None:
            start = i
        elif v < threshold and start is not None:
            segs.append([start / fps, i / fps])
            start = None
    merged: list[list[float]] = []
    for s in segs:
        if merged and s[0] - merged[-1][1] < min_gap_s:
            merged[-1][1] = s[1]
        else:
            merged.append(s)
    return [(a, b) for a, b in merged if b - a >= min_len_s]


def time_captions(lines: list[str], segments: list[tuple[float, float]],
                  duration: float) -> list[dict]:
    """One caption per script line. 1:1 with voiced segments when counts match,
    else spread over the voiced span by character count."""
    if not lines:
        return []
    if len(segments) == len(lines):
        return [{"text": t, "start": a, "end": b} for t, (a, b) in zip(lines, segments)]
    lo = segments[0][0] if segments else 0.0
    hi = segments[-1][1] if segments else duration
    total = sum(len(t) for t in lines)
    out, t0 = [], lo
    for t in lines:
        t1 = t0 + (hi - lo) * len(t) / total
        out.append({"text": t, "start": round(t0, 3), "end": round(t1, 3)})
        t0 = t1
    return out


# ---------------------------------------------------------------- scale + layout
def character_scale(height_cm: float, px_per_cm: float, ref_bbox_h: int) -> float:
    """Factor that makes the reference pose exactly life-size in the world."""
    if ref_bbox_h <= 0:
        raise SpecError("reference pose has no visible pixels")
    return height_cm * px_per_cm / ref_bbox_h


def check_fits_frame(name: str, top_y: float, floor_y: float) -> None:
    if top_y < 0:
        raise SpecError(f"{name} is taller than the frame at this px_per_cm "
                        f"(top at y={top_y:.0f}); lower px_per_cm or floor_y")
    if floor_y > H:
        raise SpecError(f"floor_y {floor_y} is below the frame")


def check_safe(box: tuple[float, float, float, float], what: str) -> None:
    l, t, r, b = box
    sl, st, sr, sb = SAFE_ZONE
    if l < sl or t < st or r > sr or b > sb:
        raise SpecError(f"{what} box {tuple(round(v) for v in box)} leaves the "
                        f"Reels/TikTok safe zone {SAFE_ZONE}")


def load_font(size: int, path: str | None = None) -> ImageFont.FreeTypeFont:
    for p in ([path] if path else []) + list(FONT_CANDIDATES):
        if p and os.path.exists(p):
            return ImageFont.truetype(p, size)
    raise SpecError("no TrueType font found; set text.font in the spec")


def wrap(draw: ImageDraw.ImageDraw, text: str, font, max_w: int) -> list[str]:
    lines, cur = [], ""
    for word in text.split():
        trial = f"{cur} {word}".strip()
        if draw.textlength(trial, font=font) <= max_w or not cur:
            cur = trial
        else:
            lines.append(cur)
            cur = word
    if cur:
        lines.append(cur)
    return lines


def render_text_card(text: str, size: int, font_path: str | None, fg: str, bg: tuple,
                     max_w: int, min_size: int = 44, max_lines: int = 3) -> Image.Image:
    """Rounded pill with wrapped bold text; shrinks font until it fits."""
    probe = ImageDraw.Draw(Image.new("RGBA", (8, 8)))
    while True:
        font = load_font(size, font_path)
        lines = wrap(probe, text, font, max_w - 64)
        widest = max(probe.textlength(ln, font=font) for ln in lines)
        if (len(lines) <= max_lines and widest <= max_w - 64) or size <= min_size:
            break
        size -= 4
    if len(lines) > max_lines or widest > max_w - 64:
        raise SpecError(f"text too long for the safe zone: {text!r}")
    asc, desc = font.getmetrics()
    lh = asc + desc + 8
    card = Image.new("RGBA", (int(widest) + 64, lh * len(lines) + 40), (0, 0, 0, 0))
    d = ImageDraw.Draw(card)
    d.rounded_rectangle((0, 0, card.width - 1, card.height - 1), radius=28, fill=bg)
    for i, ln in enumerate(lines):
        x = (card.width - d.textlength(ln, font=font)) / 2
        d.text((x, 20 + i * lh), ln, font=font, fill=fg,
               stroke_width=max(2, size // 22), stroke_fill=(0, 0, 0, 255))
    return card


# ---------------------------------------------------------------- scene
def hex_rgb(s: str) -> tuple[int, int, int]:
    s = s.lstrip("#")
    return tuple(int(s[i:i + 2], 16) for i in (0, 2, 4))


def ease_out(x: float) -> float:
    x = min(max(x, 0.0), 1.0)
    return 1 - (1 - x) ** 3


class Scene:
    def __init__(self, spec: dict, base_dir: str):
        self.spec, self.base = spec, base_dir
        self.fps = int(spec.get("fps", 30))
        gop_size(self.fps)
        world = spec.get("world", {})
        self.px_per_cm = float(world.get("px_per_cm", 6.0))
        self.floor_y = float(world.get("floor_y", 1560))
        self.vo_path = self.path(spec["voiceover"])
        self.music_path = self.path(spec["music"]) if spec.get("music") else None
        self.samples = decode_mono(self.vo_path)
        self.tail = float(spec.get("tail_s", 0.6))
        self.duration = len(self.samples) / SAMPLE_RATE + self.tail
        self.n_frames = int(math.ceil(self.duration * self.fps))
        env = frame_envelope(self.samples, self.fps)
        self.env = np.concatenate([env, np.zeros(max(0, self.n_frames - len(env)))])
        self.segments = speech_segments(env, self.fps)
        script = spec.get("script", [])
        self.captions = spec.get("captions") or time_captions(script, self.segments, self.duration)
        self._build_world()
        self._build_character()
        self._build_text()

    def path(self, p: str) -> str:
        return p if os.path.isabs(p) else os.path.join(self.base, p)

    def _build_world(self) -> None:
        bg = self.spec.get("background", {"top": "#0B1020", "bottom": "#1B2A4A"})
        if bg.get("image"):
            img = Image.open(self.path(bg["image"])).convert("RGB").resize((W, H), Image.LANCZOS)
        else:
            top, bot = np.array(hex_rgb(bg["top"]), float), np.array(hex_rgb(bg["bottom"]), float)
            ramp = np.linspace(0, 1, H)[:, None]
            col = (top * (1 - ramp) + bot * ramp).astype(np.uint8)  # static: no grain
            img = Image.fromarray(np.repeat(col[:, None, :], W, axis=1), "RGB")
        if bg.get("floor"):
            ImageDraw.Draw(img).rectangle((0, int(self.floor_y), W, H), fill=hex_rgb(bg["floor"]))
        self.world = img.convert("RGBA")
        self.front_props = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        for prop in self.spec.get("props", []):
            im = Image.open(self.path(prop["image"])).convert("RGBA")
            bbox = im.getbbox()
            if not bbox:
                raise SpecError(f"prop {prop['image']} is empty")
            im = im.crop(bbox)
            h_px = prop["height_cm"] * self.px_per_cm
            im = im.resize((max(1, round(im.width * h_px / im.height)), max(1, round(h_px))),
                           Image.LANCZOS)
            top = self.floor_y - im.height
            check_fits_frame(f"prop {prop['image']}", top, self.floor_y)
            layer = self.front_props if prop.get("front") else self.world
            layer.alpha_composite(im, (round(prop["x"] - im.width / 2), round(top)))

    def _build_character(self) -> None:
        ch = self.spec["character"]
        self.poses = {k: Image.open(self.path(v)).convert("RGBA") for k, v in ch["poses"].items()}
        ref_name = ch.get("reference_pose", "idle")
        if ref_name not in self.poses:
            raise SpecError(f"reference_pose {ref_name!r} not in poses")
        sizes = {im.size for im in self.poses.values()}
        if len(sizes) != 1:
            raise SpecError(f"pose PNGs must share one canvas size (registration), got {sizes}")
        ref = self.poses[ref_name]
        l, t, r, b = ref.getbbox() or (0, 0, 0, 0)
        self.scale = character_scale(ch["height_cm"], self.px_per_cm, b - t)
        self.anchor = ((l + r) / 2, b)  # feet centre on the canvas
        self.char_x = float(ch.get("x", W / 2))
        check_fits_frame("character", self.floor_y - (b - t) * self.scale, self.floor_y)
        cw, chh = ref.size
        size = (round(cw * self.scale), round(chh * self.scale))
        self.pose_px = {k: im.resize(size, Image.LANCZOS) for k, im in self.poses.items()}
        self.talk_pose = ch.get("talk_pose", "talk" if "talk" in self.poses else None)
        self.talk_threshold = float(ch.get("talk_threshold", 0.3))
        self.beats = sorted(self.spec.get("beats", [{"at": 0, "pose": ref_name}]),
                            key=lambda b_: b_["at"])
        for bt in self.beats:
            if bt["pose"] not in self.poses:
                raise SpecError(f"beat pose {bt['pose']!r} not in poses")
        self.enter = ch.get("enter", "none")
        shadow = Image.new("RGBA", (420, 60), (0, 0, 0, 0))
        ImageDraw.Draw(shadow).ellipse((0, 0, 419, 59), fill=(0, 0, 0, 90))
        self.shadow = shadow

    def _build_text(self) -> None:
        txt = self.spec.get("text", {})
        font, fg = txt.get("font"), txt.get("color", "#FFFFFF")
        accent = hex_rgb(txt.get("accent", "#111827")) + (205,)
        sl, st, sr, sb = SAFE_ZONE
        max_w = sr - sl
        self.text_layers = []  # (start, end, image, (x, y))
        hook = self.spec.get("hook")
        if hook:
            card = render_text_card(hook["text"], int(txt.get("hook_size", 76)), font, fg,
                                    accent, max_w)
            pos = (sl + (max_w - card.width) // 2, st + 20)
            check_safe((pos[0], pos[1], pos[0] + card.width, pos[1] + card.height), "hook")
            self.text_layers.append((0.0, float(hook.get("until", 2.5)), card, pos))
        for c in self.captions:
            card = render_text_card(c["text"], int(txt.get("caption_size", 60)), font, fg,
                                    accent, max_w)
            pos = (sl + (max_w - card.width) // 2, sb - 20 - card.height)
            check_safe((pos[0], pos[1], pos[0] + card.width, pos[1] + card.height), "caption")
            self.text_layers.append((float(c["start"]), float(c["end"]), card, pos))

    # -------------------------------------------------------------- per frame
    def pose_at(self, t: float) -> tuple[str, str | None, float]:
        """(current pose, previous pose, crossfade 0..1) for time t."""
        cur, prev, since = self.beats[0]["pose"], None, -1e9
        for bt in self.beats:
            if bt["at"] <= t:
                prev, cur, since = cur, bt["pose"], bt["at"]
        fade = min(1.0, (t - since) / 0.15) if prev and prev != cur else 1.0
        return cur, prev, fade

    def frame(self, i: int) -> Image.Image:
        t = i / self.fps
        e = float(self.env[i]) if i < len(self.env) else 0.0
        img = self.world.copy()
        cur, prev, fade = self.pose_at(t)
        if self.talk_pose and cur == self.spec["character"].get("reference_pose", "idle") \
                and e >= self.talk_threshold:
            cur = self.talk_pose
        breathe = 1 + 0.006 * math.sin(2 * math.pi * t / 3.2)
        sy, sx = breathe * (1 + 0.012 * e), breathe * (1 - 0.006 * e)
        x = self.char_x
        if self.enter in ("left", "right"):
            off = (1 - ease_out(t / 0.5)) * (W / 2 + 400)
            x += -off if self.enter == "left" else off
        sh = self.shadow.resize((round(self.shadow.width * sx), self.shadow.height))
        img.alpha_composite(sh, (round(x - sh.width / 2), round(self.floor_y - sh.height / 2)))
        layers = [(self.pose_px[cur], fade)]
        if prev and fade < 1.0:
            layers.insert(0, (self.pose_px[prev], 1.0))
        for im, alpha in layers:
            size = (round(im.width * sx), round(im.height * sy))
            pim = im.resize(size, Image.BILINEAR)
            if alpha < 1.0:
                a = pim.getchannel("A").point(lambda v, k=alpha: int(v * k))
                pim.putalpha(a)
            ax, ay = self.anchor[0] * self.scale * sx, self.anchor[1] * self.scale * sy
            img.alpha_composite(pim, (round(x - ax), round(self.floor_y - ay)))
        img.alpha_composite(self.front_props)
        for start, end, card, pos in self.text_layers:
            if start <= t < end:
                pop = ease_out((t - start) / 0.12)
                c = card
                if pop < 1.0:
                    s = 0.9 + 0.1 * pop
                    c = card.resize((round(card.width * s), round(card.height * s)),
                                    Image.BILINEAR)
                    c.putalpha(c.getchannel("A").point(lambda v, k=pop: int(v * k)))
                img.alpha_composite(c, (pos[0] + (card.width - c.width) // 2,
                                        pos[1] + (card.height - c.height) // 2))
        return img.convert("RGB")


# ---------------------------------------------------------------- render
def audio_filter(duration: float, music: bool, music_db: float) -> str:
    fmt = f"aformat=sample_rates={SAMPLE_RATE}:channel_layouts=stereo"
    vo = f"[1:a]{fmt},apad=whole_dur={duration:.3f}"
    if not music:
        return f"{vo},alimiter=limit=0.95[aout]"
    return (f"{vo},asplit=2[vo][sc];"
            f"[2:a]{fmt},atrim=0:{duration:.3f},volume={music_db}dB,"
            f"afade=t=out:st={max(0.0, duration - 1):.3f}:d=1[m];"
            f"[m][sc]sidechaincompress=threshold=0.03:ratio=8:attack=15:release=350[md];"
            f"[vo][md]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95[aout]")


def render(spec_path: str, out: str, frame_hash: bool = False) -> dict:
    with open(spec_path) as f:
        spec = json.load(f)
    scene = Scene(spec, os.path.dirname(os.path.abspath(spec_path)))
    cmd = ["ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24",
           "-s", f"{W}x{H}", "-r", str(scene.fps), "-i", "-", "-i", scene.vo_path]
    if scene.music_path:
        cmd += ["-stream_loop", "-1", "-i", scene.music_path]
    cmd += ["-filter_complex", audio_filter(scene.duration, bool(scene.music_path),
                                            float(spec.get("music_db", -16))),
            "-map", "0:v", "-map", "[aout]"]
    cmd += video_encode_args(scene.fps) + audio_encode_args()
    cmd += ["-t", f"{scene.n_frames / scene.fps:.3f}", "-movflags", "+faststart", out]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    digest = hashlib.sha256()
    try:
        for i in range(scene.n_frames):
            buf = scene.frame(i).tobytes()
            if frame_hash:
                digest.update(buf)
            proc.stdin.write(buf)
    finally:
        proc.stdin.close()
    if proc.wait() != 0:
        raise RuntimeError("ffmpeg encode failed")
    return {"out": out, "fps": scene.fps, "frames": scene.n_frames,
            "duration_s": round(scene.n_frames / scene.fps, 3),
            "speech_segments": [(round(a, 2), round(b, 2)) for a, b in scene.segments],
            "captions": [{k: (round(v, 2) if isinstance(v, float) else v) for k, v in c.items()}
                         for c in scene.captions],
            "character_px_height": round(spec["character"]["height_cm"] * scene.px_per_cm),
            "frame_sha256": digest.hexdigest() if frame_hash else None}


def export_inspection_frames(mp4: str, times: list[float], out_dir: str) -> list[str]:
    """Pull frames from the ENCODED file (what viewers get) + a safe-zone overlay copy."""
    os.makedirs(out_dir, exist_ok=True)
    paths = []
    for t in times:
        p = os.path.join(out_dir, f"frame_{t:06.2f}s.png")
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-ss", f"{t:.3f}", "-i", mp4,
                        "-frames:v", "1", p], check=True)
        im = Image.open(p).convert("RGBA")
        ov = Image.new("RGBA", im.size, (0, 0, 0, 0))
        d = ImageDraw.Draw(ov)
        d.rectangle(SAFE_ZONE, outline=(0, 255, 120, 255), width=4)
        for box in ((0, 0, W, SAFE_ZONE[1]), (SAFE_ZONE[2], 0, W, H), (0, SAFE_ZONE[3], W, H)):
            d.rectangle(box, fill=(255, 0, 60, 60))
        im.alpha_composite(ov)
        q = p.replace(".png", "_safezone.png")
        im.convert("RGB").save(q)
        paths += [p, q]
    return paths


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("spec", help="scene JSON (paths relative to it)")
    ap.add_argument("-o", "--out", required=True, help="output .mp4")
    ap.add_argument("--inspect", default="", help="comma list of seconds to export as PNG")
    ap.add_argument("--inspect-dir", default=None)
    ap.add_argument("--frame-hash", action="store_true", help="sha256 of raw frames")
    a = ap.parse_args(argv)
    try:
        info = render(a.spec, a.out, a.frame_hash)
    except SpecError as e:
        print(f"SPEC ERROR: {e}", file=sys.stderr)
        return 2
    if a.inspect:
        times = [float(x) for x in a.inspect.split(",") if x.strip()]
        info["inspection_frames"] = export_inspection_frames(
            a.out, times, a.inspect_dir or os.path.splitext(a.out)[0] + "_frames")
    print(json.dumps(info, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
