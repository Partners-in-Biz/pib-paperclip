/**
 * Edit templates in the pages (PAR-10190, plan PAR-8279 slice 6, D6e2): pure helpers for "Save as template" (editor)
 * and "New from template" (Library). The worker (video-edit/edit-templates.ts, from-template.ts) checks everything
 * again; this only reads its answers safely and builds the call. Types only are imported, so no server code enters the page.
 */
import type { TemplateSlot } from "../video-edit/edit-templates.js";

export const MAX_NAME = 80;

export interface TemplateRow { id: string; name: string; scope: string; slots: TemplateSlot[]; placeholders: number; captions: number }

/** The list answer's usable rows; anything that isn't a template row is left out. */
export function templateRows(raw: unknown): TemplateRow[] {
  const list = (raw as { templates?: unknown } | null)?.templates;
  if (!Array.isArray(list)) return [];
  return list.filter((t): t is TemplateRow => Boolean(t) && typeof t.id === "string" && typeof t.name === "string" && Array.isArray(t.slots)).map((t) => ({ ...t, scope: String(t.scope ?? "own"), placeholders: Number(t.placeholders) || 0, captions: Number(t.captions) || 0 }));
}

/** The name to save under: trimmed, or the problem to show. */
export function nameProblem(name: string): string | null {
  const n = name.trim();
  if (!n) return "Give the template a name.";
  return n.length > MAX_NAME ? `Keep the name to ${MAX_NAME} characters.` : null;
}

/** "own" or "<kind>:<id>" for an edit or asset's client. */
export const scopeOf = (client: { kind?: string | null; id?: string | null } | null | undefined): string => (client?.id ? `${client.kind ?? "client"}:${client.id}` : "own");

/** Where a saved template can be filed: own work always, the edit's client when it has one. */
export function scopeChoices(editScope: string): Array<{ value: string; label: string }> {
  return editScope === "own" ? [{ value: "own", label: "Own work (any client can use it)" }] : [{ value: editScope, label: "This client only" }, { value: "own", label: "Own work (any client can use it)" }];
}

/** Slot kinds a library asset can fill, as the worker takes them. */
export const SLOT_ACCEPTS: Record<TemplateSlot["accepts"], readonly string[]> = { visual: ["video", "image"], audio: ["audio", "video"] };

/** Every slot filled and none with a kind the slot refuses; the first problem as text, else null. */
export function fillProblem(slots: readonly TemplateSlot[], fills: Readonly<Record<number, { id: string; kind: string } | undefined>>): string | null {
  for (const s of slots) {
    const f = fills[s.slot];
    if (!f) return `Pick a file for slot ${s.slot}.`;
    if (!SLOT_ACCEPTS[s.accepts].includes(f.kind)) return `Slot ${s.slot} takes ${s.accepts === "visual" ? "a video or a picture" : "a sound file or a video"}.`;
  }
  return null;
}

/** The first slot a library video can start in: the first visual one (the asset the person opened it from). */
export const firstVisualSlot = (slots: readonly TemplateSlot[]): number | null => slots.find((s) => s.accepts === "visual")?.slot ?? null;

/** The `video-edit-from-template` params: slots as `{ "1": assetId }`, texts in placeholder order. */
export function fromTemplateParams(companyId: string, scope: string, t: TemplateRow, fills: Readonly<Record<number, { id: string } | undefined>>, texts: readonly string[], title: string) {
  return {
    companyId, client: scope, templateId: t.id,
    slots: Object.fromEntries(t.slots.map((s) => [String(s.slot), fills[s.slot]?.id ?? ""])),
    texts: Array.from({ length: t.placeholders }, (_, i) => texts[i] ?? ""),
    ...(title.trim() ? { title: title.trim() } : {}),
  };
}
