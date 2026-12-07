/**
 * Video brand kits (PAR-10185, plan PAR-8279 slice 6): one kit per scope (own work, one CRM company or one contact),
 * kept as a plugin entity, read and written by its scope key alone (no list read-modify-write). A kit names a logo
 * picture and an intro/outro video from the library: each must be this company's and the kit's own client's, and of
 * the right kind, when the kit is saved. On read, empty fields are filled from the CRM brand kit (`brandKitFor`); a
 * CRM that can't answer leaves the stored kit as it is and writes nothing.
 *
 * Tenant key: the host's worker-side `entities.upsert` stores no company id and its lookup and `entities.list` match
 * on (plugin, entity type, external id) only (server plugin-registry.ts listEntities/upsertEntity), so the external id
 * is `<companyId>/<scope>`, and every read checks the row's company and scope again before using it.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { formatClientParam, sameClient, scopeOfRow, type BrandKit } from "@partnersinbiz/pib-plugin-kit";
import { brandKitFor, type BrandKitReader } from "../brand-kit.js";
import { REMOVED_STATUSES } from "../board-scope.js";
import { num, table } from "../db.js";
import { StudioError } from "../errors.js";
import type { LayoutFont } from "../layout.js";
import type { ResolvedScope } from "../scope.js";
import { FONT_IDS, FONTS } from "./fonts.js";
import { PIB_BASIC_IDS } from "./looks.js";
import { FACECAM_SLOT_IDS, MOTION_BACKGROUND_IDS, MOTION_CARD_IDS, MOTION_PALETTE_IDS, type MotionStyle } from "./motion-style.js";
import { CAPTION_STYLES, type CaptionStyle } from "./timeline.js";

export const VIDEO_BRAND_KIT_ENTITY = "studio-video-brand-kit";
export const MAX_KIT_BYTES = 8 * 1024;
export const LOGO_CORNERS = ["top-left", "top-right", "bottom-left", "bottom-right"] as const;
export type LogoCorner = (typeof LOGO_CORNERS)[number];
const TEXT_MAX = { name: 80, handle: 60, cta: 120 } as const;
const COLOR_KEYS = ["primary", "secondary", "accent"] as const;
const KIT_KEYS = ["name", "logo", "intro", "outro", "font", "colors", "handle", "cta", "captionStyle", "look", "logoCorner", "motionStyle"] as const;
/** The asset kind each media field takes. */
const MEDIA_KIND = { logo: "image", intro: "video", outro: "video" } as const;
type MediaField = keyof typeof MEDIA_KIND;

export interface KitAsset { assetId: string; version: number }
export interface VideoBrandKit {
  name: string | null;
  logo: KitAsset | null;
  intro: KitAsset | null;
  outro: KitAsset | null;
  font: LayoutFont | null;
  colors: Record<(typeof COLOR_KEYS)[number], string | null>;
  handle: string | null;
  cta: string | null;
  captionStyle: CaptionStyle | null;
  look: string | null;
  logoCorner: LogoCorner | null;
  motionStyle?: MotionStyle | null;
}
interface StoredKit { v: 1; companyId: string; scope: string; kit: VideoBrandKit; updatedAt: string; updatedBy: string | null }

export interface KitView {
  scope: string;
  /** The kit to use: the stored fields, with empty ones filled from the CRM. */
  kit: VideoBrandKit;
  /** Exactly what is saved; null when nothing is saved for this scope yet. */
  stored: VideoBrandKit | null;
  /** The fields filled from the CRM (not saved until someone saves the kit). */
  prefilled: string[];
  crm: "read" | "unavailable" | "none";
  updatedAt: string | null;
}

function bad(message: string, code = "bad_brand_kit"): never {
  throw new StudioError(message, code);
}

export const scopeKey = (where: ResolvedScope): string => (where.scope ? formatClientParam(where.scope) : "own");
const externalId = (companyId: string, key: string) => `${companyId}/${key}`;

export const emptyKit = (): VideoBrandKit => ({
  name: null, logo: null, intro: null, outro: null, font: null, colors: { primary: null, secondary: null, accent: null },
  handle: null, cta: null, captionStyle: null, look: null, logoCorner: null,
});

function textField(value: unknown, field: keyof typeof TEXT_MAX): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") bad(`${field} must be text.`);
  const s = value.trim();
  if (/[\u0000-\u001f\u007f]/.test(s)) bad(`${field} can't hold line breaks or control characters.`);
  if (s.length > TEXT_MAX[field]) bad(`Keep ${field} under ${TEXT_MAX[field]} characters.`);
  return s || null;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) bad(`${field} must be one of ${allowed.join(", ")}.`);
  return value as T;
}

function color(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !/^#[0-9a-f]{6}$/i.test(value)) bad(`${field} must be a colour like #1a2b3c.`);
  return value.toLowerCase();
}

function media(value: unknown, field: MediaField): KitAsset | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) bad(`${field} must be { assetId, version }.`);
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some((k) => k !== "assetId" && k !== "version")) bad(`${field} takes only assetId and version.`);
  const assetId = typeof v.assetId === "string" ? v.assetId.trim() : "";
  if (!/^[A-Za-z0-9-]{1,64}$/.test(assetId)) bad(`${field}.assetId must be a Studio asset id.`);
  const version = v.version === undefined ? 0 : Number(v.version);
  if (!Number.isInteger(version) || version < 0) bad(`${field}.version must be a whole number (omit it for the current version).`);
  return { assetId, version };
}

function normalizeMotionStyle(value: unknown): MotionStyle | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) bad("motionStyle must be an object.");
  const m = value as Record<string, unknown>;
  const allowedKeys = ["palette", "background", "card", "headingFont", "bodyFont", "facecamSlot", "accentOverride"];
  const extra = Object.keys(m).filter((k) => !allowedKeys.includes(k));
  if (extra.length) bad(`Unknown motionStyle field ${extra.join(", ")}.`);
  return {
    palette: oneOf(m.palette, MOTION_PALETTE_IDS, "motionStyle.palette") ?? "paper",
    background: oneOf(m.background, MOTION_BACKGROUND_IDS, "motionStyle.background") ?? "grain",
    card: oneOf(m.card, MOTION_CARD_IDS, "motionStyle.card") ?? "lifted",
    headingFont: oneOf(m.headingFont, FONT_IDS, "motionStyle.headingFont") ?? "display",
    bodyFont: oneOf(m.bodyFont, FONT_IDS, "motionStyle.bodyFont") ?? "sans",
    facecamSlot: oneOf(m.facecamSlot, FACECAM_SLOT_IDS, "motionStyle.facecamSlot") ?? "off",
    accentOverride: color(m.accentOverride, "motionStyle.accentOverride"),
  };
}

/** The kit as given, checked field by field. Unknown fields are refused, not dropped. Version 0 = "current", resolved on save. */
export function normalizeKit(input: unknown): VideoBrandKit {
  if (input === undefined || input === null || typeof input !== "object" || Array.isArray(input)) bad("kit must be an object.");
  if (Buffer.byteLength(JSON.stringify(input), "utf8") > MAX_KIT_BYTES) bad(`A brand kit holds at most ${MAX_KIT_BYTES / 1024} KB.`, "brand_kit_too_large");
  const k = input as Record<string, unknown>;
  const unknown = Object.keys(k).filter((key) => !(KIT_KEYS as readonly string[]).includes(key));
  if (unknown.length) bad(`Unknown brand kit field ${unknown.join(", ")}.`);
  const colors = k.colors ?? {};
  if (typeof colors !== "object" || colors === null || Array.isArray(colors)) bad("colors must be { primary, secondary, accent }.");
  const c = colors as Record<string, unknown>;
  if (Object.keys(c).some((key) => !(COLOR_KEYS as readonly string[]).includes(key))) bad("colors takes only primary, secondary and accent.");
  return {
    name: textField(k.name, "name"),
    logo: media(k.logo, "logo"),
    intro: media(k.intro, "intro"),
    outro: media(k.outro, "outro"),
    font: oneOf(k.font, FONT_IDS, "font"),
    colors: { primary: color(c.primary, "colors.primary"), secondary: color(c.secondary, "colors.secondary"), accent: color(c.accent, "colors.accent") },
    handle: textField(k.handle, "handle"),
    cta: textField(k.cta, "cta"),
    captionStyle: oneOf(k.captionStyle, CAPTION_STYLES, "captionStyle"),
    look: oneOf(k.look, PIB_BASIC_IDS, "look"),
    logoCorner: oneOf(k.logoCorner, LOGO_CORNERS, "logoCorner"),
    ...(k.motionStyle !== undefined && k.motionStyle !== null ? { motionStyle: normalizeMotionStyle(k.motionStyle) } : {}),
  };
}

/** Each media field's asset must be this company's, the kit's client's (own for own), not removed, of its kind, and have that version. */
async function resolveMedia(ctx: PluginContext, companyId: string, where: ResolvedScope, kit: VideoBrandKit): Promise<VideoBrandKit> {
  const fields = (Object.keys(MEDIA_KIND) as MediaField[]).filter((f) => kit[f]);
  if (!fields.length) return kit;
  const ids = [...new Set(fields.map((f) => kit[f]!.assetId))];
  const marks = ids.map((_, i) => `$${i + 2}`).join(", ");
  const rows = await ctx.db.query<{ id: string; kind: string; status: string; current_version: unknown; client_kind: string | null; client_ref: string | null; versions: unknown }>(
    `SELECT a.id, a.kind, a.status, a.current_version, a.client_kind, a.client_ref,
       (SELECT array_agg(v.version) FROM ${table(ctx, "asset_versions")} v WHERE v.asset_id = a.id AND v.company_id = a.company_id) AS versions
     FROM ${table(ctx, "assets")} a WHERE a.company_id = $1 AND a.id IN (${marks})`,
    [companyId, ...ids],
  );
  const found = new Map(rows.map((r) => [r.id, r]));
  const out = { ...kit };
  for (const f of fields) {
    const ref = kit[f]!;
    const row = found.get(ref.assetId);
    if (!row || REMOVED_STATUSES.has(row.status)) bad(`Asset ${ref.assetId} is not in this company's Studio library.`, "unknown_asset");
    if (!sameClient(scopeOfRow(row), where.scope)) bad(`Asset ${ref.assetId} belongs to another client than this brand kit.`, "wrong_client");
    if (row.kind !== MEDIA_KIND[f]) bad(`The ${f} must be a${MEDIA_KIND[f] === "image" ? "n image" : " video"}; asset ${ref.assetId} is a ${row.kind}.`, "wrong_kind");
    const version = ref.version || num(row.current_version);
    const versions = (Array.isArray(row.versions) ? row.versions : []).map(num);
    if (!versions.includes(version)) bad(`Asset ${ref.assetId} has no version ${version}.`, "unknown_asset");
    out[f] = { assetId: ref.assetId, version };
  }
  return out;
}

/** The stored kit of exactly this company and scope, or null. A row that names another company or scope is ignored. */
async function readStored(ctx: PluginContext, companyId: string, key: string): Promise<StoredKit | null> {
  const rows = await ctx.entities.list({ entityType: VIDEO_BRAND_KIT_ENTITY, scopeKind: "company", scopeId: companyId, externalId: externalId(companyId, key), limit: 5 });
  const row = rows.find((r) => r.scopeKind === "company" && r.scopeId === companyId && r.externalId === externalId(companyId, key) && r.data?.companyId === companyId && r.data?.scope === key);
  return row ? (row.data as unknown as StoredKit) : null;
}

/** The bundled font whose family the CRM names, if any (the CRM keeps family names, Studio draws only its own three). */
function bundledFont(names: string[]): LayoutFont | null {
  for (const name of names) {
    const id = FONT_IDS.find((f) => FONTS[f].family.toLowerCase() === name.trim().toLowerCase());
    if (id) return id;
  }
  return null;
}

function prefill(stored: VideoBrandKit, crm: BrandKit | null, clientName: string | null): { kit: VideoBrandKit; filled: string[] } {
  const kit: VideoBrandKit = { ...stored, colors: { ...stored.colors } };
  const filled: string[] = [];
  const fill = <K extends "name" | "font">(field: K, value: VideoBrandKit[K] | null) => {
    if (kit[field] === null && value) { kit[field] = value; filled.push(field); }
  };
  fill("name", clientName);
  if (crm) {
    fill("font", bundledFont(crm.fonts));
    const from = { primary: crm.primaryColor, secondary: crm.secondaryColor, accent: crm.accentColor };
    for (const key of COLOR_KEYS) {
      const value = from[key] && /^#[0-9a-f]{6}$/i.test(from[key]!) ? from[key]!.toLowerCase() : null;
      if (kit.colors[key] === null && value) { kit.colors[key] = value; filled.push(`colors.${key}`); }
    }
  }
  return { kit, filled };
}

/** `video-edit-brand-kit` get: the scope's kit with empty fields filled from the CRM. Writes nothing. */
export async function getVideoBrandKit(ctx: PluginContext, companyId: string, where: ResolvedScope, reader?: BrandKitReader): Promise<KitView> {
  const key = scopeKey(where);
  const stored = await readStored(ctx, companyId, key);
  let crm: BrandKit | null = null;
  let status: KitView["crm"] = "none";
  if (where.scope) {
    try {
      crm = (await brandKitFor(ctx, companyId, where, reader)).kit;
      status = "read";
    } catch {
      status = "unavailable"; // the stored kit is shown as saved; nothing is filled in and nothing is written
    }
  }
  const { kit, filled } = prefill(stored?.kit ?? emptyKit(), crm, where.client?.name ?? null);
  return { scope: key, kit, stored: stored?.kit ?? null, prefilled: filled, crm: status, updatedAt: stored?.updatedAt ?? null };
}

/** `video-edit-brand-kit` save: replaces this scope's kit with `input` (missing fields are cleared). Last save wins. */
export async function saveVideoBrandKit(ctx: PluginContext, companyId: string, where: ResolvedScope, input: unknown, actor: { userId?: string | null; agentId?: string | null }): Promise<KitView> {
  const key = scopeKey(where);
  const kit = await resolveMedia(ctx, companyId, where, normalizeKit(input));
  const data: StoredKit = { v: 1, companyId, scope: key, kit, updatedAt: new Date().toISOString(), updatedBy: actor.agentId ? `agent:${actor.agentId}` : actor.userId ? `user:${actor.userId}` : null };
  if (Buffer.byteLength(JSON.stringify(data), "utf8") > MAX_KIT_BYTES) bad(`A brand kit holds at most ${MAX_KIT_BYTES / 1024} KB.`, "brand_kit_too_large");
  const write = () => ctx.entities.upsert({ entityType: VIDEO_BRAND_KIT_ENTITY, scopeKind: "company", scopeId: companyId, externalId: externalId(companyId, key), title: kit.name ?? key, data: data as unknown as Record<string, unknown> });
  // Two first saves of one scope at once: the second insert hits the unique index; once more finds the row and updates it.
  // Only a unique violation is retried: the host's error text is all the worker gets, so it is matched by its words.
  await write().catch((error: unknown) => {
    if (/duplicate key|unique constraint|23505/i.test(String((error as Error)?.message ?? error))) return write();
    throw error;
  });
  ctx.logger.info("Studio video brand kit saved", { companyId, scope: key, by: data.updatedBy });
  return { scope: key, kit, stored: kit, prefilled: [], crm: "none", updatedAt: data.updatedAt };
}

/** The tool and the page actions: `action` "get" (default) or "save" with `kit`, on a scope the caller already resolved. */
export async function brandKitAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, where: ResolvedScope, actor: { userId?: string | null; agentId?: string | null }, reader?: BrandKitReader): Promise<KitView> {
  const op = params.action ?? "get";
  if (op === "get") return getVideoBrandKit(ctx, companyId, where, reader);
  if (op === "save") return saveVideoBrandKit(ctx, companyId, where, params.kit, actor);
  bad('action must be "get" or "save".');
}
