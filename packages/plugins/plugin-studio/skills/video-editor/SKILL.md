---
name: video-editor
description: Edit, assemble, cut, caption, add motion graphics, SFX, voiceover, music, and QA videos end-to-end through the Studio plugin's video-edit tools (partnersinbiz.studio). Use for Reels, Shorts, YouTube explainers, product demos, and client videos.
---

# PiB Video Editor (Studio Pro Pipeline)

Build agency-grade short-form and explainer videos inside `partnersinbiz.studio` using the 31 `video-edit-*` tools plus Studio's stock, generation, and Gemini Decisions QA tools.

## The Golden Rules

1. **Zero-credit motion graphics first:** Render animated stats, comparisons, pipelines, charts, funnels, quotes, checklists, and 3-second hook banners with `video-edit-motion-card` (0 credits!) before spending paid credits on generative B-roll (`studio-generate`).
2. **Selection beats prose:** Read the scope's saved Video Brand Kit (`video-edit-brand-kit`) first. It holds the brand's logo, colors, font, caption style, and Style Lab `motionStyle` (`paper`/`ember`/`ocean`, `grain`/`center-glow`, `lifted`/`lit-edge`, fonts, facecam slot).
3. **Checkpoint before big edits:** Save a named snapshot with `video-edit-version-save` before major cuts or re-styles so you can roll back cleanly with `video-edit-restore` (list via `video-edit-versions-list`).
4. **Always QA before human review:** Every finished render must pass `studio-qa-asset` (`preset: "video-qa"`) when Gemini is configured, checking for garbled text, flicker/glitches, audio defects, and brief alignment.
5. **Safe publishing:** Never blast high-volume unreviewed auto-posts via APIs. Hand approved assets to Social (`studio-review-asset` or `studio-request-partner-signoff`) for human review and natural cadence.

---

## Tool Map (All 31 `video-edit-*` Tools)

### Timeline & Versions
- `video-edit-create`: Start an empty edit, full `doc`, or auto-sequenced timeline from `assetIds`.
- `video-edit-get`, `video-edit-list`: Read timeline JSON (`revision`, tracks, clips) or list edits.
- `video-edit-apply-ops`: Apply 1–500 atomic ops (`addClip`, `split`, `trim`, `move`, `delete`, `reorder`, `moveTrack`, `setProps`, `addTrack`, `removeTrack`, `setProject`) at `baseRevision`.
  - Schema v6 highlights: set `duckUnderSpeech: true` on music `AudioClip`s for automatic sidechain ducking under speech/voiceover; set `captionFormat: { font, color, highlightColor, yPercent }` on `CaptionClip`s; bundled fonts are `sans` (Inter), `serif` (Lora), `rounded` (Nunito), `display` (Chakra Petch), `grotesk` (Space Grotesk), `mono` (JetBrains Mono).
- `video-edit-versions-list`, `video-edit-version-save`, `video-edit-restore`: Checkpoint & roll back timelines.
- `video-edit-delete`: Permanently remove an edit (refused while a render is active).

### Smart Cutting (Silence + Semantic Bad-Take Removal)
- `video-edit-cut-silences`: Detect and ripple-cut quiet gaps (`dryRun: true` first to preview `secondsSaved`).
- `video-edit-transcript`: Return numbered, timestamped speech segments for a clip (reusing captions at $0 when present) with automatic flags (`retake_phrase`, `repeated_start`, `filler_only`, `long_pause`).
- `video-edit-cut-ranges`: Ripple-cut explicit bad-take ranges (`removeRanges` or `keepRanges`) across all tracks atomically (`dryRun: true` supported).

### Motion Graphics, Visual Polish & ML
- `video-edit-motion-card`: Render crisp 1080p animated SVG/HTML motion cards (`hook-stat`, `comparison-split`, `process-steps`, `delegation-tree`, `funnel-filter`, `bar-chart`, `timeline-shift`, `emphasis-quote`, `metric-grid`, `ui-callout`, `checklist-reveal`, `hook-banner`) at **0 credits**. Inherits the Brand Kit's Style Lab tokens, optionally places the clip at `at`, and returns `facecamPlacement.overlayProps` when `facecamSlot` is `"right"` or `"bottom"` so you can seat talking-head PiP A-roll cleanly.
- `video-edit-reframe`: Face-tracking auto-reframe (`local-face` YuNet or `centre`) for 16:9 ↔ 9:16. Free.
- `video-edit-remove-background`, `video-edit-use-cut-out`, `video-edit-change-background`, `video-edit-cancel-matte`: Local ONNX background removal (`local-fast` or `local-fine` MODNet), swap cut-out onto a clip, or recompose onto a new backdrop without re-running ML. Free.

### Audio, Captions, SFX & Rhythm
- `video-edit-voiceover`: Generate TTS (`gemini` 3.8 Flash TTS, `xai`, or `elevenlabs`) and place on an audio track.
- `video-edit-music`: Generate instrumental music (Google Lyria or Stable Audio) — set `duckUnderSpeech: true` via `video-edit-apply-ops` so music ducks automatically under speech!
- `video-edit-add-sfx`: Insert any of 16 bundled CC0 sound effects (`whoosh-fast`, `whoosh-soft`, `swish-up`, `swoosh-deep`, `pop-crisp`, `pop-soft`, `click-ui`, `tap-wood`, `shutter`, `typewriter-tick`, `boom-sub`, `hit-impact`, `riser-short`, `chime-ding`, `notify-spark`, `glitch-zap`) at **0 credits**.
- `video-edit-caption`: Auto-transcribe and add word-timed captions (`plain`, `bold`, `karaoke`).
- `video-edit-detect-beats`, `video-edit-cut-to-beat`: Detect BPM/beats and ripple-cut video/overlay clips to every 1st/2nd/4th beat.

### Brand Kits, Reusable Templates & Rendering
- `video-edit-brand-kit`, `video-edit-apply-brand-kit`: Read/save the scope's Video Brand Kit (including `motionStyle`) and apply logo, intro, outro, font, captions, and look idempotently.
- `video-edit-template-save`, `video-edit-template-list`, `video-edit-from-template`: Turn winning edits into reusable slot-based templates.
- `video-edit-render`, `video-edit-render-status`, `video-edit-cancel-render`: Render final H.264 MP4 (automatically EBU R128 `-14 LUFS` normalized) into Studio Library.

---

## Standard End-to-End Production Recipe (Best-in-Class Retention)

1. **Read brand & assets:** Call `video-edit-brand-kit` (`action: "get"`) and `studio-list-assets` (supports `kind: "image" | "video" | "audio"`).
2. **Source free B-roll (optional):** Use `studio-search-stock` + `studio-import-stock` for real 3-second hook clips or B-roll before spending credits on `studio-generate`.
3. **Create & rough-cut A-roll:**
   - Create timeline with `video-edit-create` (pick `9:16` for Reels/Shorts, `16:9` for YouTube).
   - Run `video-edit-cut-silences` (`dryRun: true` → apply).
   - Run `video-edit-transcript`, review every segment for flubbed takes, repeated sentence starts (keep the **latest** clean take), and filler-only segments, then apply `video-edit-cut-ranges` (`dryRun: true` → apply).
   - Checkpoint with `video-edit-version-save` (`name: "Clean rough cut"`).
4. **Engineer the first 3 seconds:**
   - 0.0–1.0 s: Full-screen speaker hook or striking stock/generated visual.
   - 1.0–3.0 s: Visual pattern interrupt — drop a `hook-banner` or `hook-stat` via `video-edit-motion-card` + punctuate with `video-edit-add-sfx` (`whoosh-fast` or `pop-crisp`).
5. **Layer dynamic rhythm (visual change every 2–4 s):**
   - Alternate full-screen A-roll, full-screen B-roll/motion cards, and **PiP facecam + motion card** (pass `facecamSlot: "right"` for 16:9 or `"bottom"` for 9:16 to `video-edit-motion-card`, then apply the returned `facecamPlacement.overlayProps` to an overlay A-roll clip!).
   - Punctuate key reveals with `video-edit-add-sfx` (`pop-crisp`, `chime-ding`, `hit-impact`).
6. **Audio polish & captions:**
   - Add music with `video-edit-music` (or library audio) and set `{ volume: 0.25, duckUnderSpeech: true }` via `video-edit-apply-ops`.
   - Add captions with `video-edit-caption` (`style: "karaoke"` or `"bold"`), optionally customizing `captionFormat` (`font`, `color`, `highlightColor`, `yPercent`).
   - Apply brand consistency with `video-edit-apply-brand-kit`.
7. **Render & Mandatory QA:**
   - Queue `video-edit-render`, poll `video-edit-render-status` until `succeeded`.
   - Run `studio-qa-asset` (`preset: "video-qa"`) on the rendered `assetId`. Fix any `fail` defects and re-render before handing off via `studio-review-asset` or `studio-request-partner-signoff`.
   - If the format performs well, save it with `video-edit-template-save` for one-click reuse!
