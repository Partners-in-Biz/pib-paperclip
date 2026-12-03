#!/usr/bin/env python3
"""Check an MP4 against the character-reels IG anti-compression preset.

Exit 0 = PASS, 1 = FAIL. Prints a JSON report (ffprobe facts + each check).
Checks: 1080x1920 H.264 yuv420p, 30 or 60 fps constant, keyframe every 2 s
(GOP 60 @ 30 fps / 120 @ 60 fps, no scene-cut keyframes), AAC 48 kHz stereo,
moov atom before mdat (faststart).
"""
from __future__ import annotations

import json
import struct
import subprocess
import sys
from fractions import Fraction


def ffprobe_json(args: list[str]) -> dict:
    out = subprocess.run(["ffprobe", "-v", "error", "-of", "json", *args],
                         capture_output=True, check=True, text=True).stdout
    return json.loads(out)


def keyframe_times(path: str) -> list[float]:
    data = ffprobe_json(["-select_streams", "v:0", "-show_entries",
                         "packet=pts_time,flags", path])
    return sorted(float(p["pts_time"]) for p in data.get("packets", [])
                  if "K" in p.get("flags", ""))


def top_level_atoms(path: str) -> list[str]:
    atoms = []
    with open(path, "rb") as f:
        while True:
            head = f.read(8)
            if len(head) < 8:
                break
            size, kind = struct.unpack(">I4s", head)
            if size == 1:
                size = struct.unpack(">Q", f.read(8))[0]
                f.seek(size - 16, 1)
            elif size == 0:
                atoms.append(kind.decode("latin1"))
                break
            else:
                f.seek(size - 8, 1)
            atoms.append(kind.decode("latin1"))
    return atoms


def gop_check(kf: list[float], fps: int, duration: float) -> tuple[bool, list[float]]:
    """Every keyframe on a 2 s grid and none missing (last partial GOP allowed)."""
    gaps = [round(b - a, 4) for a, b in zip(kf, kf[1:])]
    tol = 1.0 / fps / 2
    expected = int(duration // 2) + (1 if duration % 2 > tol else 0)
    on_grid = all(abs(t - 2 * round(t / 2)) <= tol for t in kf)
    return bool(kf) and kf[0] <= tol and on_grid and len(kf) >= expected \
        and all(abs(g - 2.0) <= tol for g in gaps), gaps


def verify(path: str) -> dict:
    meta = ffprobe_json(["-show_streams", "-show_format", path])
    v = next(s for s in meta["streams"] if s["codec_type"] == "video")
    a = next((s for s in meta["streams"] if s["codec_type"] == "audio"), {})
    fps = Fraction(v["r_frame_rate"])
    avg = Fraction(v["avg_frame_rate"]) if v.get("avg_frame_rate", "0/0") != "0/0" else fps
    duration = float(meta["format"]["duration"])
    kf = keyframe_times(path)
    v_dur = float(v.get("duration") or duration)
    gop_ok, gaps = gop_check(kf, int(fps), v_dur)
    atoms = top_level_atoms(path)
    checks = {
        "resolution_1080x1920": (v["width"], v["height"]) == (1080, 1920),
        "video_h264": v["codec_name"] == "h264",
        "pix_fmt_yuv420p": v.get("pix_fmt") == "yuv420p",
        "fps_30_or_60_constant": fps in (30, 60) and avg == fps,
        "keyframe_every_2s": gop_ok,
        "audio_aac": a.get("codec_name") == "aac",
        "audio_48khz": a.get("sample_rate") == "48000",
        "audio_stereo": a.get("channels") == 2,
        "faststart_moov_before_mdat": "moov" in atoms and "mdat" in atoms
        and atoms.index("moov") < atoms.index("mdat"),
    }
    return {
        "file": path,
        "duration_s": round(duration, 3),
        "video": {k: v.get(k) for k in ("codec_name", "profile", "width", "height", "pix_fmt",
                                        "r_frame_rate", "avg_frame_rate", "nb_frames",
                                        "color_space", "bit_rate")},
        "audio": {k: a.get(k) for k in ("codec_name", "sample_rate", "channels",
                                        "channel_layout", "bit_rate")},
        "gop_frames": int(fps) * 2,
        "keyframe_times_s": kf,
        "keyframe_gaps_s": gaps,
        "top_level_atoms": atoms,
        "checks": checks,
        "result": "PASS" if all(checks.values()) else "FAIL",
    }


def main(argv: list[str] | None = None) -> int:
    args = argv if argv is not None else sys.argv[1:]
    if len(args) != 1:
        print("usage: verify_export.py <file.mp4>", file=sys.stderr)
        return 2
    report = verify(args[0])
    print(json.dumps(report, indent=2))
    return 0 if report["result"] == "PASS" else 1


if __name__ == "__main__":
    sys.exit(main())
