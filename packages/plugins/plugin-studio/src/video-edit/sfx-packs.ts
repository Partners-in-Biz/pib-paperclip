/**
 * Closed manifest of Studio's bundled CC0 SFX pack (`pib-sfx`).
 * Pure (browser-safe, no Node imports) so both the UI SFX picker and worker tools share exact ids, labels and durations.
 */
export const SFX_PACK = "pib-sfx" as const;

export interface SfxEntry {
  id: string;
  label: string;
  category: "transition" | "ui" | "emphasis";
  durationSec: number;
}

export const SFX_CATALOG: readonly SfxEntry[] = [
  { id: "whoosh-fast", label: "Whoosh fast", category: "transition", durationSec: 0.28 },
  { id: "whoosh-soft", label: "Whoosh soft", category: "transition", durationSec: 0.45 },
  { id: "swish-up", label: "Swish up", category: "transition", durationSec: 0.24 },
  { id: "swoosh-deep", label: "Swoosh deep", category: "transition", durationSec: 0.55 },
  { id: "pop-crisp", label: "Pop crisp", category: "ui", durationSec: 0.12 },
  { id: "pop-soft", label: "Pop soft", category: "ui", durationSec: 0.14 },
  { id: "click-ui", label: "UI click", category: "ui", durationSec: 0.06 },
  { id: "tap-wood", label: "Wood tap", category: "ui", durationSec: 0.09 },
  { id: "shutter", label: "Camera shutter", category: "ui", durationSec: 0.14 },
  { id: "typewriter-tick", label: "Typewriter tick", category: "ui", durationSec: 0.05 },
  { id: "boom-sub", label: "Sub boom", category: "emphasis", durationSec: 0.75 },
  { id: "hit-impact", label: "Impact hit", category: "emphasis", durationSec: 0.42 },
  { id: "riser-short", label: "Short riser", category: "emphasis", durationSec: 0.9 },
  { id: "chime-ding", label: "Bell chime", category: "emphasis", durationSec: 0.65 },
  { id: "notify-spark", label: "Notify spark", category: "emphasis", durationSec: 0.42 },
  { id: "glitch-zap", label: "Glitch zap", category: "emphasis", durationSec: 0.22 },
] as const;

export const SFX_IDS = SFX_CATALOG.map((e) => e.id);

export function findSfx(id: unknown): SfxEntry | undefined {
  if (typeof id !== "string") return undefined;
  return SFX_CATALOG.find((e) => e.id === id);
}

export function sfxRelPath(id: string): string {
  const entry = findSfx(id);
  if (!entry) throw new Error(`Unknown SFX id: ${id}`);
  return `${SFX_PACK}/${entry.id}.wav`;
}
