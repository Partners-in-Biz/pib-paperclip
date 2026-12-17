/**
 * The Studio bridge (PAR-20665 plan (b), PAR-20678): another plugin's page reads Studio's library for one person.
 *
 * The SDK has no plugin-to-plugin call, so this runs over the event bus like `requestBrandKit` and `driveList`. The
 * caller (Books) emits `studio.<op>-requested`; the host stamps it `plugin.<caller>.studio.<op>-requested`, so only an
 * allowlisted caller is heard. Studio answers once on `studio.<op>.answered` or `studio.<op>.failed`. A reply is only
 * taken for the request id it names and the company the host set on it.
 *
 * The caller proves the person from its own host context and forwards `userId` and `restriction`
 * (`restricted` | `unrestricted`); `unavailable` is refused by the caller before anything is emitted. Studio re-checks
 * the person's role and its own restricted-member rules. The client scope comes from the caller's own row, never from
 * a browser. Reads, link and models only; nothing here spends.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import type { ActingRestriction } from "./access/acting-person.js";

export const STUDIO_PLUGIN_ID = "partnersinbiz.studio";
/** The plugins Studio hears bridge requests from. Add a caller here before it calls a bridge helper. */
export const STUDIO_BRIDGE_CALLERS = ["partnersinbiz.books"] as const;

export const STUDIO_BRIDGE_OPS = ["assets", "asset-urls", "link", "models"] as const;
export type StudioBridgeOp = (typeof STUDIO_BRIDGE_OPS)[number];

/** The bare request name a caller emits for `op`. */
export const studioBridgeRequested = (op: StudioBridgeOp) => `studio.${op}-requested` as const;
/** The bare reply names Studio emits for `op`. */
export const studioBridgeAnswered = (op: StudioBridgeOp) => `studio.${op}.answered` as const;
export const studioBridgeFailed = (op: StudioBridgeOp) => `studio.${op}.failed` as const;

/** Reads, link and models wait 10 s; no reply in time is `no_ack`, never an empty answer. */
export const STUDIO_BRIDGE_TIMEOUT_MS = 10_000;
/** Most assets one `assets` reply lists, and most ids one `asset-urls` request names. */
export const STUDIO_BRIDGE_MAX_ASSETS = 48;
export const STUDIO_BRIDGE_MAX_URL_IDS = 24;
/** What a signed preview link lasts. */
export const STUDIO_BRIDGE_URL_TTL_SEC = 300;
/** The targets a bridge caller may filter by and link to. */
export const STUDIO_BRIDGE_TARGETS = ["book", "pen_name"] as const;
export type StudioBridgeTargetType = (typeof STUDIO_BRIDGE_TARGETS)[number];

/** The typed reasons a bridge request fails with. */
export type StudioBridgeReason =
  | "forbidden"
  | "viewer"
  | "restricted"
  | "restriction_unknown"
  | "bad_request"
  | "wrong_client"
  | "not_found"
  | "failed";

export interface StudioBridgeClient {
  kind: "company" | "contact";
  ref: string;
}

export interface StudioBridgeTarget {
  companyId: string;
  /** The person the call works for, as the caller's host proved it (`local-board` for the local board). */
  userId: string;
  /** Core's member-restriction answer for that person. `unavailable` never reaches here. */
  restriction: ActingRestriction;
  /** The client of the caller's own row; null for own work. */
  client: StudioBridgeClient | null;
  requestId?: string;
  timeoutMs?: number;
}

export interface StudioBridgeAsset {
  id: string;
  name: string;
  kind: string;
  mime: string;
  /** A 300 s signed link, or null when it could not be signed this time. */
  thumbUrl: string | null;
  linked: Array<{ type: StudioBridgeTargetType; id: string }>;
}

export interface StudioBridgeModel {
  id: string;
  label: string;
  ratios: string[];
  resolutions: string[];
  maxRefs: number;
}

export type StudioBridgeFailure =
  | { status: "failed"; requestId: string; reason: StudioBridgeReason | string; hint?: string }
  | { status: "no_ack"; requestId: string };
export type StudioBridgeResult<T> = { status: "answered"; requestId: string; data: T } | StudioBridgeFailure;

export interface StudioAssetsQuery {
  kind?: "image" | "video" | "audio" | null;
  search?: string | null;
  /** Only assets linked to this row; omit for everything in the client's (or own) library. */
  target?: { type: StudioBridgeTargetType; id: string } | null;
  limit?: number;
}

const REQUEST_ID = /^[a-z0-9]{8,64}$/i;
const REF = /^[A-Za-z0-9_-]{1,128}$/;
const TARGET_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

type Pending = Map<string, { companyId: string; resolve: (ok: boolean, payload: Record<string, unknown>) => void }>;
const pendingByCtx = new WeakMap<Pick<PluginContext, "events">, Record<StudioBridgeOp, Pending>>();

function pendingFor(ctx: Pick<PluginContext, "events">): Record<StudioBridgeOp, Pending> {
  const known = pendingByCtx.get(ctx);
  if (known) return known;
  const maps = Object.fromEntries(STUDIO_BRIDGE_OPS.map((op) => [op, new Map()])) as Record<StudioBridgeOp, Pending>;
  pendingByCtx.set(ctx, maps);
  for (const op of STUDIO_BRIDGE_OPS) {
    for (const [name, ok] of [[studioBridgeAnswered(op), true], [studioBridgeFailed(op), false]] as const) {
      ctx.events.on(`plugin.${STUDIO_PLUGIN_ID}.${name}` as never, async (e: PluginEvent) => {
        const payload = (e.payload ?? {}) as Record<string, unknown>;
        if (typeof payload.requestId !== "string") return;
        const entry = maps[op].get(payload.requestId);
        // A reply for another company is never taken for this one.
        if (!entry || entry.companyId !== e.companyId) return;
        maps[op].delete(payload.requestId);
        entry.resolve(ok, payload);
      });
    }
  }
  return maps;
}

/** Subscribe to Studio's replies at setup, so the first request doesn't subscribe mid-action. Idempotent. */
export function registerStudioBridgeReplies(ctx: Pick<PluginContext, "events">): void {
  pendingFor(ctx);
}

/** A client as the bridge carries it, or null for own work. Throws nothing; `undefined` means malformed. */
export function studioBridgeClientOf(value: unknown): StudioBridgeClient | null | undefined {
  if (value === null || value === undefined) return null;
  const c = value as Partial<StudioBridgeClient>;
  if (typeof c !== "object" || (c.kind !== "company" && c.kind !== "contact") || typeof c.ref !== "string" || !REF.test(c.ref)) return undefined;
  return { kind: c.kind, ref: c.ref };
}

function invalid(t: StudioBridgeTarget): StudioBridgeReason | null {
  if (!t.companyId || typeof t.companyId !== "string") return "bad_request";
  if (typeof t.userId !== "string" || !t.userId.trim()) return "restriction_unknown";
  if (t.restriction !== "restricted" && t.restriction !== "unrestricted") return "restriction_unknown";
  if (studioBridgeClientOf(t.client) === undefined) return "bad_request";
  return null;
}

async function request<T>(
  ctx: Pick<PluginContext, "events">,
  op: StudioBridgeOp,
  t: StudioBridgeTarget,
  body: Record<string, unknown>,
  parse: (payload: Record<string, unknown>) => T | null,
): Promise<StudioBridgeResult<T>> {
  const requestId = t.requestId ?? randomUUID().replace(/-/g, "");
  if (!REQUEST_ID.test(requestId)) return { status: "failed", requestId, reason: "bad_request", hint: "invalid_request_id" };
  const bad = invalid(t);
  if (bad) return { status: "failed", requestId, reason: bad };
  const pending = pendingFor(ctx)[op];
  if (pending.has(requestId)) return { status: "failed", requestId, reason: "bad_request", hint: "duplicate_request_id" };
  const payload = { ...body, requestId, companyId: t.companyId, userId: t.userId.trim(), restriction: t.restriction, client: t.client ?? null };
  return await new Promise<StudioBridgeResult<T>>((resolve) => {
    let settled = false;
    const settle = (result: StudioBridgeResult<T>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pending.delete(requestId);
      resolve(result);
    };
    const timer = setTimeout(() => settle({ status: "no_ack", requestId }), t.timeoutMs ?? STUDIO_BRIDGE_TIMEOUT_MS);
    pending.set(requestId, {
      companyId: t.companyId,
      resolve: (ok, p) => {
        if (!ok) return settle({ status: "failed", requestId, reason: typeof p.reason === "string" ? p.reason : "failed", hint: typeof p.hint === "string" ? p.hint : undefined });
        const data = parse(p);
        settle(data === null ? { status: "failed", requestId, reason: "failed", hint: "bad_reply" } : { status: "answered", requestId, data });
      },
    });
    Promise.resolve()
      .then(() => ctx.events.emit(studioBridgeRequested(op) as never, t.companyId, payload))
      .catch((error) => settle({ status: "failed", requestId, reason: "failed", hint: error instanceof Error ? error.message : String(error) }));
  });
}

const withId = <T extends StudioBridgeTarget>(t: T): T & { requestId: string } => ({ ...t, requestId: t.requestId ?? randomUUID().replace(/-/g, "") });

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function assetOf(value: unknown): StudioBridgeAsset | null {
  const a = value as Record<string, unknown> | null;
  if (!a || typeof a.id !== "string" || typeof a.name !== "string") return null;
  const linked = Array.isArray(a.linked)
    ? a.linked.flatMap((l) => {
        const x = l as { type?: unknown; id?: unknown } | null;
        return x && (STUDIO_BRIDGE_TARGETS as readonly unknown[]).includes(x.type) && typeof x.id === "string" ? [{ type: x.type as StudioBridgeTargetType, id: x.id }] : [];
      })
    : [];
  return { id: a.id, name: a.name, kind: str(a.kind) ?? "image", mime: str(a.mime) ?? "application/octet-stream", thumbUrl: str(a.thumbUrl), linked };
}

function validTarget(target: { type?: unknown; id?: unknown } | null | undefined): boolean {
  return Boolean(target && (STUDIO_BRIDGE_TARGETS as readonly unknown[]).includes(target.type) && typeof target.id === "string" && TARGET_ID.test(target.id));
}

/** Studio's assets in the client's (or own) library, up to 48, each with a 300 s preview link and its Books links. */
export async function requestStudioAssets(ctx: Pick<PluginContext, "events">, t: StudioBridgeTarget & { query?: StudioAssetsQuery }): Promise<StudioBridgeResult<{ assets: StudioBridgeAsset[] }>> {
  t = withId(t);
  const q = t.query ?? {};
  if (q.target && !validTarget(q.target)) return { status: "failed", requestId: t.requestId!, reason: "bad_request" };
  const limit = Math.min(Math.max(Math.trunc(Number(q.limit ?? STUDIO_BRIDGE_MAX_ASSETS)) || STUDIO_BRIDGE_MAX_ASSETS, 1), STUDIO_BRIDGE_MAX_ASSETS);
  const body = { kind: q.kind ?? null, search: typeof q.search === "string" ? q.search.slice(0, 200) : null, target: q.target ?? null, limit };
  return request(ctx, "assets", t, body, (p) => {
    if (!Array.isArray(p.assets)) return null;
    return { assets: p.assets.map(assetOf).filter((a): a is StudioBridgeAsset => a !== null).slice(0, STUDIO_BRIDGE_MAX_ASSETS) };
  });
}

export interface StudioAssetUrls {
  urls: Record<string, string>;
  /** Ids that got no link, with why: `wrong_client`, `not_found`, `failed`. */
  refused: Array<{ id: string; reason: string }>;
}

/** Preview links for up to 24 asset ids; ids outside the client's library come back as `wrong_client`. */
export async function requestStudioAssetUrls(ctx: Pick<PluginContext, "events">, t: StudioBridgeTarget & { assetIds: string[] }): Promise<StudioBridgeResult<StudioAssetUrls>> {
  t = withId(t);
  const ids = Array.isArray(t.assetIds) ? [...new Set(t.assetIds.filter((id) => typeof id === "string" && TARGET_ID.test(id)))] : [];
  if (!ids.length || ids.length > STUDIO_BRIDGE_MAX_URL_IDS) return { status: "failed", requestId: t.requestId!, reason: "bad_request" };
  const asked = new Set(ids);
  return request(ctx, "asset-urls", t, { assetIds: ids }, (p) => {
    const urls: Record<string, string> = {};
    const raw = (p.urls ?? {}) as Record<string, unknown>;
    // Only ids that were asked for.
    for (const id of ids) if (typeof raw[id] === "string") urls[id] = raw[id] as string;
    const refused = (Array.isArray(p.refused) ? p.refused : []).flatMap((r) => {
      const x = r as { id?: unknown; reason?: unknown } | null;
      return x && typeof x.id === "string" && asked.has(x.id) && !(x.id in urls) ? [{ id: x.id, reason: str(x.reason) ?? "failed" }] : [];
    });
    return { urls, refused };
  });
}

/** Link one Studio asset to a Books row, after Studio's scope check. */
export async function requestStudioLink(
  ctx: Pick<PluginContext, "events">,
  t: StudioBridgeTarget & { assetId: string; target: { type: StudioBridgeTargetType; id: string } },
): Promise<StudioBridgeResult<{ assetId: string; targetType: StudioBridgeTargetType; targetId: string }>> {
  t = withId(t);
  if (typeof t.assetId !== "string" || !TARGET_ID.test(t.assetId) || !validTarget(t.target)) return { status: "failed", requestId: t.requestId!, reason: "bad_request" };
  return request(ctx, "link", t, { assetId: t.assetId, target: t.target }, (p) =>
    p.assetId === t.assetId && p.targetType === t.target.type && p.targetId === t.target.id ? { assetId: t.assetId, targetType: t.target.type, targetId: t.target.id } : null,
  );
}

/** The image models Studio offers right now, so a caller never hard-codes the list. */
export async function requestStudioModels(ctx: Pick<PluginContext, "events">, t: StudioBridgeTarget): Promise<StudioBridgeResult<{ models: StudioBridgeModel[] }>> {
  return request(ctx, "models", t, {}, (p) => {
    if (!Array.isArray(p.models)) return null;
    const models = p.models.flatMap((m) => {
      const x = m as Record<string, unknown> | null;
      if (!x || typeof x.id !== "string" || typeof x.label !== "string") return [];
      return [{ id: x.id, label: x.label, ratios: strings(x.ratios), resolutions: strings(x.resolutions), maxRefs: Number(x.maxRefs) || 0 }];
    });
    return { models };
  });
}
