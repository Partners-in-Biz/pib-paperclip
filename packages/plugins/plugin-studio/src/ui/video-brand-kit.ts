/**
 * Video brand kit editor logic (PAR-10189, plan PAR-8279 slice 6, D6e1): pure helpers for `VideoBrandKit.tsx` and the
 * editor's "Apply brand kit". The worker (video-edit/brand-kits.ts, apply-brand-kit.ts) checks everything again; this
 * only reads its answers safely and builds the kit to save. Types only are imported from the worker files, so no
 * server code enters the page bundle.
 */
import type { KitAsset, KitView, LogoCorner, VideoBrandKit } from "../video-edit/brand-kits.js";
import type { BrandPart } from "../video-edit/apply-brand-kit.js";

export const MEDIA_FIELDS = [
  { field: "logo", label: "Logo", kind: "image" },
  { field: "intro", label: "Intro video", kind: "video" },
  { field: "outro", label: "Outro video", kind: "video" },
] as const;
export type MediaField = (typeof MEDIA_FIELDS)[number]["field"];
export const COLOR_FIELDS = [["primary", "Primary colour"], ["secondary", "Secondary colour"], ["accent", "Accent colour"]] as const;
export const FONT_CHOICES = ["sans", "serif", "rounded"] as const;
export const CAPTION_CHOICES = ["plain", "bold", "karaoke"] as const;
export const CORNER_CHOICES: readonly LogoCorner[] = ["top-left", "top-right", "bottom-left", "bottom-right"];
export const PART_LABELS: Record<BrandPart, string> = { logo: "Logo", intro: "Intro", outro: "Outro", text: "Text font and colour", captions: "Caption style", look: "Look" };
export const PART_ORDER: readonly BrandPart[] = ["logo", "intro", "outro", "text", "captions", "look"];

/** The kit's text boxes as typed: strings only, "" for empty. Assets are kept as the pair the worker stores. */
export interface KitForm {
  name: string; handle: string; cta: string; font: string; captionStyle: string; look: string; logoCorner: string;
  primary: string; secondary: string; accent: string;
  logo: KitAsset | null; intro: KitAsset | null; outro: KitAsset | null;
}

export const emptyForm = (): KitForm => ({ name: "", handle: "", cta: "", font: "", captionStyle: "", look: "", logoCorner: "", primary: "", secondary: "", accent: "", logo: null, intro: null, outro: null });

const text = (v: unknown): string => (typeof v === "string" ? v : "");
const asset = (v: unknown): KitAsset | null => {
  const o = v as { assetId?: unknown; version?: unknown } | null;
  return o && typeof o.assetId === "string" && typeof o.version === "number" ? { assetId: o.assetId, version: o.version } : null;
};

export function kitToForm(kit: Partial<VideoBrandKit> | null | undefined): KitForm {
  const k = (kit ?? {}) as Record<string, unknown>;
  const c = (k.colors ?? {}) as Record<string, unknown>;
  return {
    name: text(k.name), handle: text(k.handle), cta: text(k.cta), font: text(k.font), captionStyle: text(k.captionStyle), look: text(k.look), logoCorner: text(k.logoCorner),
    primary: text(c.primary), secondary: text(c.secondary), accent: text(c.accent), logo: asset(k.logo), intro: asset(k.intro), outro: asset(k.outro),
  };
}

const HEX = /^#[0-9a-f]{6}$/i;
/** The first thing wrong with the form (what a person can fix), or null. The worker refuses the rest. */
export function formProblem(f: KitForm): string | null {
  for (const [key, label] of COLOR_FIELDS) if (f[key] && !HEX.test(f[key])) return `${label} must look like #1a2b3c.`;
  return null;
}

/** The kit to save: empty boxes become null (cleared), exactly as the worker's `save` reads them. */
export function formToKit(f: KitForm): Record<string, unknown> {
  const t = (s: string) => s.trim() || null;
  return {
    name: t(f.name), handle: t(f.handle), cta: t(f.cta), font: t(f.font), captionStyle: t(f.captionStyle), look: t(f.look), logoCorner: t(f.logoCorner),
    colors: { primary: t(f.primary), secondary: t(f.secondary), accent: t(f.accent) },
    logo: f.logo, intro: f.intro, outro: f.outro,
  };
}

/** The worker's get/save answer, or null when it isn't one. */
export function kitView(raw: unknown): KitView | null {
  const o = raw as Partial<KitView> | null;
  if (!o || typeof o !== "object" || typeof o.scope !== "string" || !o.kit || typeof o.kit !== "object") return null;
  return { ...(o as KitView), prefilled: Array.isArray(o.prefilled) ? o.prefilled : [] };
}

/** The scope the worker's `client` param takes: "own" or "<kind>:<id>". */
export const scopeParam = (client: { kind?: string | null; id?: string | null } | null | undefined): string => (client?.id ? `${client.kind ?? "client"}:${client.id}` : "own");

/** Which parts of the kit "Apply brand kit" can put on an edit (mirrors the worker's check). */
export function appliable(kit: Partial<VideoBrandKit> | null | undefined): BrandPart[] {
  const k = (kit ?? {}) as Partial<VideoBrandKit>;
  const has: Record<BrandPart, boolean> = {
    logo: Boolean(k.logo), intro: Boolean(k.intro), outro: Boolean(k.outro),
    text: Boolean(k.font || k.colors?.primary), captions: Boolean(k.captionStyle), look: Boolean(k.look),
  };
  return PART_ORDER.filter((p) => has[p]);
}

export interface ApplyAnswer { ops: unknown[]; undo: unknown[]; applied: BrandPart[] }
/** The worker's apply answer; null when it isn't one. */
export function applyAnswer(raw: unknown): ApplyAnswer | null {
  const o = raw as { ops?: unknown; undo?: unknown; brandKit?: { applied?: unknown } } | null;
  if (!o || !Array.isArray(o.ops) || !Array.isArray(o.undo)) return null;
  const applied = Array.isArray(o.brandKit?.applied) ? (o.brandKit!.applied as unknown[]).filter((p): p is BrandPart => PART_ORDER.includes(p as BrandPart)) : [];
  return { ops: o.ops, undo: o.undo, applied };
}

/** The `video-edit-apply-brand-kit` flags: every part the kit has is true or false, as ticked. */
export function partFlags(available: readonly BrandPart[], ticked: ReadonlySet<BrandPart>): Record<string, boolean> {
  return Object.fromEntries(available.map((p) => [p, ticked.has(p)]));
}
