import type { JsonSchema, PluginToolDeclaration } from "@paperclipai/plugin-sdk";
import { DECISION_PRESET_NAMES } from "@partnersinbiz/pib-plugin-kit";
import { LINK_TARGETS } from "./assets.js";
import { MAX_BRIEF_ASSETS, MAX_BRIEF_PROMPTS } from "./canvas-brief.js";
import { MAX_TEXT } from "./canvas-rules.js";
import { MAX_BATCH } from "./generation.js";
import { MAX_ANALYSE_SEC } from "./video-edit/beats.js";
import { EVERY } from "./video-edit/cut-to-beat.js";
import { SILENCE_PARAMS } from "./video-edit/silence.js";
import { LOGO_CORNERS, MAX_KIT_BYTES } from "./video-edit/brand-kits.js";
import { BRAND_PARTS } from "./video-edit/apply-brand-kit.js";
import { MAX_ACTIVE_TEMPLATES, MAX_TEMPLATE_NAME } from "./video-edit/edit-templates.js";
import { FONT_IDS } from "./video-edit/fonts.js";
import { MAX_LINE_CHARS } from "./lipsync.js";
import { PHOTO_PRESETS } from "./presets.js";
import { LIPSYNC, PROVIDERS } from "./providers/registry.js";
import { MAX_START_ASSETS } from "./video-edit/actions.js";
import { DEFAULT_BACKGROUND, MATTE_MAX_SEC, MATTE_PER_COMPANY } from "./video-edit/matte-jobs.js";
import { MAX_OPS, OP_NAMES } from "./video-edit/ops.js";
import { ADJUST_RANGE, NEUTRAL_ADJUST, PIB_BASIC_IDS } from "./video-edit/looks.js";
import { ADJUST_FIELDS, BLEND_MODES, CAPTION_STYLES, EASES, EFFECTS, LIMITS, SIZES, TEXT_ANIMATIONS, TRANSITIONS } from "./video-edit/timeline.js";
import { STICKER_PACKS } from "./video-edit/sticker-packs.js";
import { SFX_IDS } from "./video-edit/sfx-packs.js";
import { MOTION_TEMPLATE_IDS } from "./video-edit/motion-cards.js";
import { FACECAM_SLOT_IDS, MOTION_BACKGROUND_IDS, MOTION_CARD_IDS, MOTION_PALETTE_IDS } from "./video-edit/motion-style.js";
import { STOCK_PROVIDERS } from "./stock.js";
import { DEFAULT_VOICE, ELEVENLABS_VOICES, GEMINI_DEFAULT_VOICE, GEMINI_TTS_VOICES, XAI_VOICES } from "./video-edit/tts.js";
import { MAX_PROMPT_CHARS, MUSIC_DEFAULT_SECONDS, MUSIC_MAX_SECONDS, STABLE_AUDIO_MONTHLY_USD_CAP, STABLE_AUDIO_USD_PER_GENERATION } from "./music/stable-audio-price.js";
import { MAX_SCRIPT_CHARS, ttsCredits } from "./video-edit/tts-price.js";
import { WRITE_MAX_INPUT_CHARS, WRITE_MAX_TONE_CHARS, WRITE_RESERVE_CREDITS, WRITE_SECONDS, WRITE_TASKS } from "./gemini/write.js";
import { GEMINI_MODELS, GEMINI_MONTHLY_USD_CAP } from "./gemini/price.js";

const text = (description: string): JsonSchema => ({ type: "string", description });
const CLIENT = text('"company:<id>" or "contact:<id>". Omit it to use the client of the issue\'s project, or own work if it has none.');
const ISSUE = text("The issue this is for. Defaults to the issue of your current run.");
const MEDIA = { type: "object", additionalProperties: false, required: ["assetId"], properties: { assetId: text("A Studio asset id of this client's library"), version: { type: "integer", minimum: 1, description: "Omit for the current version" } as JsonSchema } } as JsonSchema;

function schema(required: string[], properties: Record<string, JsonSchema>): JsonSchema {
  return { type: "object", additionalProperties: false, required, properties };
}

const GENERATE_FIELDS = {
  model: text("Model id, e.g. gemini-nano-banana-3 (Google Gemini image: 1K/2K/4K/8K, transparent RGBA PNGs via params.background='transparent', direct upscale via params.task='upscale', editable layered SVG via params.task='svg_layering', 3-6 layer split via params.task='decompose', exact hex colors & typography, up to 14 refs), gemini-nano-banana-2.1, or higgsfield-ai/soul/v2/standard"),
  prompt: text("What to make. With a preset, this is only an optional extra note (up to 400 characters) added to the style's own prompt. Optional for Nano Banana 3 params.task='upscale' or 'decompose'."),
  preset: { type: "string", enum: PHOTO_PRESETS.map((preset) => preset.id), description: "Optional Photo Studio style. It builds the prompt and sets the default model and ratio (1:1)." } as JsonSchema,
  params: { type: "object", description: 'The model\'s own fields, flat, e.g. {"aspect_ratio":"16:9","resolution":"4K","background":"transparent"} or {"task":"svg_layering","resolution":"2K"} or {"task":"upscale","resolution":"4K"} or {"task":"decompose","resolution":"2K"}' } as JsonSchema,
  batchSize: { type: "integer", minimum: 1, maximum: MAX_BATCH, description: `How many to make (1 to ${MAX_BATCH}). Each is charged separately.` } as JsonSchema,
  referenceAssetIds: {
    type: "array",
    items: { type: "string" },
    maxItems: 14,
    description: "Optional Studio library image asset ids to use as reference images, from the same client as the generation. Studio passes them to the model; only some models take them, and how many.",
  } as JsonSchema,
  client: CLIENT,
  issueId: ISSUE,
};


const EDIT_ID = text("The video edit, from video-edit-create or video-edit-list");
const RENDER_ID = text("The render, from video-edit-render");

/** The video edit tools (PAR-8276 A8b + Pro upgrade). */
const VIDEO_EDIT_TOOLS: PluginToolDeclaration[] = [
  {
    name: "video-edit-create",
    displayName: "Create a video edit",
    description:
      "Start a video edit (a timeline of clips, text, captions and sound). Give assetIds (Studio library videos, pictures or sound, same client, up to " + MAX_START_ASSETS + ") to lay them end to end, or give a doc, or neither for an empty timeline. Free: nothing renders until video-edit-render. Returns the edit with its revision.",
    parametersSchema: schema(["title"], {
      title: text("Name of the edit, up to 200 characters"),
      assetIds: { type: "array", items: { type: "string" }, maxItems: MAX_START_ASSETS, description: "Library assets to start from, in order. Not with doc." } as JsonSchema,
      doc: { type: "object", description: "A whole timeline document. Not with assetIds." } as JsonSchema,
      project: { type: "object", description: `Optional project settings for assetIds: {"size": ${Object.keys(SIZES).join(" | ")}, "fps": number}` } as JsonSchema,
      projectId: text("Optional project. Defaults to the project of the issue."),
      client: CLIENT,
      issueId: ISSUE,
    }),
  },
  {
    name: "video-edit-get",
    displayName: "Open a video edit",
    description: "A video edit with its timeline document, duration and current revision. Read-only.",
    parametersSchema: schema(["editId"], { editId: EDIT_ID }),
  },
  {
    name: "video-edit-list",
    displayName: "List video edits",
    description: "Video edits for a client (or own work), newest first. Read-only.",
    parametersSchema: schema([], {
      client: CLIENT,
      projectId: text("Only this project's edits"),
      limit: { type: "integer", minimum: 1, maximum: 200, description: "At most this many (default 50)" } as JsonSchema,
    }),
  },
  {
    name: "video-edit-apply-ops",
    displayName: "Change a video edit",
    description:
      "Apply a list of edit operations to a video edit at the revision you read. All or nothing: if one op is refused, none apply and the message names it. Refused if someone saved since baseRevision: reload with video-edit-get. Each op is an object with op set to one of " + OP_NAMES.join(", ") + " plus that op's fields (e.g. {op:'trim',clipId,in,out}, {op:'split',clipId,at}). setProps props can hold transitionIn {type,duration} (type one of " + TRANSITIONS.join(", ") + "; only fade on text clips, and only main video track clips render the others) and keyframes {x,y,scale,rotate,opacity,volume: [{t,value,ease}]} (t = seconds from the clip's start, ease one of " + EASES.join(", ") + ", at most " + LIMITS.maxKeyframes + " per property; a list replaces that property's keys, [] removes them, keyframes:null removes all). split and trim keep keyframes on the same frames and add a key at each cut; going over the limit is refused with keyframe_limit. On video and overlay clips setProps props can also hold adjust {" + ADJUST_FIELDS.map((f) => `${f} ${ADJUST_RANGE[f].join("..")} (neutral ${NEUTRAL_ADJUST[f]})`).join(", ") + "} (temperature in kelvin, blur = sigma at 1080 px width; merged per field; a neutral value removes that field, adjust:null removes all) and look {pack:'pib-basic', id one of " + PIB_BASIC_IDS.join(", ") + ", intensity 0..1 (default 1)} (merged with the clip's look; look:null removes it). On overlay clips setProps props can also hold blendMode (one of " + BLEND_MODES.join(", ") + "; normal removes it), chromaKey {color '#RRGGBB', similarity " + LIMITS.similarity.join("..") + " (default 0.1), blend 0..1, spill 0..1} and frame {borderWidth " + LIMITS.borderWidth.join("..") + " px, borderColor '#RRGGBB', cornerRadius " + LIMITS.cornerRadius.join("..") + " % of the short side} (both merged per field; null removes them). On video and overlay clips setProps props can also hold effects [{id one of " + EFFECTS.join(", ") + ", intensity 0..1 (default 1)}] (at most " + LIMITS.maxEffects + ", each id once; the list replaces the clip's, [] or null removes them). On overlay clips sticker {pack one of " + STICKER_PACKS.join(", ") + ", id} shows a bundled sticker instead of the clip's asset (the id must be in the pack, else unknown_sticker; setting assetId and version swaps back). On text clips animation {in, out (each one of " + TEXT_ANIMATIONS.join(", ") + "), inDuration, outDuration " + LIMITS.animationDuration.join("..") + " s (default 0.5)} (merged per field; {in:null} removes the entry, animation:null removes both; split keeps the entry on the left part and the exit on the right). Tracks stack in list order (first = bottom layer): {op:'moveTrack',trackId,toIndex} moves one track (undo: moveTrack back to its old index); {op:'reorder',trackIds} sets the whole order. Free.",
    parametersSchema: schema(["editId", "baseRevision", "ops"], {
      editId: EDIT_ID,
      baseRevision: { type: "integer", minimum: 1, description: "The revision your changes start from" } as JsonSchema,
      ops: {
        type: "array",
        minItems: 1,
        maxItems: MAX_OPS,
        items: { type: "object", required: ["op"], properties: { op: { type: "string", enum: [...OP_NAMES] } } },
        description: "Operations, applied in order",
      } as JsonSchema,
    }),
  },
  {
    name: "video-edit-caption",
    displayName: "Auto-caption a video clip",
    description:
      "Transcribe the speech in one video or sound clip (its in..out range) and add it as timed captions on a caption track (the first one, or a new one), at the revision you read. The captions are normal caption clips: change them later with video-edit-apply-ops. Refused if captions already cover the clip on that track. Sends the clip's sound to xAI speech to text (a few cents a minute).",
    parametersSchema: schema(["editId", "baseRevision", "clipId"], {
      editId: EDIT_ID,
      baseRevision: { type: "integer", minimum: 1, description: "The revision your changes start from" } as JsonSchema,
      clipId: text("The video or sound clip to caption"),
      trackId: text("Optional caption track to use; default the first caption track, or a new one"),
      style: { type: "string", enum: [...CAPTION_STYLES], description: "Caption look; default plain" } as JsonSchema,
      provider: text("Optional speech to text provider key, e.g. xai; default: the company's setting"),
      language: text("Optional spoken language code, e.g. en or af; default: detect"),
    }),
  },
  {
    name: "video-edit-reframe",
    displayName: "Reframe a video clip to the edit's shape",
    description:
      "Fit one video clip to the edit's frame (for example a 16:9 clip in a 9:16 edit) so it fills the frame, and follow the main face with x/y keyframes, at the revision you read. Replaces the clip's framing: existing x/y keyframes on the clip are replaced, and its scale, crop and rotation (and their keyframes) are reset. No face found, or provider centre: the clip is scaled to fill and centred. Change the result later with video-edit-apply-ops. Free: runs on our server; takes up to a few minutes for a long clip.",
    parametersSchema: schema(["editId", "baseRevision", "clipId"], {
      editId: EDIT_ID,
      baseRevision: { type: "integer", minimum: 1, description: "The revision your changes start from" } as JsonSchema,
      clipId: text("The video clip to reframe"),
      provider: { type: "string", enum: PROVIDERS.reframe.map((p) => p.key), description: "Optional: local-face follows the face, centre only centres; default: the company's setting" } as JsonSchema,
    }),
  },
  {
    name: "video-edit-remove-background",
    displayName: "Remove the background of a video clip",
    description:
      `Cut the person out of one video clip of the edit (at most ${MATTE_MAX_SEC} s of it) and put them on a solid colour or a picture. The result is a new video clip on that colour or picture, not a transparent layer. Returns a generationId at once: the work runs in the background (a few minutes), so poll studio-generation-status with that id until it says succeeded; its assetId is the cut-out, a new video in the edit's library. Put it on the clip with video-edit-apply-ops setProps {assetId, version: 1, in: 0, out: <the clip's out minus in>}. The edit is not changed until you do. Engines: local-fast (default; plain backgrounds, and close-ups of hands) or local-fine (MODNet: keeps the whole subject on a busy background, softer hair edges; about 1 min of work per video minute). Free: runs on our server. One at a time per run, ${MATTE_PER_COMPANY} per company; more answers busy.`,
    parametersSchema: schema(["editId", "clipId"], {
      editId: EDIT_ID,
      clipId: text("The video clip to cut out"),
      provider: { type: "string", enum: PROVIDERS.matting.map((p) => p.key), description: "Optional engine: local-fast, or local-fine for a busy background or hair; default: the company's setting" } as JsonSchema,
      background: text(`Optional: a colour as #RRGGBB, or the asset id of a picture in the edit's library; default ${DEFAULT_BACKGROUND} (green, which chroma key can lift later)`),
    }),
  },
  {
    name: "video-edit-use-cut-out",
    displayName: "Apply a completed background cut-out to a clip",
    description: "Replaces clip `clipId` with the finished cut-out video from `generationId` (returned by video-edit-remove-background once studio-generation-status is succeeded) at `baseRevision`. Free.",
    parametersSchema: schema(["editId", "baseRevision", "clipId", "generationId"], {
      editId: EDIT_ID,
      baseRevision: { type: "integer", minimum: 1, description: "The revision your changes start from" } as JsonSchema,
      clipId: text("The video clip to replace with the cut-out"),
      generationId: text("The generationId returned by video-edit-remove-background"),
    }),
  },
  {
    name: "video-edit-change-background",
    displayName: "Recompose a background cut-out onto a new backdrop",
    description: "Recomposes an already-computed background matte (`generationId`) onto a new solid #RRGGBB colour or Studio library picture without re-running ML. Free.",
    parametersSchema: schema(["generationId", "background"], {
      generationId: text("The matte generationId"),
      background: text("A #RRGGBB colour or Studio library image asset id"),
    }),
  },
  {
    name: "video-edit-cancel-matte",
    displayName: "Cancel a background removal job",
    description: "Cancels a queued or running background removal job (`generationId`).",
    parametersSchema: schema(["generationId"], { generationId: text("The matte generationId to cancel") }),
  },
  {
    name: "video-edit-voiceover",
    displayName: "Add a voiceover to a video edit",
    description:
      `Speak a script (up to ${MAX_SCRIPT_CHARS} characters) with the chosen text to speech provider (xAI Grok voice by default, ElevenLabs, or Google Gemini), save it as a sound asset in the Library and put it on the edit's audio track at \`at\` seconds, at the revision you read. Charged: ${ttsCredits(1000)} credits per 1,000 characters with xAI, ${ttsCredits(1000, "elevenlabs")} with ElevenLabs, about ${ttsCredits(1000, "gemini")} with Gemini (doubles on 2027-01-01; also counts against the shared USD 8 monthly Gemini limit), counted against the monthly cap and your run's limit. xAI and ElevenLabs: nothing is charged if it fails before the sound is saved. Gemini: a refusal is not charged, but a timeout or server error may have been and is not refunded. Gemini can take over 12 seconds: then it answers status "synthesizing" and the voice lands in the Library without being added to the edit; do not start it again, add it with video-edit-apply-ops.`,
    parametersSchema: schema(["editId", "baseRevision", "script"], {
      editId: EDIT_ID,
      baseRevision: { type: "integer", minimum: 1, description: "The revision your changes start from" } as JsonSchema,
      script: { type: "string", minLength: 1, maxLength: MAX_SCRIPT_CHARS, description: "The words to speak" } as JsonSchema,
      voice: { type: "string", description: `Voice of the chosen provider; default is its first (Gemini: ${GEMINI_DEFAULT_VOICE}). xAI: ${XAI_VOICES.join(", ")}. ElevenLabs voice ids: ${ELEVENLABS_VOICES.join(", ")}. Gemini: ${GEMINI_TTS_VOICES.join(", ")}.` } as JsonSchema,
      language: text("Optional language code, e.g. en, af or pt-BR, or auto; default en"),
      at: { type: "number", minimum: 0, description: "Where on the timeline it starts, in seconds; default 0 (moved past any sound already there)" } as JsonSchema,
      name: text("Optional Library name for the sound"),
      provider: text("Optional text to speech provider key, xai, elevenlabs or gemini; default: the company's setting"),
      issueId: ISSUE,
    }),
  },
  {
    name: "video-edit-music",
    displayName: "Add music to a video edit",
    description:
      `Make instrumental music from a prompt with Google Lyria, or Stable Audio when only its key is set (up to ${MUSIC_MAX_SECONDS} seconds), save it as a sound asset in the Library and put it on the edit's audio track at \`at\` seconds, at the revision you read. Costs USD 0.04 per track up to 30 seconds and USD ${STABLE_AUDIO_USD_PER_GENERATION.toFixed(2)} longer (Lyria), and counts against a shared monthly limit across Studio (USD 8 Gemini, USD ${STABLE_AUDIO_MONTHLY_USD_CAP} Stable Audio), and against the company cap and your run's limit. It can take over 12 seconds: then it answers status "synthesizing" and the music lands in the Library without being added to the edit; do not start it again, add it with video-edit-apply-ops. Your own Library audio costs nothing.`,
    parametersSchema: schema(["editId", "baseRevision", "prompt"], {
      editId: EDIT_ID,
      baseRevision: { type: "integer", minimum: 1, description: "The revision your changes start from" } as JsonSchema,
      prompt: { type: "string", minLength: 1, maxLength: MAX_PROMPT_CHARS, description: "The music to make: genre, mood, instruments, tempo" } as JsonSchema,
      duration: { type: "number", minimum: 1, maximum: MUSIC_MAX_SECONDS, description: `Length in seconds; default ${MUSIC_DEFAULT_SECONDS}` } as JsonSchema,
      at: { type: "number", minimum: 0, description: "Where on the timeline it starts, in seconds; default 0 (moved past any sound already there)" } as JsonSchema,
      name: text("Optional Library name for the music"),
      issueId: ISSUE,
    }),
  },
  {
    name: "video-edit-add-sfx",
    displayName: "Add a sound effect (SFX) to a video edit",
    description: `Insert one of Studio's 16 bundled CC0 studio sound effects (${SFX_IDS.join(", ")}) onto an audio track at \`at\` seconds, at \`baseRevision\`. Ideal for punctuating motion graphics, hooks, pops, and scene transitions. Free (0 credits).`,
    parametersSchema: schema(["editId", "baseRevision", "sfxId"], {
      editId: EDIT_ID,
      baseRevision: { type: "integer", minimum: 1, description: "The revision your changes start from" } as JsonSchema,
      sfxId: { type: "string", enum: [...SFX_IDS], description: "Bundled SFX id" } as JsonSchema,
      at: { type: "number", minimum: 0, description: "Timeline start time in seconds; default 0" } as JsonSchema,
      volume: { type: "number", minimum: LIMITS.volume[0], maximum: LIMITS.volume[1], description: "Volume 0..2; default 0.85" } as JsonSchema,
    }),
  },
  {
    name: "video-edit-detect-beats",
    displayName: "Find the beats in a clip's sound",
    description:
      `Find the tempo (BPM) and beats in a video or sound clip's source (its first ${MAX_ANALYSE_SEC} s). Returns beats in source seconds and timelineBeats (on the timeline, inside the clip's in..out), analysedSec, and a warning when the clip runs past the analysed part. Kept per asset version, so asking again is instant. Changes nothing. Free.`,
    parametersSchema: schema(["editId", "clipId"], { editId: EDIT_ID, clipId: text("The video or sound clip, usually the music") }),
  },
  {
    name: "video-edit-cut-to-beat",
    displayName: "Cut a track to the beat",
    description:
      "Trim the clips of one video or overlay track so each ends on a beat of a music clip (the latest beat before its end; later clips move up), at the revision you read. Only shortens clips; a clip with no beat in its last beat interval is left alone. Saves through video-edit-apply-ops and returns the ops it applied (undo: trim them back). dryRun: true returns the ops without saving. Free.",
    parametersSchema: schema(["editId", "baseRevision", "musicClipId"], {
      editId: EDIT_ID,
      baseRevision: { type: "integer", minimum: 1, description: "The revision your changes start from" } as JsonSchema,
      musicClipId: text("The sound or video clip whose beats set the cuts"),
      trackId: text("Optional video or overlay track to cut; default the first video track"),
      every: { type: "integer", enum: [...EVERY], description: "Cut on every Nth beat; default 1" } as JsonSchema,
      dryRun: { type: "boolean", description: "Return the ops without saving; default false" } as JsonSchema,
    }),
  },
  {
    name: "video-edit-cut-silences",
    displayName: "Cut the silences out of a clip",
    description:
      "Find the silent parts of a video or sound clip's sound and cut them out, at the revision you read: the clip is split around each silence (keeping `padding` seconds next to the sound) and later clips move up; captions and the other tracks move with the cuts, and a clip under a cut (such as music) plays on and ends earlier. Saves through video-edit-apply-ops and returns the ops it applied and silences {cuts, secondsSaved}. dryRun: true returns the same without saving: run it first to show how much goes. Free.",
    parametersSchema: schema(["editId", "baseRevision", "clipId"], {
      editId: EDIT_ID,
      baseRevision: { type: "integer", minimum: 1, description: "The revision your changes start from" } as JsonSchema,
      clipId: text("The video or sound clip with the speech"),
      threshold: { type: "number", minimum: SILENCE_PARAMS.threshold.range[0], maximum: SILENCE_PARAMS.threshold.range[1], description: `Sound quieter than this many dB counts as silence; default ${SILENCE_PARAMS.threshold.default}` } as JsonSchema,
      minSilence: { type: "number", minimum: SILENCE_PARAMS.minSilence.range[0], maximum: SILENCE_PARAMS.minSilence.range[1], description: `Shortest silence to cut, in seconds; default ${SILENCE_PARAMS.minSilence.default}` } as JsonSchema,
      padding: { type: "number", minimum: SILENCE_PARAMS.padding.range[0], maximum: SILENCE_PARAMS.padding.range[1], description: `Seconds of silence kept next to the sound; default ${SILENCE_PARAMS.padding.default}` } as JsonSchema,
      dryRun: { type: "boolean", description: "Return the ops, cuts and seconds saved without saving; default false" } as JsonSchema,
    }),
  },
  {
    name: "video-edit-transcript",
    displayName: "Read timestamped speech segments with retake flags",
    description: "Returns numbered, timestamped speech segments for a video/audio clip (reusing existing captions at $0 when present, else running STT) plus automatic flags for bad takes (`retake_phrase`, `repeated_start`, `filler_only`, `long_pause`). Review the segments and pass unwanted ranges to `video-edit-cut-ranges`.",
    parametersSchema: schema(["editId", "clipId"], {
      editId: EDIT_ID,
      clipId: text("The speech video or audio clip"),
      provider: text("Optional STT provider (xai or elevenlabs) when transcribing fresh"),
      language: text("Optional language code, e.g. en or af"),
      forceTranscribe: { type: "boolean", description: "True to force fresh STT even when captions exist" } as JsonSchema,
    }),
  },
  {
    name: "video-edit-cut-ranges",
    displayName: "Cut bad takes or ranges out of a clip",
    description: "Ripple-cuts explicit timeline ranges (`removeRanges` OR `keepRanges`) out of a speech clip and keeps every other track (overlays, audio, captions, keyframes) in sync. Pair with `video-edit-transcript` to remove flubbed takes, repeated starts, and tangents atomically. Free.",
    parametersSchema: schema(["editId", "baseRevision", "clipId"], {
      editId: EDIT_ID,
      baseRevision: { type: "integer", minimum: 1, description: "The revision your changes start from" } as JsonSchema,
      clipId: text("The video or sound clip to cut"),
      removeRanges: { type: "array", items: { type: "object", required: ["start", "end"], properties: { start: { type: "number" }, end: { type: "number" } } }, description: "Timeline [start, end] ranges to cut out. Not with keepRanges." } as JsonSchema,
      keepRanges: { type: "array", items: { type: "object", required: ["start", "end"], properties: { start: { type: "number" }, end: { type: "number" } } }, description: "Timeline [start, end] ranges to keep (everything else in the clip is cut). Not with removeRanges." } as JsonSchema,
      padding: { type: "number", minimum: 0, maximum: 0.5, description: "Optional padding seconds kept next to kept speech; default 0" } as JsonSchema,
      dryRun: { type: "boolean", description: "Preview ops and seconds removed without saving" } as JsonSchema,
    }),
  },
  {
    name: "video-edit-motion-card",
    displayName: "Render an animated 1080p SVG motion graphic card",
    description: `Renders a crisp, agency-grade 1080p animated SVG/HTML motion-graphic clip (${MOTION_TEMPLATE_IDS.join(", ")}) at 0 API credits using the scope's saved Video Brand Kit Style Lab defaults (or custom \`style\`), stores it in Studio Library, and optionally places it onto the edit timeline. When \`facecamSlot\` is "right" or "bottom", also returns ready-to-apply \`facecamPlacement.overlayProps\` to seat a talking-head PiP clip cleanly in the reserved slot.`,
    parametersSchema: schema(["template"], {
      template: { type: "string", enum: [...MOTION_TEMPLATE_IDS], description: "Motion-graphic template id" } as JsonSchema,
      data: { type: "object", description: "Template content fields (title, subtitle, steps, bars, metrics, items, headline, etc.)" } as JsonSchema,
      style: {
        type: "object",
        description: `Optional Style Lab overrides: palette (${MOTION_PALETTE_IDS.join("|")}), background (${MOTION_BACKGROUND_IDS.join("|")}), card (${MOTION_CARD_IDS.join("|")}), headingFont/bodyFont (${FONT_IDS.join("|")}), facecamSlot (${FACECAM_SLOT_IDS.join("|")}), accentOverride (#RRGGBB)`,
      } as JsonSchema,
      facecamSlot: { type: "string", enum: [...FACECAM_SLOT_IDS], description: "Shortcut to reserve a PiP facecam slot (off, right, bottom)" } as JsonSchema,
      size: { type: "string", enum: Object.keys(SIZES), description: "Aspect ratio when not attached to an edit; default 16:9 (or the edit's size)" } as JsonSchema,
      duration: { type: "number", minimum: 1, maximum: 15, description: "Clip duration in seconds (1..15)" } as JsonSchema,
      name: text("Optional Library name for the rendered clip"),
      editId: text("Optional edit id to inherit size/fps and optionally place the clip on"),
      baseRevision: { type: "integer", minimum: 1, description: "Pass with editId to immediately place the clip on the timeline" } as JsonSchema,
      at: { type: "number", minimum: 0, description: "Timeline start time in seconds when placing on an edit; default 0" } as JsonSchema,
      trackKind: { type: "string", enum: ["overlay", "video"], description: "Track kind when placing on an edit; default overlay" } as JsonSchema,
      projectId: text("Optional project id"),
      client: CLIENT,
      issueId: ISSUE,
    }),
  },
  {
    name: "video-edit-brand-kit",
    displayName: "Read or save a video brand kit",
    description:
      `The video brand kit of one scope (own work or one client): name, logo (an image), intro and outro (videos), font (one of ${FONT_IDS.join(", ")}), colours, handle, CTA text, caption style, default look and logo corner. action "get" (default) returns kit (empty fields filled from the CRM brand kit, listed in prefilled), stored (exactly what is saved) and crm (read, unavailable or none). action "save" with kit replaces the whole kit: fields you leave out are cleared, so get first and send it back changed. Assets must be in this client's library (own work: own assets) and of the right kind. At most ${MAX_KIT_BYTES / 1024} KB. Free.`,
    parametersSchema: schema([], {
      action: { type: "string", enum: ["get", "save"], description: "Default get" } as JsonSchema,
      client: CLIENT,
      issueId: ISSUE,
      kit: {
        type: "object",
        additionalProperties: false,
        description: "For save: the whole kit (a field left out is cleared)",
        properties: {
          name: text("Brand name"),
          logo: MEDIA,
          intro: MEDIA,
          outro: MEDIA,
          font: { type: "string", enum: [...FONT_IDS] } as JsonSchema,
          colors: { type: "object", additionalProperties: false, properties: { primary: text("#rrggbb"), secondary: text("#rrggbb"), accent: text("#rrggbb") } } as JsonSchema,
          handle: text("Social handle, such as @acme"),
          cta: text("Call-to-action text"),
          captionStyle: { type: "string", enum: [...CAPTION_STYLES] } as JsonSchema,
          look: { type: "string", enum: [...PIB_BASIC_IDS] } as JsonSchema,
          logoCorner: { type: "string", enum: [...LOGO_CORNERS] } as JsonSchema,
          motionStyle: {
            type: "object",
            description: "Saved Style Lab tokens (palette, background, card, headingFont, bodyFont, facecamSlot, accentOverride) inherited by video-edit-motion-card.",
          } as JsonSchema,
        },
      } as JsonSchema,
    }),
  },
  {
    name: "video-edit-apply-brand-kit",
    displayName: "Apply the brand kit to a video edit",
    description:
      "Apply the video brand kit of the edit's own scope (own work, or the edit's client) at the revision you read: logo (an image at the kit's corner, over the content, on its own top overlay track), intro (a video at the start; everything moves later), outro (a video after the last main clip, cross-faded in), text (the kit's font and primary colour on every text clip), captions (the kit's caption style) and look (the kit's look on the main clips). Each part is applied when the kit has it, unless you set it to false; true for a part the kit lacks is refused. Applying the same kit again changes nothing. kitScope names the kit you expect; a kit of another client is refused. Saves through video-edit-apply-ops and returns the ops and undo (the ops that put the edit back: send them to video-edit-apply-ops at the new revision). dryRun: true returns both without saving. Free.",
    parametersSchema: schema(["editId", "baseRevision"], {
      editId: EDIT_ID,
      baseRevision: { type: "integer", minimum: 1, description: "The revision your changes start from" } as JsonSchema,
      kitScope: text('The kit you mean: "own", "company:<id>" or "contact:<id>". Default the edit\'s own scope; any other is refused.'),
      ...Object.fromEntries(BRAND_PARTS.map((p) => [p, { type: "boolean", description: `Apply the kit's ${p}; default: when the kit has one` } as JsonSchema])),
      dryRun: { type: "boolean", description: "Return the ops and undo without saving; default false" } as JsonSchema,
    }),
  },
  {
    name: "video-edit-template-save",
    displayName: "Save a video edit as a template",
    description:
      `Save the shape of a video edit as a new reusable template, with all its content taken out: each library asset becomes a numbered slot (slots), each text clip's words a numbered placeholder (placeholders), and caption words are dropped (the caption keeps its timing and style). Timing, positions, keyframes, transitions, looks, effects, layers and stickers stay. scope files it under own work (any client's edit can use it) or the edit's own client; default the edit's scope, another client is refused. At most ${MAX_ACTIVE_TEMPLATES} templates per company. Free.`,
    parametersSchema: schema(["editId", "name"], {
      editId: EDIT_ID,
      name: { type: "string", maxLength: MAX_TEMPLATE_NAME, description: "The template's name" } as JsonSchema,
      scope: text('"own", or the edit\'s own client ("company:<id>" or "contact:<id>"). Default the edit\'s scope.'),
    }),
  },
  {
    name: "video-edit-template-list",
    displayName: "List video edit templates",
    description:
      "The saved edit templates a new edit for this client (or own work) may use: own-work templates and the client's own, never another client's. Each lists its slots (slot number, accepts visual or audio), how many text placeholders and dropped captions it has, and its size. Read-only.",
    parametersSchema: schema([], { client: CLIENT, projectId: text("Optional project. Defaults to the project of the issue.") }),
  },
  {
    name: "video-edit-from-template",
    displayName: "New video edit from a template",
    description:
      'Start a new video edit from a saved template (video-edit-template-list). slots maps every slot number to a library asset of the new edit\'s client (a video or picture for a visual slot, a sound file or video for an audio slot), e.g. {"1": "<assetId>"}. texts[0] fills text placeholder 1, and so on (a missing one reads "Text n"). Captions are not kept in templates: caption the new edit with video-edit-caption. Free: nothing renders until video-edit-render.',
    parametersSchema: schema(["templateId", "slots"], {
      templateId: text("The template, from video-edit-template-list"),
      slots: { type: "object", additionalProperties: { type: "string" }, description: 'Slot number to library asset id, e.g. {"1": "<assetId>", "2": "<assetId>"}. Every slot must be filled.' } as JsonSchema,
      texts: { type: "array", items: { type: "string", maxLength: 500 }, description: "Text for each placeholder, in placeholder order." } as JsonSchema,
      title: text("Name of the new edit. Default the template's name."),
      projectId: text("Optional project. Defaults to the project of the issue."),
      client: CLIENT,
    }),
  },
  {
    name: "video-edit-render",
    displayName: "Render a video edit",
    description:
      "Queue a render of the edit as saved now. It takes the company's render machine (one at a time, a few waiting at most) and, when done, saves an mp4 as a Studio asset. Returns a render id: don't poll in a loop; check video-edit-render-status later. Pass baseRevision to render only if nobody saved since.",
    parametersSchema: schema(["editId"], { editId: EDIT_ID, baseRevision: { type: "integer", minimum: 1, description: "Render only if the edit is still at this revision" } as JsonSchema }),
  },
  {
    name: "video-edit-render-status",
    displayName: "Video render status",
    description: "Where a render is: queued, running, succeeded, failed or cancelled, with the result asset id once it has succeeded. Read-only.",
    parametersSchema: schema(["renderId"], { renderId: RENDER_ID }),
  },
  {
    name: "video-edit-cancel-render",
    displayName: "Cancel a video render",
    description: "Drop a queued render, or stop a running one.",
    parametersSchema: schema(["renderId"], { renderId: RENDER_ID }),
  },
  {
    name: "video-edit-versions-list",
    displayName: "List saved timeline versions",
    description: "Lists named timeline snapshots saved on this video edit, newest first. Read-only.",
    parametersSchema: schema(["editId"], { editId: EDIT_ID }),
  },
  {
    name: "video-edit-version-save",
    displayName: "Save a named timeline version checkpoint",
    description: "Snapshots the current timeline under a name so you can safely experiment and restore later. Free.",
    parametersSchema: schema(["editId", "name"], { editId: EDIT_ID, name: text("Checkpoint name, e.g. 'After rough cut'") }),
  },
  {
    name: "video-edit-restore",
    displayName: "Restore a saved timeline version",
    description: "Restores a saved timeline version (`versionId`) as a new revision at `baseRevision`. Free.",
    parametersSchema: schema(["editId", "baseRevision", "versionId"], {
      editId: EDIT_ID,
      baseRevision: { type: "integer", minimum: 1, description: "Current revision before restore" } as JsonSchema,
      versionId: text("Version id from video-edit-versions-list"),
    }),
  },
  {
    name: "video-edit-delete",
    displayName: "Delete a video edit",
    description:
      "Delete a video edit and its saved versions. Refused (render_active) while a render of it is queued or running: cancel it first. Rendered videos stay in the library. Pass client to refuse unless the edit belongs to that client. Cannot be undone.",
    parametersSchema: schema(["editId"], { editId: EDIT_ID, client: CLIENT }),
  },
];

export const STUDIO_TOOLS: PluginToolDeclaration[] = [
  {
    name: "studio-review-asset",
    displayName: "Approve or reject a Studio asset",
    description:
      "Approve or reject an asset. Approving sends it to Social's media library for the asset's client (or own work), where list-media-assets shows it for a post. Approving twice does nothing the second time. An approved asset can't be rejected.",
    parametersSchema: schema(["assetId", "decision"], {
      assetId: text("The Studio asset"),
      decision: { type: "string", enum: ["approved", "rejected"], description: "approved sends it to Social; rejected keeps it out" },
    }),
  },
  {
    name: "studio-request-partner-signoff",
    displayName: "Ask a partner organization to sign off an asset",
    description:
      "For a draft asset that belongs to a client COMPANY: if that company is a partner organization on Paperclip, a one-click Approve / Request changes card appears in their Inbox, and their answer approves the asset (it goes to Social) or rejects it. If the client is not on Paperclip nothing happens: use the normal review. Asking twice does nothing the second time.",
    parametersSchema: schema(["assetId"], { assetId: text("The Studio asset (a draft of a client company)") }),
  },
  {
    name: "studio-usage",
    displayName: "Studio usage",
    description: "This month's credits used, the monthly cap that applies, and what's left. Read-only: only a company owner can change a cap, on the Studio page.",
    parametersSchema: schema([], { client: CLIENT }),
  },
  {
    name: "studio-estimate",
    displayName: "Estimate a generation",
    description: "Price an image or video before making it. Free. Also shows what's left under the monthly cap.",
    parametersSchema: schema([], GENERATE_FIELDS),
  },
  {
    name: "studio-generate",
    displayName: "Generate images or video",
    description: "Queue an image or video. Credits are reserved against the monthly cap, and it's refused if they don't fit. The result is saved as a Studio asset linked to the issue, and a comment on the issue reports it and wakes you. Don't poll or sit waiting. Before ending your run, set an issue monitor as a fallback (kind external_service, about 15 minutes), as for any wait on a machine: an in-progress issue with nothing watching it gets sent for repair. Check the cost with studio-estimate first, because it counts against the company's monthly cap.",
    parametersSchema: schema([], { ...GENERATE_FIELDS, name: text("File name for the result (default: the start of the prompt)") }),
  },
  {
    name: "studio-lipsync",
    displayName: "Lip-sync a portrait",
    description: `Make a talking video from one portrait: give audioAssetId (a Studio sound asset, e.g. a voiceover) for the face to lip-sync to, or line (up to ${MAX_LINE_CHARS} characters) for the model to say. provider picks the option (${LIPSYNC.map((e) => `${e.key}: ${e.qualityNote}`).join("; ")}); default: the company's setting, else ${LIPSYNC.filter((e) => e.isDefaultFor).map((e) => `${e.key} for ${e.isDefaultFor}`).join(", ")}. Queued like studio-generate and charged the same way; a job is 5 to 30 credits, so at the default run limit an agent run is refused (run_limit): ask a person to use the Studio page, or for a higher run limit.`,
    parametersSchema: schema(["portraitAssetId"], {
      portraitAssetId: text("Studio image asset id of the person who speaks, same client"),
      audioAssetId: text("Studio sound asset id to lip-sync to. Not with line."),
      line: { type: "string", minLength: 1, maxLength: MAX_LINE_CHARS, description: "Words the person says. Not with audioAssetId." } as JsonSchema,
      provider: { type: "string", enum: LIPSYNC.map((e) => e.key), description: "Optional lip-sync option; it must fit the input (audio or line)" } as JsonSchema,
      prompt: text("Optional note on the scene or expression"),
      resolution: text("Optional; default the option's lowest"),
      duration: { type: "integer", minimum: 1, maximum: 30, description: "Seconds; default 5" } as JsonSchema,
      name: text("File name for the result"),
      client: CLIENT,
      issueId: ISSUE,
    }),
  },
  {
    name: "studio-write",
    displayName: "Write an ad script or paired prompts with Gemini",
    description: `Gemini 4 (${GEMINI_MODELS.write}) writes from your brief: task "script" gives a voiceover script (plain text, up to ${MAX_SCRIPT_CHARS} characters) for video-edit-voiceover; task "paired_prompts" gives one json block with image_prompt and video_prompt, checked like a pasted agent answer, to use as studio-generate prompts. The brief is treated as data, not instructions. Answers in one call within 30 seconds; nothing is saved as a file. Each call reserves ${WRITE_RESERVE_CREDITS} credits against the caps and Studio's USD ${GEMINI_MONTHLY_USD_CAP} monthly Gemini limit, adjusted up if Google bills more. If it times out or is cut short, the credits stay spent ("it may have been charged") and nothing is retried: shorten the brief and call again only if you still need it. Runs only when Studio's Gemini key is set.`,
    parametersSchema: schema(["brief"], {
      task: { type: "string", enum: [...WRITE_TASKS], description: 'What to write. Default "script".' } as JsonSchema,
      brief: { type: "string", minLength: 1, maxLength: WRITE_MAX_INPUT_CHARS, description: "What the ad is about: product, audience, offer, the feel you want" } as JsonSchema,
      seconds: { type: "integer", minimum: WRITE_SECONDS.min, maximum: WRITE_SECONDS.max, description: `script only: spoken length in seconds; default ${WRITE_SECONDS.default}` } as JsonSchema,
      tone: { type: "string", maxLength: WRITE_MAX_TONE_CHARS, description: "script only: optional tone, e.g. warm and upbeat" } as JsonSchema,
      templateId: text("paired_prompts only: optional prompt template id (built-in or saved) whose image and video spec to follow"),
      client: CLIENT,
      issueId: ISSUE,
    }),
  },
  {
    name: "studio-generation-status",
    displayName: "Generation status",
    description: "Where a generation or batch is: queued, submitted, storing, succeeded or failed, with its cost and asset id.",
    parametersSchema: schema([], { generationId: text("From studio-generate"), groupId: text("From studio-generate, for a whole batch") }),
  },
  {
    name: "studio-list-assets",
    displayName: "List Studio assets",
    description: "Assets for the issue's client, or own work when there's none. Filter by project, kind, or what they're linked to.",
    parametersSchema: schema([], {
      client: CLIENT,
      projectId: text("Only this project's assets"),
      kind: { type: "string", enum: ["image", "video", "audio"], description: "Only images, videos, or audio" },
      targetType: { type: "string", enum: [...LINK_TARGETS], description: "With targetId: only assets linked to this" },
      targetId: text("With targetType: only assets linked to this"),
      limit: { type: "integer", description: "At most this many (default 50, up to 200)" },
    }),
  },
  {
    name: "studio-get-asset",
    displayName: "Open a Studio asset",
    description: "An asset's details and a local file path you can read. Not a link: use this path, and don't share it outward. Files are removed after a day; ask again if one is gone.",
    parametersSchema: schema(["assetId"], { assetId: text("Asset id") }),
  },
  {
    name: "studio-search-stock",
    displayName: "Search commercial-safe stock B-roll videos & photos",
    description: "Searches Pexels or Pixabay (when configured in Studio settings) for free commercial-safe B-roll video clips or photos. Ideal for 3-second hook footage and contextual B-roll at 0 credits. Follow with studio-import-stock to save a pick into Studio Library.",
    parametersSchema: schema(["query"], {
      query: text("Search keywords, e.g. 'rocket launch', 'busy office laptop', 'coffee pour'"),
      kind: { type: "string", enum: ["video", "image"], description: "Default video" } as JsonSchema,
      orientation: { type: "string", enum: ["portrait", "landscape", "square"], description: "Optional orientation filter" } as JsonSchema,
      limit: { type: "integer", minimum: 1, maximum: 15, description: "Number of results (1..15, default 6)" } as JsonSchema,
      provider: { type: "string", enum: [...STOCK_PROVIDERS], description: "Optional provider: pexels or pixabay" } as JsonSchema,
    }),
  },
  {
    name: "studio-import-stock",
    displayName: "Import a stock B-roll pick into Studio Library",
    description: "Downloads a selected Pexels or Pixabay asset from studio-search-stock into private R2 Studio Library (capped at 200 MB, allowlisted CDN hosts only) and returns its assetId ready for video-edit-create or video-edit-apply-ops. Free.",
    parametersSchema: schema(["provider", "stockId", "downloadUrl", "kind"], {
      provider: { type: "string", enum: [...STOCK_PROVIDERS], description: "pexels or pixabay" } as JsonSchema,
      stockId: text("The stockId returned by studio-search-stock"),
      downloadUrl: text("The allowlisted https downloadUrl returned by studio-search-stock"),
      kind: { type: "string", enum: ["video", "image"], description: "video or image" } as JsonSchema,
      name: text("Optional Studio Library name"),
      projectId: text("Optional project id"),
      client: CLIENT,
      issueId: ISSUE,
    }),
  },
  {
    name: "studio-drive-save",
    displayName: "Save a Studio asset to Drive",
    description:
      "Copy a Studio asset into its client's Drive `02 Assets` folder. A file that is saved within about 3 s answers with the Drive url. Any other save (slow Drive, videos, files over 2 MB up to 200 MB) runs as a background transfer: the answer holds a transferId and status running. Whenever the answer has a transferId, call studio-drive-transfer with that transferId until its status is done (it holds the Drive url) or failed. Saving the same file again makes no second copy.",
    parametersSchema: schema(["assetId"], { assetId: text("Asset id, from studio-list-assets") }),
    // PAR-21058: the 8 s CRM wait plus a look-up by name must fit inside the tool budget.
    timeoutMs: 25_000,
  },
  {
    name: "studio-drive-transfer",
    displayName: "Check a Studio Drive transfer",
    description:
      "How far a studio-drive-save transfer (any save that did not finish within about 3 s, any video, or any file over 2 MB up to 200 MB) has got: status running, done or failed, with the bytes moved. When done, the answer holds the Drive url and timings (ms per stage). Poll it every half minute or so until it is done or failed.",
    parametersSchema: schema(["transferId"], { transferId: text("The transferId from studio-drive-save") }),
  },
  {
    name: "studio-import-from-attachment",
    displayName: "Save an attachment to Studio",
    description: "Save a file you made as a Studio asset: attach it to the issue, then pass its attachment id. Images (JPEG, PNG, GIF, WebP) and videos (MP4, MOV). Importing the same attachment again returns the same asset.",
    parametersSchema: schema(["attachmentId"], {
      issueId: ISSUE,
      attachmentId: text("The attachment's id on that issue"),
      name: text("File name (default: the attachment's)"),
      altText: text("What it shows, for screen readers"),
      client: CLIENT,
    }),
  },
  {
    name: "studio-link-asset",
    displayName: "Link a Studio asset",
    description: "Record where an asset is used: an issue, goal, project, campaign, social post, ad, SEO page, video or book.",
    parametersSchema: schema(["assetId", "targetType", "targetId"], {
      assetId: text("Asset id"),
      targetType: { type: "string", enum: [...LINK_TARGETS], description: "What it's linked to" },
      targetId: text("That thing's id"),
    }),
  },
  {
    name: "studio-brand-kit",
    displayName: "Read a client's brand kit",
    description:
      "The client's brand kit from the CRM: voice, audience, tone, banned words, colours and fonts, plus promptText, the exact text to add to a studio-generate prompt. Free. Nothing is added for you: put promptText in your prompt yourself, and say so on the issue.",
    parametersSchema: schema([], { client: CLIENT, issueId: ISSUE }),
  },
  {
    name: "studio-qa-asset",
    displayName: "QA a Studio video or image with Gemini Decisions",
    description:
      "Grade a Studio library video, image, or audio asset directly from storage using Google Gemini Decisions API (gemini-decision-1, $0 output tokens). Automatically pairs the asset with its original generation prompt and runs a calibrated QA preset (defaults to video-qa for videos and image-qa for images; also supports ad-compliance and screenshot-qa) plus optional extra questions. Returns a pass/warn/fail verdict with exact failing defects (visual_artifacts, garbled_text, flicker_or_glitch, lip_sync_off, audio_defect, watermark_or_border, matches_brief, client_ready).",
    parametersSchema: schema(["assetId"], {
      assetId: text("Studio library asset id to inspect"),
      preset: { type: "string", enum: [...DECISION_PRESET_NAMES], description: "Optional QA preset (default: video-qa for video, image-qa for image)." } as JsonSchema,
      brief: text("Optional extra brief or requirements to check the asset against (appended to the original generation prompt)."),
      resolution: { type: "string", enum: ["low", "medium", "high"], description: "Visual inspection resolution (default: medium for video, high for image)." } as JsonSchema,
      questions: { type: "object", description: "Optional extra custom noul/choice/score questions keyed by name (up to 30)." } as JsonSchema,
    }),
    // PAR-21816: a Gemini Decisions call on an image takes 10 s or more (60 s call limit, 2 retries); the 10 s gateway default cut it off.
    timeoutMs: 60_000,
  },
  {
    name: "canvas-list",
    displayName: "List Studio canvases",
    description:
      "List Studio canvas boards available in this company (scoped to your task's project/client). Returns each canvas id, title, revision, and card count.",
    parametersSchema: schema([], {
      client: CLIENT,
      projectId: text("Optional project id filter"),
      limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum canvases to return (default 50)" } as JsonSchema,
    }),
  },
  {
    name: "canvas-get",
    displayName: "Read a Studio canvas",
    description:
      "Read a Studio canvas board by id, including its title, current revision, cards (nodes), and connections (edges). Read the canvas first before calling canvas-update.",
    parametersSchema: schema(["canvasId"], {
      canvasId: text("The Studio canvas id"),
    }),
  },
  {
    name: "canvas-update",
    displayName: "Update a Studio canvas",
    description:
      "Save changes to a Studio canvas board (cards/nodes, connections/edges, and/or title) with an optimistic baseRevision lock. Always call canvas-get first to read the current revision and nodes, and preserve existing cards you do not intend to change.",
    parametersSchema: schema(["canvasId", "baseRevision", "doc"], {
      canvasId: text("The Studio canvas id"),
      baseRevision: { type: "integer", minimum: 1, description: "Current revision from canvas-get" } as JsonSchema,
      title: text("Optional updated canvas title"),
      doc: {
        type: "object",
        description: "Full Studio canvas document: { nodes: [...], edges: [...], viewport?: { x, y, zoom } }",
      } as JsonSchema,
    }),
  },
  {
    name: "canvas-write-text",
    displayName: "Write the words on a Studio canvas Text card",
    description:
      "Deliver words you were asked to write for a Text card on a Studio canvas. They land on the card for a person to check; nothing is published. Use the canvasId and cardId from the task. Plain words only. For a card feeding several pages, put a line holding only --- between each page's words.",
    parametersSchema: schema(["canvasId", "cardId", "text"], {
      canvasId: text("The canvas, from the task"),
      cardId: text("The Text card, from the task"),
      text: text(`The words, up to ${MAX_TEXT} characters`),
    }),
  },
  {
    name: "canvas-create-from-brief",
    displayName: "Create a Studio canvas from a brief",
    description:
      "Lay out a new Studio canvas board: each prompt becomes a prompt card wired to an image or video card, and library assets become source cards feeding them. Free: it never generates or spends credits. A person opens the board in Studio and presses Generate.",
    parametersSchema: schema(["title", "prompts"], {
      title: text("Board title, up to 120 characters"),
      prompts: {
        type: "array",
        minItems: 1,
        maxItems: MAX_BRIEF_PROMPTS,
        description: "One card pair per prompt",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["text"],
          properties: {
            text: text("What to make"),
            kind: { type: "string", enum: ["image", "video"], description: "Default image" },
            label: text("Short card name"),
            model: text("Optional provider model path, e.g. higgsfield-ai/soul/v2/standard"),
            ratio: text('Optional aspect ratio, e.g. "9:16"'),
          },
        },
      } as JsonSchema,
      assetIds: { type: "array", items: { type: "string" }, maxItems: MAX_BRIEF_ASSETS, description: "Optional Studio library asset ids (same client) to use as references" } as JsonSchema,
      projectId: text("Optional project. Defaults to the project of the issue."),
      client: CLIENT,
      issueId: ISSUE,
    }),
  },
  ...VIDEO_EDIT_TOOLS,
];
