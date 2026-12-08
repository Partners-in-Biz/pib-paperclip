/**
 * Motion Graphics Style System (Nick Saraev-style interactive Style Lab tokens, pure & browser-safe).
 * Shared by:
 * - Video Brand Kits (`src/video-edit/brand-kits.ts` — persisted per company/client scope)
 * - SVG Motion Card renderer (`src/video-edit/motion-cards.ts`)
 * - Browser Style Lab UI (`src/ui/editor/StyleLabPanel.tsx`)
 */
import type { LayoutFont } from "../layout.js";
import type { SizePreset } from "./timeline.js";

export const MOTION_PALETTE_IDS = ["paper", "ember", "electric", "mint", "coral", "signal", "ocean", "sun", "greyscale"] as const;
export type MotionPaletteId = (typeof MOTION_PALETTE_IDS)[number];

export const MOTION_BACKGROUND_IDS = ["flat", "grain", "center-glow", "floor-wash"] as const;
export type MotionBackgroundId = (typeof MOTION_BACKGROUND_IDS)[number];

export const MOTION_CARD_IDS = ["lifted", "flat", "accent-line", "lit-edge", "no-card"] as const;
export type MotionCardId = (typeof MOTION_CARD_IDS)[number];

export const FACECAM_SLOT_IDS = ["off", "right", "bottom"] as const;
export type FacecamSlotId = (typeof FACECAM_SLOT_IDS)[number];

export interface MotionPalette {
  id: MotionPaletteId;
  label: string;
  bg: string;
  surface: string;
  surfaceAlt: string;
  ink: string;
  muted: string;
  accent: string;
  accentSoft: string;
  border: string;
  isDark: boolean;
}

export const MOTION_PALETTES: Record<MotionPaletteId, MotionPalette> = {
  paper: {
    id: "paper", label: "Paper", bg: "#E7E6DF", surface: "#FFFFFF", surfaceAlt: "#F5F4F0",
    ink: "#141413", muted: "#6B6A64", accent: "#E8491D", accentSoft: "#FDE7DF", border: "#DCDAD0", isDark: false,
  },
  ember: {
    id: "ember", label: "Ember", bg: "#111010", surface: "#1B1918", surfaceAlt: "#262321",
    ink: "#FAF7F2", muted: "#A39B93", accent: "#FF5A1F", accentSoft: "#3B1C10", border: "#2E2A27", isDark: true,
  },
  electric: {
    id: "electric", label: "Electric", bg: "#0D101B", surface: "#151A2B", surfaceAlt: "#1E253D",
    ink: "#F4F7FF", muted: "#94A1C4", accent: "#4F6BFF", accentSoft: "#1B2559", border: "#283252", isDark: true,
  },
  mint: {
    id: "mint", label: "Mint", bg: "#0B1410", surface: "#12211B", surfaceAlt: "#1A2E26",
    ink: "#F2FBF6", muted: "#8DB3A1", accent: "#22D38B", accentSoft: "#113A2A", border: "#224034", isDark: true,
  },
  coral: {
    id: "coral", label: "Coral", bg: "#FFF4F2", surface: "#FFFFFF", surfaceAlt: "#FDE9E6",
    ink: "#1F1413", muted: "#7B615E", accent: "#F24C60", accentSoft: "#FFE0E4", border: "#F3D3CF", isDark: false,
  },
  signal: {
    id: "signal", label: "Signal", bg: "#0C0C0E", surface: "#16161A", surfaceAlt: "#202026",
    ink: "#FAFAFB", muted: "#9898A6", accent: "#EF233C", accentSoft: "#3B1018", border: "#2B2B33", isDark: true,
  },
  ocean: {
    id: "ocean", label: "Ocean", bg: "#09131C", surface: "#10202E", surfaceAlt: "#172D40",
    ink: "#F0F8FF", muted: "#88A8C2", accent: "#06B6D4", accentSoft: "#0E3645", border: "#1E3B52", isDark: true,
  },
  sun: {
    id: "sun", label: "Sun", bg: "#FAF6E8", surface: "#FFFFFF", surfaceAlt: "#F4ECD3",
    ink: "#1C1910", muted: "#756E58", accent: "#EAB308", accentSoft: "#FEF3C7", border: "#E8DFC0", isDark: false,
  },
  greyscale: {
    id: "greyscale", label: "Greyscale", bg: "#121212", surface: "#1E1E1E", surfaceAlt: "#292929",
    ink: "#F5F5F5", muted: "#9E9E9E", accent: "#FFFFFF", accentSoft: "#333333", border: "#333333", isDark: true,
  },
};

export interface MotionStyle {
  palette: MotionPaletteId;
  background: MotionBackgroundId;
  card: MotionCardId;
  headingFont: LayoutFont;
  bodyFont: LayoutFont;
  facecamSlot: FacecamSlotId;
  accentOverride?: string | null;
}

export const DEFAULT_MOTION_STYLE: MotionStyle = {
  palette: "paper",
  background: "grain",
  card: "lifted",
  headingFont: "display",
  bodyFont: "sans",
  facecamSlot: "off",
  accentOverride: null,
};

/** Resolves the effective palette, optionally overriding its accent with the brand kit's primary/accent colour. */
export function resolvePalette(style: MotionStyle): MotionPalette {
  const base = MOTION_PALETTES[style.palette] ?? MOTION_PALETTES.paper;
  if (!style.accentOverride) return base;
  return { ...base, accent: style.accentOverride };
}

export interface FacecamPlacement {
  /** Pixel rect on the project canvas where the rounded facecam sits. */
  rect: { x: number; y: number; width: number; height: number };
  /** Ready-to-apply Studio overlay clip `transform` + `frame` props for the talking-head A-roll clip. */
  overlayProps: {
    transform: { x: number; y: number; scale: number; rotate: number; crop: { left: number; top: number; right: number; bottom: number } };
    frame: { borderWidth: number; borderColor: string; cornerRadius: number };
  };
}

/**
 * Exact canvas slot reserved for a talking-head PiP facecam (matching Nick Saraev's right-hand rounded-card slot
 * on 16:9 and bottom PiP slot on 9:16), plus the ready-to-apply Studio overlay `transform` & `frame` props.
 */
export function facecamSlotPlacement(size: SizePreset, slot: FacecamSlotId, accentBorder = "#FFFFFF"): FacecamPlacement | null {
  if (slot === "off") return null;
  const dims: Record<SizePreset, { w: number; h: number }> = {
    "16:9": { w: 1920, h: 1080 },
    "9:16": { w: 1080, h: 1920 },
    "1:1": { w: 1080, h: 1080 },
    "4:5": { w: 1080, h: 1350 },
  };
  const { w, h } = dims[size];
  if (slot === "right") {
    const rw = Math.round(w * 0.21);
    const rh = Math.round(h * 0.44);
    const rx = w - rw - Math.round(w * 0.032);
    const ry = Math.round((h - rh) / 2);
    return {
      rect: { x: rx, y: ry, width: rw, height: rh },
      overlayProps: {
        transform: {
          x: Math.round(rx + rw / 2 - w / 2),
          y: Math.round(ry + rh / 2 - h / 2),
          scale: Math.round((rw / w) * 1000) / 1000,
          rotate: 0,
          crop: { left: 0.2, top: 0, right: 0.2, bottom: 0 },
        },
        frame: { borderWidth: 4, borderColor: accentBorder, cornerRadius: 8 },
      },
    };
  }
  // Bottom slot (ideal for 9:16 Reels/Shorts: motion graphic card top 64%, facecam bottom 30%).
  const rw = Math.round(w * 0.86);
  const rh = Math.round(h * 0.28);
  const rx = Math.round((w - rw) / 2);
  const ry = h - rh - Math.round(h * 0.045);
  return {
    rect: { x: rx, y: ry, width: rw, height: rh },
    overlayProps: {
      transform: {
        x: 0,
        y: Math.round(ry + rh / 2 - h / 2),
        scale: Math.round((rh / h) * 1000) / 1000,
        rotate: 0,
        crop: { left: 0, top: 0.12, right: 0, bottom: 0.12 },
      },
      frame: { borderWidth: 4, borderColor: accentBorder, cornerRadius: 8 },
    },
  };
}
