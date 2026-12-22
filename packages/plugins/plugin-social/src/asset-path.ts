/**
 * The asset path (W5 C35): a rendered image goes to R2, to the scope's Drive "02 Assets" folder, and onto the post.
 *
 * Spike (read from code; a live run is the Dogfood check after deploy): Social has no broker call of its own. It
 * reaches Drive through the kit's `driveSave`, which sends the bytes as base64 in an event to the CRM broker (5 MB cap in
 * the kit). The host worker RPC allows 128M chars, so a PNG over 100 KB passes and no C35a is needed.
 *
 * Order matters: everything that can refuse (alt text, bytes, scope, post state) runs before the R2 write, so a refusal
 * never leaves an orphan. After the R2 write nothing throws away the asset: a Drive or attach failure is reported next
 * to the asset id and the asset keeps its alt text.
 *
 * A personal draft (PAR-22324): the asset is stored as the queue owner's own personal media and nothing goes to Drive, so it
 * never shows in a company, client or other person's library. Only while the post is a draft, and only for whoever may edit it.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { driveSave, formatClientParam, r2PutObject, sameClient, type DriveSaveOptions, type DriveSaveResult } from "@partnersinbiz/pib-plugin-kit";
import { resolveScope, rowScope, scopeFromParams, scopeInput, type ResolvedScope } from "./clients.js";
import { loadSocialConfig } from "./config.js";
import { postMedia } from "./db.js";
import { assertEditable, mediaKindFromMime, SocialError } from "./domain.js";
import { ATTACHMENT_MAX_BYTES, mediaKey, registerAsset } from "./media.js";
import { mediaInfo, shapeNotes, sniffMime } from "./media-info.js";
import { SOCIAL_MEDIA_MIME } from "./platforms.js";
import { requirePost, updatePostRecord, type Viewer } from "./service.js";

/** How long store-rendered-asset waits for Drive to ack the copy; below the tool's 25 s gateway budget (tools.ts). */
export const STORE_ASSET_DRIVE_ACK_MS = 20_000;

export type DriveOutcome = { ok: true; url: string; driveFileId: string } | { ok: false; reason: string };

export interface AssetPathDeps {
  driveSave?: (ctx: Pick<PluginContext, "events">, opts: DriveSaveOptions) => Promise<DriveSaveResult>;
  /** Adds the asset to the post (default: update-post). */
  attach?: (ctx: PluginContext, viewer: Viewer, input: Record<string, unknown>) => Promise<unknown>;
  now?: () => Date;
}

const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "video/mp4": "mp4", "video/quicktime": "mov" };

function clean(value: string, max: number): string {
  return value.replace(/[\/\\]/g, "-").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, max);
}

/** The Drive copy of a company or client asset. Never throws. */
async function saveCopy(
  ctx: PluginContext,
  companyId: string,
  file: { target: ResolvedScope; name: string; mime: string; bytes: Buffer; assetId: string },
  deps: AssetPathDeps,
): Promise<DriveOutcome> {
  const { target, name, mime, bytes, assetId } = file;
  let drive: DriveOutcome;
  const date = (deps.now?.() ?? new Date()).toISOString().split("T")[0];
  const label = clean(target.client?.name ?? "Partners in Biz", 60);
  const fileName = `${date} ${label} ${clean(name.replace(/\.[a-z0-9]+$/i, ""), 80) || "rendered"} v01.${EXT[mime] ?? "bin"}`;
  try {
    const saved = await (deps.driveSave ?? driveSave)(ctx, {
      companyId,
      kind: "social",
      name: fileName,
      mimeType: mime,
      bytes,
      subfolder: "02 Assets",
      timeoutMs: STORE_ASSET_DRIVE_ACK_MS,
      ...(target.scope ? { client: { kind: target.scope.kind, ref: target.scope.id } } : { ownWork: true as const }),
    });
    drive = saved.status === "saved" ? { ok: true, url: saved.url, driveFileId: saved.driveFileId } : { ok: false, reason: saved.status === "failed" ? saved.reason : saved.status };
  } catch (error) {
    drive = { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (!drive.ok) ctx.logger.warn("store-rendered-asset: could not save to Drive; the R2 asset is kept", { assetId, reason: drive.reason });
  return drive;
}

export async function storeRenderedAsset(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>, deps: AssetPathDeps = {}) {
  const companyId = viewer.companyId;
  const altText = typeof params.altText === "string" ? params.altText.trim() : "";
  if (!altText) throw new SocialError("altText is required: say what the image shows, for screen readers");
  const encoded = typeof params.contentBase64 === "string" ? params.contentBase64.trim() : "";
  if (!encoded) throw new SocialError("contentBase64 is required: the rendered file, base64 encoded");
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length === 0) throw new SocialError("The rendered file is empty.");
  if (bytes.length > ATTACHMENT_MAX_BYTES) throw new SocialError("The rendered file is over 64 MB; host it publicly and use import-media-from-url.");
  const mime = sniffMime(bytes);
  if (!mime || !SOCIAL_MEDIA_MIME.includes(mime)) throw new SocialError("The file is not a JPEG, PNG, GIF, WebP, MP4 or MOV; Social cannot store it.");

  // Scope first, before any write: the post's own scope, or the named client, or own work.
  const postId = typeof params.postId === "string" ? params.postId.trim() : "";
  const post = postId ? await requirePost(ctx, viewer, postId) : null;
  let target: ResolvedScope;
  let existing: string[] = [];
  /** The queue owner when the post is a personal draft: the asset is theirs alone. */
  let ownerUserId: string | null = null;
  if (post) {
    if (post.scope === "personal") {
      if (!post.owner_user_id) throw new SocialError("That personal draft has no owner, so its media has no library to go to");
      if (post.status !== "draft") throw new SocialError("Media can be added to a personal post only while it is a draft");
      ownerUserId = post.owner_user_id;
    }
    assertEditable(post.status);
    const requested = scopeInput(params);
    const postScope = rowScope(post);
    if (requested !== undefined && !sameClient(requested, postScope.scope)) {
      throw new SocialError("That post belongs to a different client. Leave client out, or pass the post's own client.");
    }
    const media = postMedia(post);
    if (media.some((m) => !m.assetId)) throw new SocialError("This post has media that is not in the media library; replace it with library assets before attaching.");
    existing = media.map((m) => m.assetId as string);
    target = await resolveScope(ctx, companyId, postScope.scope);
  } else {
    target = await scopeFromParams(ctx, companyId, params);
  }

  const config = await loadSocialConfig(ctx, companyId);
  const r2 = await config.r2();
  const name = clean(typeof params.name === "string" ? params.name : "", 120) || "rendered";
  const key = mediaKey(companyId, mime, name);
  const publicUrl = await r2PutObject(r2, key, bytes, mime);
  const info = mediaInfo(bytes, mime);
  const asset = await registerAsset(ctx, companyId, {
    name,
    url: publicUrl,
    mime,
    bytes: bytes.length,
    width: info.width,
    height: info.height,
    durationS: info.durationS,
    r2Key: key,
    kind: mediaKindFromMime(mime),
    altText,
    ...(target.scope ? { client: formatClientParam(target.scope) } : {}),
  }, config, ownerUserId);

  // Drive: the scope's own folder. A failure is reported; the R2 asset stays. Personal media has no company copy.
  const drive = ownerUserId ? null : await saveCopy(ctx, companyId, { target, name, mime, bytes, assetId: asset.id }, deps);

  // Attach: add the asset after the post's current media (same scope was checked above).
  let attached: { ok: true; postId: string } | { ok: false; postId: string; reason: string } | null = null;
  if (post) {
    try {
      await (deps.attach ?? updatePostRecord)(ctx, viewer, { postId: post.id, mediaAssetIds: Array.from(new Set([...existing, asset.id])) });
      attached = { ok: true, postId: post.id };
    } catch (error) {
      attached = { ok: false, postId: post.id, reason: error instanceof Error ? error.message : String(error) };
      ctx.logger.warn("store-rendered-asset: could not attach to the post; the asset is kept", { assetId: asset.id, postId: post.id });
    }
  }
  return { asset, drive, attached, notes: shapeNotes(info, mime) };
}
