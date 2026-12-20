/**
 * Pure parts of the brand palette panel (PAR-21341): reading the worker's reply, the fixed colour-to-token mapping
 * and the theme Apply sends. The mapping is not editable here; edits go through the core theme editor.
 */
import type { PluginCanvasTheme } from "@paperclipai/plugin-sdk/ui";

export type PaletteRole = "primaryColor" | "secondaryColor" | "accentColor";
export type PaletteToken = "blue" | "violet" | "amber";

/** Fixed default mapping (plan PAR-14257 D 8a): primary -> blue, secondary -> violet, accent -> amber. */
export const PALETTE_MAPPING: ReadonlyArray<{ role: PaletteRole; label: string; token: PaletteToken }> = [
  { role: "primaryColor", label: "Primary", token: "blue" },
  { role: "secondaryColor", label: "Secondary", token: "violet" },
  { role: "accentColor", label: "Accent", token: "amber" },
];

export interface PaletteReply {
  status: "ok" | "no_client" | "empty";
  clientName: string | null;
  colors: Record<PaletteRole, string | null>;
}

// The worker already passed each colour through the shared theme hex rule; this repeats it so nothing else is drawn.
const HEX = /^#[0-9a-f]{6}$/;
const hexOrNull = (value: unknown): string | null => (typeof value === "string" && HEX.test(value) ? value : null);

export function paletteReplyFrom(value: unknown): PaletteReply {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const colorsRaw = (raw.colors && typeof raw.colors === "object" ? raw.colors : {}) as Record<string, unknown>;
  const colors = {
    primaryColor: hexOrNull(colorsRaw.primaryColor),
    secondaryColor: hexOrNull(colorsRaw.secondaryColor),
    accentColor: hexOrNull(colorsRaw.accentColor),
  };
  const any = Boolean(colors.primaryColor || colors.secondaryColor || colors.accentColor);
  const status = raw.status === "no_client" ? "no_client" : any ? "ok" : "empty";
  return { status, clientName: typeof raw.clientName === "string" && raw.clientName ? raw.clientName : null, colors };
}

/** The theme Apply sends: only the tokens a valid colour maps to; null when there is nothing to apply. */
export function paletteTheme(reply: PaletteReply): PluginCanvasTheme | null {
  if (reply.status !== "ok") return null;
  const colors: NonNullable<PluginCanvasTheme["colors"]> = {};
  for (const { role, token } of PALETTE_MAPPING) {
    const hex = reply.colors[role];
    if (hex) colors[token] = hex;
  }
  return Object.keys(colors).length > 0 ? { colors } : null;
}

/** The panel draws only for someone who can edit the board, and only when the host passed `setBoardTheme`. */
export function showPalettePanel(accessLevel: string | undefined, setBoardTheme: unknown): boolean {
  return accessLevel === "edit" && typeof setBoardTheme === "function";
}
