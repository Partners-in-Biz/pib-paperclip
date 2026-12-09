/**
 * Pure logic for Nano Banana 3 transparent game sprite sheets & JSON atlases.
 * No React or DOM imports so the worker and unit tests share it directly.
 */

export type SpriteView = "platformer" | "isometric" | "top-down";
export type SpriteStyle = "pixel" | "painted" | "cel" | "clay";
export type SpriteActionId = "jump" | "run" | "walk" | "idle" | "attack" | "dash";
export type SpriteGenMode = "parallel" | "sheet";

export const SPRITE_VIEWS: ReadonlyArray<{ id: SpriteView; label: string; prompt: string }> = [
  { id: "platformer", label: "Platformer", prompt: "strict 2D side-scrolling platformer profile view facing right, level orthographic camera, grounded foot baseline" },
  { id: "isometric", label: "Isometric", prompt: "3/4 isometric game camera angle (30-degree top-front perspective) facing bottom-right, consistent orthographic scale" },
  { id: "top-down", label: "Top-down", prompt: "clean top-down 2D RPG overhead camera angle facing down, clear readable silhouette" },
];

export const SPRITE_STYLES: ReadonlyArray<{ id: SpriteStyle; label: string; prompt: string }> = [
  { id: "pixel", label: "Pixel art", prompt: "crisp indie game 32-bit pixel art sprite, sharp edges, readable palette, no anti-aliased halo" },
  { id: "painted", label: "Hand-painted", prompt: "clean hand-painted 2D indie game sprite, crisp silhouette edges, vibrant shading" },
  { id: "cel", label: "Cel-shaded", prompt: "crisp cel-shaded 2D anime game sprite with clean ink contour and flat studio lighting" },
  { id: "clay", label: "Miniature clay", prompt: "stylized tactile miniature clay-render game sprite, soft studio lighting, crisp silhouette" },
];

export const SPRITE_ACTIONS: ReadonlyArray<{ id: SpriteActionId; label: string; phases: readonly string[] }> = [
  {
    id: "jump",
    label: "Jump",
    phases: [
      "anticipation crouch before leaping, knees bent, arms pulled back",
      "explosive upward launch liftoff, body stretched upward, feet leaving ground",
      "rising mid-air jump pose, front knee tucked high",
      "apex hang at top of jump, limbs balanced, clothing/hair lifted",
      "descending fall pose, legs reaching down toward landing",
      "landing impact squash, knees bent absorbing impact",
      "rebound rise from landing",
      "settled upright recovery stance",
    ],
  },
  {
    id: "run",
    label: "Run",
    phases: [
      "forward stride contact: right leg extended forward, left arm forward, dynamic forward lean",
      "passing down-pose: body weight compressing over right foot, left leg tucked",
      "push-off drive: right leg pushing back, body launching forward",
      "mid-air flight stride, legs scissoring wide",
      "opposite stride contact: left leg extended forward, right arm forward",
      "opposite passing down-pose: weight over left foot, right leg tucked",
      "opposite push-off drive: left leg pushing back",
      "opposite mid-air flight stride completing seamless run loop",
    ],
  },
  {
    id: "walk",
    label: "Walk",
    phases: [
      "relaxed walk contact: right foot stepping forward, left arm swinging forward",
      "weight shift passing pose over right leg",
      "mid-stride lift: left knee bringing foot forward",
      "left foot contact stepping forward, right arm swinging forward",
      "weight shift passing pose over left leg",
      "mid-stride lift: right knee bringing foot forward to loop cleanly",
      "gentle upright follow-through",
      "calm loop return step",
    ],
  },
  {
    id: "idle",
    label: "Idle",
    phases: [
      "relaxed neutral breathing stance, poised and alert",
      "subtle inhale lift, shoulders and chest rising slightly",
      "gentle secondary motion sway (coat, hair, or gear shifting slightly)",
      "soft exhale settle returning smoothly to neutral stance",
      "subtle weight shift onto back foot",
      "gentle alert glance and steady breathing",
      "soft exhale drop",
      "neutral loop return",
    ],
  },
  {
    id: "attack",
    label: "Attack",
    phases: [
      "telegraphed wind-up, twisting back with energy gathering",
      "coiled peak anticipation just before strike",
      "fast forward strike swing with clear motion silhouette",
      "full extension impact frame at peak reach",
      "follow-through arc slowing down",
      "smooth recovery back to combat-ready stance",
      "re-centering footwork",
      "ready stance return",
    ],
  },
  {
    id: "dash",
    label: "Dash",
    phases: [
      "low crouched sprint preparation leaning far forward",
      "burst forward launch with horizontal stretch",
      "high-speed horizontal glide streak pose",
      "braking slide with heel planted and body leaning back",
      "quick balance recovery",
      "upright neutral stance",
      "poised ready frame",
      "loop return",
    ],
  },
];

export interface SpriteExample {
  id: string;
  title: string;
  tagline: string;
  characterPrompt: string;
  view: SpriteView;
  action: SpriteActionId;
  style: SpriteStyle;
  frames: number;
}

/** Fresh, non-cliche examples tucked behind the Examples drawer (never in the main nav). */
export const SPRITE_EXAMPLES: readonly SpriteExample[] = [
  {
    id: "beetle-botanist",
    title: "Clockwork Beetle Botanist",
    tagline: "Brass-shelled beetle carrying a miniature glass terrarium backpack",
    characterPrompt: "A whimsical brass clockwork beetle botanist wearing round spectacles, olive waistcoat, and a glowing miniature glass terrarium backpack",
    view: "platformer",
    action: "jump",
    style: "pixel",
    frames: 6,
  },
  {
    id: "lantern-courier",
    title: "Raincoat Lantern Courier",
    tagline: "Mustard-yellow slicker courier carrying a paper star lantern",
    characterPrompt: "A spirited courier in an oversized mustard-yellow vinyl raincoat, striped scarf, tall rubber boots, holding a warm paper star lantern",
    view: "isometric",
    action: "run",
    style: "painted",
    frames: 6,
  },
  {
    id: "teakettle-golem",
    title: "Porcelain Teakettle Golem",
    tagline: "Blue-and-white ceramic automaton puffing tiny wisps of steam",
    characterPrompt: "A stout blue-and-white Delft porcelain teakettle golem with brass hinge joints, tiny lid hat, and delicate steam wisps",
    view: "top-down",
    action: "walk",
    style: "cel",
    frames: 4,
  },
  {
    id: "mantis-diver",
    title: "Reef Mantis Diver",
    tagline: "Iridescent mantis shrimp in a vintage copper diving bell helmet",
    characterPrompt: "A nimble iridescent turquoise-and-coral mantis shrimp diver wearing a vintage copper diving collar and miniature flipper boots",
    view: "platformer",
    action: "dash",
    style: "clay",
    frames: 6,
  },
];

export function samplePhases(action: string, frameCount: number): string[] {
  const count = Math.max(2, Math.min(8, Math.round(frameCount)));
  const preset = SPRITE_ACTIONS.find((a) => a.id === action.trim().toLowerCase());
  if (!preset) {
    return Array.from({ length: count }, (_, i) => `step ${i + 1} of ${count} in a smooth looping "${action.trim() || "jump"}" animation cycle`);
  }
  if (count === preset.phases.length) return [...preset.phases];
  return Array.from({ length: count }, (_, i) => {
    const idx = Math.round((i * (preset.phases.length - 1)) / Math.max(1, count - 1));
    return preset.phases[idx]!;
  });
}

export interface SpritePromptOptions {
  characterDescription?: string;
  hasReferenceImage: boolean;
  view: SpriteView;
  action: string;
  style: SpriteStyle;
  frameCount: number;
}

const TRANSPARENT_RULES =
  "Isolated single character centered in frame on a 100% pure transparent background (zero backdrop, zero ground plane, zero cast floor shadow, zero white outline or halo, zero text, zero UI). Keep identical proportions, colors, outfit details, and camera scale across every frame.";

/** Prompts for parallel multi-frame Nano Banana 3 generation (one transparent 1K RGBA PNG per frame). */
export function buildParallelFramePrompts(opts: SpritePromptOptions): string[] {
  const viewSpec = SPRITE_VIEWS.find((v) => v.id === opts.view) ?? SPRITE_VIEWS[0]!;
  const styleSpec = SPRITE_STYLES.find((s) => s.id === opts.style) ?? SPRITE_STYLES[0]!;
  const phases = samplePhases(opts.action, opts.frameCount);
  const subject = opts.hasReferenceImage
    ? `Faithfully convert the character/subject from the attached reference photo into a game sprite${opts.characterDescription?.trim() ? ` (${opts.characterDescription.trim()})` : ""}, preserving recognizable silhouette, colors, and features.`
    : `Game character sprite: ${opts.characterDescription?.trim() || SPRITE_EXAMPLES[0]!.characterPrompt}.`;
  return phases.map(
    (phase, i) =>
      `${subject} Style: ${styleSpec.prompt}. Camera: ${viewSpec.prompt}. Action "${opts.action.trim() || "jump"}", keyframe ${i + 1} of ${phases.length}: ${phase}. ${TRANSPARENT_RULES}`,
  );
}

/** Prompt for single-call Nano Banana 3 transparent sprite sheet grid (1xN strip or cols x rows). */
export function buildSingleSheetPrompt(opts: SpritePromptOptions, cols: number, rows: number): string {
  const viewSpec = SPRITE_VIEWS.find((v) => v.id === opts.view) ?? SPRITE_VIEWS[0]!;
  const styleSpec = SPRITE_STYLES.find((s) => s.id === opts.style) ?? SPRITE_STYLES[0]!;
  const phases = samplePhases(opts.action, cols * rows);
  const subject = opts.hasReferenceImage
    ? `Faithfully convert the character/subject from the attached reference photo into a ${cols}x${rows} game sprite sheet${opts.characterDescription?.trim() ? ` (${opts.characterDescription.trim()})` : ""}.`
    : `Game sprite sheet (${cols} columns by ${rows} rows) of ${opts.characterDescription?.trim() || SPRITE_EXAMPLES[0]!.characterPrompt}.`;
  const list = phases.map((p, i) => `(${i + 1}) ${p}`).join("; ");
  return `${subject} Arrange exactly ${cols * rows} evenly spaced, identically sized cells in a strict ${cols}x${rows} grid (left-to-right, top-to-bottom) with no grid lines, borders, numbers, or labels. Style: ${styleSpec.prompt}. Camera: ${viewSpec.prompt}. Action "${opts.action.trim() || "jump"}" frames: ${list}. 100% pure transparent RGBA background, zero cast floor shadow, zero white fringe, consistent character height and foot baseline in every cell.`;
}

export interface SpriteAtlasInput {
  action: string;
  view: SpriteView;
  fps: number;
  cellWidth: number;
  cellHeight: number;
  cols: number;
  frameCount: number;
  imageName?: string;
}

/** Phaser / PixiJS / Godot / TexturePacker compatible JSON sprite atlas. */
export function buildSpriteAtlasJson(input: SpriteAtlasInput) {
  const safeAction = (input.action.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "action");
  const cols = Math.max(1, Math.floor(input.cols));
  const count = Math.max(1, Math.floor(input.frameCount));
  const rows = Math.ceil(count / cols);
  const w = Math.max(1, Math.round(input.cellWidth));
  const h = Math.max(1, Math.round(input.cellHeight));
  const frames: Record<string, {
    frame: { x: number; y: number; w: number; h: number };
    rotated: false;
    trimmed: false;
    spriteSourceSize: { x: 0; y: 0; w: number; h: number };
    sourceSize: { w: number; h: number };
  }> = {};
  const animNames: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const name = `${safeAction}_${String(i).padStart(2, "0")}.png`;
    animNames.push(name);
    frames[name] = {
      frame: { x: (i % cols) * w, y: Math.floor(i / cols) * h, w, h },
      rotated: false,
      trimmed: false,
      spriteSourceSize: { x: 0, y: 0, w, h },
      sourceSize: { w, h },
    };
  }
  return {
    frames,
    animations: { [safeAction]: animNames },
    meta: {
      app: "Paperclip Studio (Nano Banana 3)",
      version: "1.0",
      image: input.imageName || `${safeAction}_sheet.png`,
      format: "RGBA8888",
      size: { w: cols * w, h: rows * h },
      scale: "1",
      view: input.view,
      fps: input.fps,
    },
  };
}
