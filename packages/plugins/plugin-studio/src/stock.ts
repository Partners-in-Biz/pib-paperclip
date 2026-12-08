/**
 * Commercial-safe stock media search & import (`studio-search-stock`, `studio-import-stock`).
 * Supports Pexels and Pixabay via optional company secret keys in plugin settings (`stock.pexelsApiKey`,
 * `stock.pixabayApiKey`). Downloads are strictly host-allowlisted (SSRF-safe) and capped at `MAX_ASSET_BYTES`.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { ResolvedScope } from "./scope.js";
import { recordStoredAsset } from "./assets.js";
import { StudioConfig } from "./config.js";
import { StudioError } from "./errors.js";
import { assertOwnKey, assetKey, extFor, MAX_ASSET_BYTES, putObject, sha256Hex, type PrivateBucket } from "./storage.js";

export const STOCK_PROVIDERS = ["pexels", "pixabay"] as const;
export type StockProvider = (typeof STOCK_PROVIDERS)[number];
export type StockKind = "video" | "image";
export type StockOrientation = "portrait" | "landscape" | "square";

export interface StockCandidate {
  provider: StockProvider;
  stockId: string;
  kind: StockKind;
  title: string;
  width: number;
  height: number;
  durationSec: number | null;
  previewUrl: string;
  downloadUrl: string;
  author: string;
  license: string;
  sourcePageUrl: string;
}

const ALLOWED_DOWNLOAD_HOSTS = [
  "images.pexels.com",
  "videos.pexels.com",
  "player.vimeo.com",
  "cdn.pixabay.com",
  "pixabay.com",
] as const;

const ALLOWED_MIME: Record<StockKind, readonly string[]> = {
  video: ["video/mp4", "video/quicktime"],
  image: ["image/jpeg", "image/png", "image/webp"],
};

export function assertAllowedStockUrl(urlStr: string): URL {
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    throw new StudioError("downloadUrl must be a valid https URL.", "bad_request");
  }
  if (url.protocol !== "https:") throw new StudioError("downloadUrl must use https.", "bad_request");
  const host = url.hostname.toLowerCase();
  const ok = ALLOWED_DOWNLOAD_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  if (!ok) throw new StudioError(`Stock download host "${host}" is not in the Pexels/Pixabay allowlist.`, "unsafe_url");
  return url;
}

export interface StockDeps {
  fetch?: typeof globalThis.fetch;
  bucket?: (ctx: PluginContext, companyId: string) => Promise<PrivateBucket>;
}

async function searchPexels(key: string, query: string, kind: StockKind, orientation: StockOrientation | undefined, limit: number, fetchFn: typeof fetch): Promise<StockCandidate[]> {
  const base = kind === "video" ? "https://api.pexels.com/videos/search" : "https://api.pexels.com/v1/search";
  const u = new URL(base);
  u.searchParams.set("query", query);
  u.searchParams.set("per_page", String(limit));
  if (orientation) u.searchParams.set("orientation", orientation);
  const res = await fetchFn(u.toString(), { headers: { Authorization: key }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new StudioError(`Pexels search failed (${res.status}).`, "provider_error");
  const body = (await res.json()) as Record<string, unknown>;
  if (kind === "video") {
    const videos = Array.isArray(body.videos) ? (body.videos as Array<Record<string, unknown>>) : [];
    return videos.flatMap((v): StockCandidate[] => {
      const files = Array.isArray(v.video_files) ? (v.video_files as Array<Record<string, unknown>>) : [];
      const mp4s = files.filter((f) => f.file_type === "video/mp4" && typeof f.link === "string");
      // Prefer HD (1080p-ish) without grabbing huge 4K raw files over 200 MB.
      const best = mp4s.sort((a, b) => Math.abs((Number(a.height) || 0) - 1080) - Math.abs((Number(b.height) || 0) - 1080))[0];
      if (!best) return [];
      const user = (v.user as Record<string, unknown> | undefined) ?? {};
      return [{
        provider: "pexels",
        stockId: String(v.id),
        kind: "video",
        title: typeof v.url === "string" ? v.url.split("/").filter(Boolean).pop()?.replace(/-\d+$/, "").replace(/-/g, " ") || query : query,
        width: Number(best.width) || Number(v.width) || 1920,
        height: Number(best.height) || Number(v.height) || 1080,
        durationSec: Number(v.duration) || null,
        previewUrl: String(v.image ?? ""),
        downloadUrl: String(best.link),
        author: String(user.name ?? "Pexels"),
        license: "Pexels License (free commercial use, no attribution required)",
        sourcePageUrl: String(v.url ?? ""),
      }];
    });
  }
  const photos = Array.isArray(body.photos) ? (body.photos as Array<Record<string, unknown>>) : [];
  return photos.flatMap((p): StockCandidate[] => {
    const src = (p.src as Record<string, unknown> | undefined) ?? {};
    const dl = String(src.large2x ?? src.large ?? src.original ?? "");
    if (!dl) return [];
    return [{
      provider: "pexels",
      stockId: String(p.id),
      kind: "image",
      title: String(p.alt || query),
      width: Number(p.width) || 1920,
      height: Number(p.height) || 1080,
      durationSec: null,
      previewUrl: String(src.medium ?? dl),
      downloadUrl: dl,
      author: String(p.photographer ?? "Pexels"),
      license: "Pexels License (free commercial use, no attribution required)",
      sourcePageUrl: String(p.url ?? ""),
    }];
  });
}

async function searchPixabay(key: string, query: string, kind: StockKind, orientation: StockOrientation | undefined, limit: number, fetchFn: typeof fetch): Promise<StockCandidate[]> {
  const base = kind === "video" ? "https://pixabay.com/api/videos/" : "https://pixabay.com/api/";
  const u = new URL(base);
  u.searchParams.set("key", key);
  u.searchParams.set("q", query);
  u.searchParams.set("per_page", String(Math.max(3, limit)));
  u.searchParams.set("safesearch", "true");
  if (kind === "image" && orientation) {
    u.searchParams.set("orientation", orientation === "portrait" ? "vertical" : orientation === "landscape" ? "horizontal" : "all");
  }
  const res = await fetchFn(u.toString(), { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new StudioError(`Pixabay search failed (${res.status}).`, "provider_error");
  const body = (await res.json()) as Record<string, unknown>;
  const hits = Array.isArray(body.hits) ? (body.hits as Array<Record<string, unknown>>) : [];
  if (kind === "video") {
    return hits.slice(0, limit).flatMap((v): StockCandidate[] => {
      const vids = (v.videos as Record<string, Record<string, unknown>> | undefined) ?? {};
      const pick = vids.large?.url ? vids.large : vids.medium?.url ? vids.medium : vids.small;
      if (!pick?.url) return [];
      return [{
        provider: "pixabay",
        stockId: String(v.id),
        kind: "video",
        title: String(v.tags || query),
        width: Number(pick.width) || 1920,
        height: Number(pick.height) || 1080,
        durationSec: Number(v.duration) || null,
        previewUrl: String(pick.thumbnail ?? ""),
        downloadUrl: String(pick.url),
        author: String(v.user ?? "Pixabay"),
        license: "Pixabay Content License (free commercial use)",
        sourcePageUrl: String(v.pageURL ?? ""),
      }];
    });
  }
  return hits.slice(0, limit).flatMap((p): StockCandidate[] => {
    const dl = String(p.largeImageURL ?? p.webformatURL ?? "");
    if (!dl) return [];
    return [{
      provider: "pixabay",
      stockId: String(p.id),
      kind: "image",
      title: String(p.tags || query),
      width: Number(p.imageWidth) || 1920,
      height: Number(p.imageHeight) || 1080,
      durationSec: null,
      previewUrl: String(p.previewURL ?? dl),
      downloadUrl: dl,
      author: String(p.user ?? "Pixabay"),
      license: "Pixabay Content License (free commercial use)",
      sourcePageUrl: String(p.pageURL ?? ""),
    }];
  });
}

/** `studio-search-stock`: searches Pexels or Pixabay for commercial-safe B-roll videos or images. Free. */
export async function searchStockAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, deps: StockDeps = {}) {
  const query = typeof params.query === "string" ? params.query.trim() : "";
  if (!query || query.length > 200) throw new StudioError("query is required (1 to 200 characters).", "bad_request");
  const kind: StockKind = params.kind === "image" ? "image" : "video";
  const orientation = params.orientation === "portrait" || params.orientation === "landscape" || params.orientation === "square" ? params.orientation : undefined;
  const limit = Math.max(1, Math.min(15, Number.isInteger(params.limit) ? Number(params.limit) : 6));
  const wanted = typeof params.provider === "string" && STOCK_PROVIDERS.includes(params.provider as StockProvider) ? (params.provider as StockProvider) : null;

  const cfg = new StudioConfig(ctx, companyId);
  const pexelsKey = await cfg.stockKey("pexels");
  const pixabayKey = await cfg.stockKey("pixabay");
  const provider: StockProvider | null = wanted
    ? (wanted === "pexels" ? (pexelsKey ? "pexels" : null) : (pixabayKey ? "pixabay" : null))
    : (pexelsKey ? "pexels" : pixabayKey ? "pixabay" : null);
  if (!provider) {
    throw new StudioError(
      "Stock media search is not configured yet. Add a free Pexels or Pixabay API key in Studio settings (stock.pexelsApiKey or stock.pixabayApiKey).",
      "not_configured",
    );
  }
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const results = provider === "pexels"
    ? await searchPexels(pexelsKey!, query, kind, orientation, limit, fetchFn)
    : await searchPixabay(pixabayKey!, query, kind, orientation, limit, fetchFn);
  return { provider, query, kind, count: results.length, results };
}

/** `studio-import-stock`: downloads an allowlisted Pexels/Pixabay asset into private R2 Studio Library. Free. */
export async function importStockAction(
  ctx: PluginContext,
  companyId: string,
  where: ResolvedScope,
  params: Record<string, unknown>,
  meta: { projectId: string | null; issueId: string | null },
  deps: StockDeps = {},
) {
  const provider = params.provider;
  if (typeof provider !== "string" || !(STOCK_PROVIDERS as readonly string[]).includes(provider)) {
    throw new StudioError(`provider must be one of ${STOCK_PROVIDERS.join(", ")}.`, "bad_request");
  }
  const stockId = String(params.stockId ?? "").trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(stockId)) throw new StudioError("stockId is required.", "bad_request");
  const kind: StockKind = params.kind === "image" ? "image" : "video";
  const url = assertAllowedStockUrl(String(params.downloadUrl ?? "").trim());
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const res = await fetchFn(url.toString(), { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new StudioError(`Could not download stock file (${res.status}).`, "provider_error");
  const rawMime = (res.headers.get("content-type") ?? (kind === "video" ? "video/mp4" : "image/jpeg")).split(";")[0]!.trim().toLowerCase();
  if (!ALLOWED_MIME[kind].includes(rawMime)) {
    throw new StudioError(`Stock file returned unexpected MIME type "${rawMime}" for ${kind}.`, "bad_request");
  }
  const lenHeader = Number(res.headers.get("content-length") ?? 0);
  if (lenHeader > MAX_ASSET_BYTES) throw new StudioError(`Stock file exceeds ${MAX_ASSET_BYTES / 1024 / 1024} MB limit.`, "too_large");
  const bytes = new Uint8Array(await res.arrayBuffer()) as Uint8Array<ArrayBuffer>;
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_ASSET_BYTES) {
    throw new StudioError(`Stock file size (${bytes.byteLength} bytes) is invalid or over ${MAX_ASSET_BYTES / 1024 / 1024} MB.`, "too_large");
  }

  const assetId = randomUUID();
  const key = assetKey(companyId, where.scope, assetId, 1, extFor(rawMime));
  assertOwnKey(companyId, key);
  const bucket = await (deps.bucket ? deps.bucket(ctx, companyId) : new StudioConfig(ctx, companyId).bucket());
  await putObject(bucket, companyId, key, bytes, rawMime);
  const name = (typeof params.name === "string" && params.name.trim() ? params.name.trim() : `Stock ${provider} ${stockId}`).slice(0, 200);
  await recordStoredAsset(ctx, {
    id: assetId,
    companyId,
    scope: where.scope,
    clientName: where.client?.name ?? null,
    projectId: meta.projectId,
    issueId: meta.issueId,
    name,
    source: "stock",
    sourceRef: `stock:${provider}:${stockId}:${assetId.slice(0, 8)}`,
    mime: rawMime,
    key,
    size: bytes.byteLength,
    sha256: sha256Hex(bytes),
  });
  return { assetId, version: 1, kind, name, bytes: bytes.byteLength, provider, stockId };
}
