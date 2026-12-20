import { CANVAS_NODE_COLORS, parsePlanningCanvasTheme, type CanvasNodeColor, type PlanningCanvasTheme } from "@paperclipai/shared";

/** The text colour a themed node uses, per scheme (the app's foreground), for the contrast check. */
const INK_LIGHT_SCHEME = "#0a0a0a";
const INK_DARK_SCHEME = "#fafafa";

/** What the colour picker shows for a token with no override. */
export const CANVAS_THEME_PICKER_FALLBACK = "#808080";

/** Below this ratio, text on the colour is hard to read (WCAG large-text floor). */
export const CANVAS_THEME_MIN_CONTRAST = 3;

/**
 * A stored or fetched theme, only if the shared validator accepts it. A bad stored value is
 * ignored, never rendered (Q-10): a `red;}x{` in the database cannot reach a style attribute.
 */
export function validCanvasTheme(raw: unknown): PlanningCanvasTheme | null {
  if (raw === null || raw === undefined) return null;
  const parsed = parsePlanningCanvasTheme(raw);
  return parsed.success ? parsed.data : null;
}

/** Tokens a theme overrides, in token order. */
export function themedCanvasTokens(theme: PlanningCanvasTheme | null): CanvasNodeColor[] {
  return CANVAS_NODE_COLORS.filter((token) => theme?.colors?.[token] !== undefined);
}

/** CSS variables for the board root: `--canvas-<token>: #rrggbb` (validated themes only). */
export function canvasThemeCssVars(theme: PlanningCanvasTheme | null): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const token of themedCanvasTokens(theme)) vars[`--canvas-${token}`] = theme!.colors![token]!;
  return vars;
}

function luminance(hex: string): number {
  const channel = (offset: number) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** WCAG contrast ratio of two `#rrggbb` colours, 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** True when text in the app's foreground colour on `hex` falls below 3:1. */
export function canvasColorLowContrast(hex: string, darkScheme: boolean): boolean {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return false;
  return contrastRatio(hex.toLowerCase(), darkScheme ? INK_DARK_SCHEME : INK_LIGHT_SCHEME) < CANVAS_THEME_MIN_CONTRAST;
}

/** The part of a board read the theme needs. */
export interface BoardThemeCache {
  theme?: unknown;
  palette?: unknown;
}

/** Writes a new theme and effective palette into a cached board read; other reads stay as they are. */
export function withBoardTheme<T extends BoardThemeCache>(board: T | undefined, theme: unknown, palette: unknown): T | undefined {
  return board ? { ...board, theme, palette } : board;
}
