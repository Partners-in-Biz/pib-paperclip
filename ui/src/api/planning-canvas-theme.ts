import type { PlanningCanvasTheme } from "@paperclipai/shared";
import { api } from "./client";

const boardThemePath = (companyId: string, boardId: string) =>
  `/companies/${encodeURIComponent(companyId)}/planning-canvases/${encodeURIComponent(boardId)}/theme`;
const palettePath = (companyId: string) => `/companies/${encodeURIComponent(companyId)}/planning-canvas-palette`;

/** Writer named in the activity row: board settings, or the plugin that applied the theme (Q-11). */
export type PlanningCanvasThemeSourceHeader = "settings" | `plugin:${string}`;

/** The board theme after a write, and the effective palette. */
export interface BoardThemeWritten {
  theme: PlanningCanvasTheme | null;
  palette: PlanningCanvasTheme | null;
}

/** Board theme and company palette (PAR-21340; plan PAR-14257 D 8a). A theme is `null` when none is set. */
export const planningCanvasThemeApi = {
  /** Needs edit access. An empty theme clears it. */
  putBoardTheme: (companyId: string, boardId: string, theme: PlanningCanvasTheme, source: PlanningCanvasThemeSourceHeader = "settings") =>
    api.put<BoardThemeWritten>(boardThemePath(companyId, boardId), theme, {
      headers: { "x-canvas-theme-source": source },
    }),
  /** "Reset to default theme": clears the board theme; the company palette applies again. */
  resetBoardTheme: (companyId: string, boardId: string) => api.delete<BoardThemeWritten>(boardThemePath(companyId, boardId)),
  /** Any member. */
  getPalette: (companyId: string) => api.get<{ theme: PlanningCanvasTheme | null }>(palettePath(companyId), { cache: "no-store" }),
  /** Company owner or admin. */
  putPalette: (companyId: string, theme: PlanningCanvasTheme) => api.put<{ theme: PlanningCanvasTheme | null }>(palettePath(companyId), theme),
};
