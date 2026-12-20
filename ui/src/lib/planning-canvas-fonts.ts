import type { PlanningCanvasTheme, PlanningCanvasThemeFont } from "@paperclipai/shared";

/** Display names for the pickers, and the CSS family the loaded FontFace registers under. */
export const CANVAS_FONT_LABELS: Record<PlanningCanvasThemeFont, string> = {
  inter: "Inter",
  merriweather: "Merriweather",
  poppins: "Poppins",
  caveat: "Caveat",
};

const FALLBACK: Record<PlanningCanvasThemeFont, string> = {
  inter: "sans-serif",
  merriweather: "serif",
  poppins: "sans-serif",
  caveat: "cursive",
};

/** `inter` is already part of the app; the other three are bundled under `/fonts/` and loaded on demand. */
const BUNDLED: Partial<Record<PlanningCanvasThemeFont, { family: string; files: ReadonlyArray<{ weight: string; url: string }> }>> = {
  merriweather: { family: "PC Merriweather", files: [{ weight: "400", url: "/fonts/merriweather-latin-400-normal.woff2" }, { weight: "700", url: "/fonts/merriweather-latin-700-normal.woff2" }] },
  poppins: { family: "PC Poppins", files: [{ weight: "400", url: "/fonts/poppins-latin-400-normal.woff2" }, { weight: "700", url: "/fonts/poppins-latin-700-normal.woff2" }] },
  caveat: { family: "PC Caveat", files: [{ weight: "400", url: "/fonts/caveat-latin-400-normal.woff2" }, { weight: "700", url: "/fonts/caveat-latin-700-normal.woff2" }] },
};

/** Font ids a theme names that need a file fetched (never `inter`), heading first, no repeats. */
export function canvasFontsToLoad(theme: PlanningCanvasTheme | null): PlanningCanvasThemeFont[] {
  const named = [theme?.fonts?.heading, theme?.fonts?.body].filter((f): f is PlanningCanvasThemeFont => !!f && f in BUNDLED);
  return [...new Set(named)];
}

const loads = new Map<PlanningCanvasThemeFont, Promise<void>>();

/** Fetches a bundled font once per page via the FontFace API; later calls share the first promise. Failure is swallowed (fallback stack shows). */
export function loadCanvasFont(font: PlanningCanvasThemeFont): Promise<void> {
  const bundled = BUNDLED[font];
  if (!bundled || typeof FontFace === "undefined" || typeof document === "undefined") return Promise.resolve();
  let pending = loads.get(font);
  if (!pending) {
    pending = Promise.all(
      bundled.files.map(async (file) => {
        const face = new FontFace(bundled.family, `url(${file.url}) format("woff2")`, { weight: file.weight, display: "swap" });
        document.fonts.add(await face.load());
      }),
    ).then(
      () => undefined,
      () => {
        loads.delete(font);
      },
    );
    loads.set(font, pending);
  }
  return pending;
}

function stack(font: PlanningCanvasThemeFont): string {
  const family = BUNDLED[font]?.family;
  return family ? `"${family}", ${FALLBACK[font]}` : `inherit`;
}

/** `--canvas-font-heading` / `--canvas-font-body` for the fonts a validated theme names. Unset means the default font. */
export function canvasFontCssVars(theme: PlanningCanvasTheme | null): Record<string, string> {
  const vars: Record<string, string> = {};
  if (theme?.fonts?.heading) vars["--canvas-font-heading"] = stack(theme.fonts.heading);
  if (theme?.fonts?.body) vars["--canvas-font-body"] = stack(theme.fonts.body);
  return vars;
}
