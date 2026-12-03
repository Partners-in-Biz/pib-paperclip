---
name: character-reels
description: >
  Render a 1080x1920 brand-character reel from pose PNGs + narration audio with
  the Instagram/TikTok anti-compression preset (keyframe every 2 s, 48 kHz AAC,
  no grain, life-size scale, safe-zone text). Use when making a code-rendered
  short (Reels, TikTok, Shorts) with a brand character, or checking that an MP4
  meets the preset.
---

# Character reels

A deterministic rig: one JSON scene spec + pose PNGs + a voiceover file in, one
upload-ready MP4 out. No paid animation tool, no AI video. The only spend per
reel is the voiceover (and music once, reused).

Everything lives in this folder:

| File | What it does |
|---|---|
| `scripts/reel.py` | Renders the spec to MP4 (Python + Pillow + numpy, piped to ffmpeg). |
| `scripts/verify_export.py` | ffprobe check of the preset. Exit 0 = PASS. Run it on every reel. |
| `scripts/make_placeholders.py` | Placeholder poses, prop, voice and music for smoke tests. |
| `scripts/smoke.sh` | Placeholders -> render -> verify -> inspection PNGs. |
| `scripts/test_reel.py` | Unit + end-to-end tests (`python3 -m unittest scripts/test_reel.py`). |
| `examples/smoke.json` | Full spec example (every field used). |

Needs `ffmpeg`/`ffprobe` and a python3 with Pillow and numpy (on pib-vps-1 that
is `/usr/bin/python3`; agent venvs may lack numpy, so set `PYTHON=/usr/bin/python3`
for `smoke.sh`). Write outputs to `$PAPERCLIP_TMPDIR` or your scratch dir, never
into the repo.

## The preset (why each rule exists)

| Rule | How the rig enforces it |
|---|---|
| Keyframe every 2 s | `-g 60` at 30 fps, `-g 120` at 60 fps, `keyint_min` equal, `sc_threshold 0`, `scenecut=0`, `-force_key_frames` on the 2 s grid. IG re-encodes on a 2 s grid; matching it stops the smeared first frames after each cut. Only 30 or 60 fps are accepted. |
| 48 kHz audio | Voice and music are resampled to 48 kHz stereo, AAC 192k. 44.1 kHz uploads get resampled by the app and drift. |
| No moving film grain | No noise filter, no animated texture. Backgrounds are a static gradient or a static image. Grain changes every pixel every frame, so the platform encoder spends its bits on noise and blurs the character. |
| Life-size scale | `world.px_per_cm` sets one scale for the scene. The character is scaled so its reference pose is `height_cm` tall; props are scaled by their own `height_cm`. A 170 cm person next to a 75 cm desk always looks right. A character that would not fit the frame is a spec error. |
| Safe zone | All text sits in x 60..940, y 250..1500 (the union of the Reels and TikTok overlays: top bar, right action rail, bottom caption/CTA block). Text that cannot fit in 3 lines is a spec error, never a silent overflow. |
| Upload hygiene | H.264 High, yuv420p, BT.709 tags, CRF 18 capped at 12 Mbit/s, `+faststart`. |

## Workflow

1. **Script.** 15-40 s. Hook in the first 2 s (`hook.text`, max 3 lines), one
   caption line per spoken sentence in `script`. Write the voiceover text so each
   sentence is followed by a short pause: the rig times one caption per pause-
   separated phrase when the counts match, and spreads by length when not.
2. **Voiceover.** Target: Gemini 3.8 Flash TTS (~USD 0.002 per 10 s). Until the
   Gemini models are reachable from Studio (PAR-16135 T7), use Studio
   `video-edit-voiceover` (xAI Grok voice by default, or ElevenLabs) and download
   the sound asset. Any WAV/MP3/M4A works; the rig resamples to 48 kHz. Keep the
   brand voice name in the spec comment field of your ticket so episodes match.
3. **Music.** Target: one Lyria 3 Clip per brand (~USD 0.04), reused across every
   episode. Until then Studio `video-edit-music` (Stable Audio). The rig loops it
   (`-stream_loop`), sets it to `music_db` (default -16 dB), ducks it under the
   voice with a sidechain compressor and fades the last second. Price it with
   `studio-estimate` first; Studio spend rules apply.
4. **Poses.** Use the brand turnaround kit (PAR-16203). Pose PNG contract:
   - transparent background, one PNG per pose, **all on the same canvas size**
     with the feet on the same baseline (the rig refuses mixed sizes);
   - a full-height standing `reference_pose` (default `idle`) used for scale;
   - a mouth-open `talk` pose (or set `talk_pose`) for lip flap;
   - gesture poses (`point`, `wave`, ...) switched by `beats`;
   - the character's real height in cm, written in the kit.
5. **Spec.** Copy `examples/smoke.json`. Paths are relative to the spec file.
   Fields: `fps` (30|60), `world.px_per_cm`, `world.floor_y`, `background`
   (`top`/`bottom` hex or `image`, optional `floor`), `voiceover`, `music`,
   `music_db`, `tail_s`, `character` (`height_cm`, `x`, `reference_pose`,
   `talk_pose`, `talk_threshold`, `enter`: none|left|right, `poses`), `props`
   (`image`, `height_cm`, `x`, `front`), `beats` (`at` seconds, `pose`), `hook`
   (`text`, `until`), `script` or explicit `captions` (`text`, `start`, `end`),
   `text` (`font`, `color`, `accent`, `hook_size`, `caption_size`).
6. **Render.**
   ```bash
   python3 scripts/reel.py spec.json -o "$OUT/reel.mp4" --frame-hash \
     --inspect 0.3,2,5,10 --inspect-dir "$OUT/frames"
   ```
   Exit 2 with `SPEC ERROR:` means a rule above was broken; fix the spec, do not
   patch around it. The JSON on stdout gives speech segments, caption timings and
   the frame hash (same inputs = same hash).
7. **Verify the export.** `python3 scripts/verify_export.py "$OUT/reel.mp4"` must
   print `"result": "PASS"`. Paste its keyframe times and audio block in the ticket.
8. **Look at the frames.** Open every PNG in `--inspect-dir` (they are pulled
   from the encoded MP4, plus a `_safezone` copy with the UI zones tinted red).
   Check: no text in red, character feet on the floor, scale against props
   plausible, captions match what is said at that moment, no halos or banding.
   Pick at least the hook frame, one mid-sentence frame and one gesture frame.
   No inspection, no approval (PAR-16195).
9. **Ship.** Save the MP4 to Drive (pib-drive-saving), then queue it in
   `plugin-social` as a draft for the human check (PAR-16205 loop). Never
   publish directly.

## Smoke test

```bash
PYTHON=/usr/bin/python3 scripts/smoke.sh "$PAPERCLIP_TMPDIR/character-reels-smoke"
```
About 20 s on pib-vps-1 for an 11 s reel. It writes `smoke.mp4`, `render.json`,
`verify.json` and `frames/`. The placeholder figure says PLACEHOLDER on its chest:
it must never appear in a client reel.

## Pitfalls

- 24/25 fps is refused: the 2 s GOP rule is defined for 30 and 60 fps only.
- Do not add `noise`, `grain` or animated backgrounds "for texture". The verifier
  cannot see grain; the frame inspection must.
- Do not crop poses to their content before handing them in. Cropping breaks the
  shared baseline and the pose switch will jump.
- Captions over 3 lines at the minimum size are refused. Split the sentence.
- `-t` is set from the voiceover length + `tail_s`, so music never runs the
  reel long. Long silence at the start of the TTS file shifts everything: trim it.
- Remotion is not needed here. If a brand later wants richer motion, render
  Remotion frames and keep this file's encode args and `verify_export.py`.
