#!/usr/bin/env python3
"""Tests for the character-reels rig. Run: python3 -m unittest scripts/test_reel.py -v"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import make_placeholders  # noqa: E402
import reel  # noqa: E402
import verify_export  # noqa: E402


class ExportPreset(unittest.TestCase):
    def test_gop_is_two_seconds(self):
        self.assertEqual(reel.gop_size(30), 60)
        self.assertEqual(reel.gop_size(60), 120)
        with self.assertRaises(reel.SpecError):
            reel.gop_size(24)

    def test_encoder_args_pin_keyframes_and_48k(self):
        v = reel.video_encode_args(60)
        self.assertEqual(v[v.index("-g") + 1], "120")
        self.assertEqual(v[v.index("-keyint_min") + 1], "120")
        self.assertEqual(v[v.index("-sc_threshold") + 1], "0")
        self.assertIn("scenecut=0", v[v.index("-x264-params") + 1])
        a = reel.audio_encode_args()
        self.assertEqual(a[a.index("-ar") + 1], "48000")
        self.assertNotIn("noise", " ".join(v))  # no grain filter in the chain


class AudioSync(unittest.TestCase):
    def burst_track(self):
        sr = reel.SAMPLE_RATE
        t = np.arange(int(0.6 * sr)) / sr
        tone = 0.5 * np.sin(2 * np.pi * 200 * t).astype(np.float32)
        gap = np.zeros(int(0.5 * sr), np.float32)
        return np.concatenate([gap, tone, gap, tone, gap])  # bursts at 0.5 and 1.6 s

    def test_segments_follow_voice(self):
        env = reel.frame_envelope(self.burst_track(), 30)
        segs = reel.speech_segments(env, 30)
        self.assertEqual(len(segs), 2)
        self.assertAlmostEqual(segs[0][0], 0.5, delta=0.07)
        self.assertAlmostEqual(segs[1][0], 1.6, delta=0.07)

    def test_envelope_one_value_per_frame(self):
        env = reel.frame_envelope(self.burst_track(), 60)
        self.assertEqual(len(env), int(np.ceil(len(self.burst_track()) / 800)))

    def test_captions_one_to_one_then_proportional(self):
        segs = [(0.5, 1.1), (1.6, 2.2)]
        one = reel.time_captions(["a", "b"], segs, 3.0)
        self.assertEqual([(c["start"], c["end"]) for c in one], segs)
        prop = reel.time_captions(["aa", "bbbbbb"], [(0.0, 4.0)], 4.0)
        self.assertEqual((prop[0]["end"], prop[1]["end"]), (1.0, 4.0))


class ScaleAndSafeZone(unittest.TestCase):
    def test_life_size_scale(self):
        self.assertAlmostEqual(reel.character_scale(170, 6.0, 1000), 1.02)
        with self.assertRaises(reel.SpecError):
            reel.check_fits_frame("character", -10, 1560)

    def test_safe_zone(self):
        reel.check_safe((100, 300, 900, 600), "ok")
        for bad in ((100, 200, 900, 600), (100, 300, 1000, 600), (100, 300, 900, 1600)):
            with self.assertRaises(reel.SpecError):
                reel.check_safe(bad, "bad")

    def test_text_card_fits_or_refuses(self):
        w = reel.SAFE_ZONE[2] - reel.SAFE_ZONE[0]
        card = reel.render_text_card("Short line", 60, None, "#FFFFFF", (0, 0, 0, 200), w)
        self.assertLessEqual(card.width, w)
        with self.assertRaises(reel.SpecError):
            reel.render_text_card("word " * 80, 60, None, "#FFFFFF", (0, 0, 0, 200), w)


class GopVerifier(unittest.TestCase):
    def test_grid(self):
        self.assertTrue(verify_export.gop_check([0.0, 2.0, 4.0, 6.0], 30, 7.0)[0])
        self.assertFalse(verify_export.gop_check([0.0, 2.0, 3.1, 4.0], 30, 5.0)[0])  # scene cut
        self.assertFalse(verify_export.gop_check([0.0, 2.0, 6.0], 30, 7.0)[0])       # 4 s gap
        self.assertFalse(verify_export.gop_check([0.0, 8.0], 30, 9.0)[0])            # default x264 GOP
        self.assertFalse(verify_export.gop_check([0.0], 30, 3.1)[0])                 # missing 2 s key
        self.assertTrue(verify_export.gop_check([0.0, 2.0], 30, 4.0)[0])             # ends on boundary


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "needs ffmpeg")
class EndToEnd(unittest.TestCase):
    """Render a short 60 fps reel twice: preset PASS, GOP 120, identical frames."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="character-reels-test-")
        ph = os.path.join(cls.tmp, "placeholder")
        make_placeholders.main(ph)
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", os.path.join(ph, "vo.wav"),
                        "-t", "2.5", os.path.join(ph, "vo_short.wav")], check=True)
        spec = {
            "fps": 60, "world": {"px_per_cm": 6.0, "floor_y": 1560},
            "voiceover": "placeholder/vo_short.wav", "music": "placeholder/music_loop.wav",
            "character": {"height_cm": 170, "poses": {
                "idle": "placeholder/pose_idle.png", "talk": "placeholder/pose_talk.png"}},
            "props": [{"image": "placeholder/prop_desk.png", "height_cm": 75, "x": 800}],
            "script": ["One line of narration."],
        }
        cls.spec = os.path.join(cls.tmp, "spec.json")
        with open(cls.spec, "w") as f:
            json.dump(spec, f)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_render_verify_deterministic(self):
        a = reel.render(self.spec, os.path.join(self.tmp, "a.mp4"), frame_hash=True)
        b = reel.render(self.spec, os.path.join(self.tmp, "b.mp4"), frame_hash=True)
        self.assertEqual(a["frame_sha256"], b["frame_sha256"])
        report = verify_export.verify(os.path.join(self.tmp, "a.mp4"))
        self.assertEqual(report["result"], "PASS", report["checks"])
        self.assertEqual(report["gop_frames"], 120)
        self.assertEqual(report["audio"]["sample_rate"], "48000")


if __name__ == "__main__":
    unittest.main()
