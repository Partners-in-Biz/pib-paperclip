/**
 * Save to Drive (PAR-8106, slice 1): copy a library file into its client's Drive `02 Assets` through the CRM's
 * save route. R2 stays the master; the Drive copy is recorded on the asset as a `drive_file` link (the Drive file id).
 * People only: agents get no Drive links or tokens. The client comes from the asset row, never from the caller, so a
 * client's file only lands in that client's folder (own work goes to the company's own project).
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { DRIVE_ACK_TIMEOUT_MS, driveList as kitDriveList, driveSave as kitDriveSave, scopeOfRow, type ActingRestriction, type DriveListResult, type DriveReadTarget, type DriveSaveOptions, type DriveSaveResult, type DriveTransferProgress } from "@partnersinbiz/pib-plugin-kit";
import { addLink, getAssetRow } from "./assets.js";
import { assertOpenToPerson } from "./scope.js";
import { StudioConfig } from "./config.js";
import { iso, num, table } from "./db.js";
import { StudioError } from "./errors.js";
import { assertOwnKey, extFor, getObject, objectUrl } from "./storage.js";
import { startTransfer, transferErrorCode, waitTransfer, type TransferView } from "./drive-jobs.js";
import { DRIVE_INLINE_MAX_BYTES, DRIVE_MAX_BYTES } from "./drive-limits.js";

// The limit is checked here first, before reading from R2, for a clear message.
export { DRIVE_INLINE_MAX_BYTES, DRIVE_MAX_BYTES };
/** Non-video files up to 2 MiB go inline; videos and larger files stream asynchronously to avoid the 8 s CRM timeout. */
export const DRIVE_SAVE_INLINE_MAX_BYTES = 2 * 1024 * 1024;
/** PAR-21143: how long a small save is waited for before the answer is a transferId; far under the tool's timeoutMs. */
export const DRIVE_SAVE_WAIT_MS = 3_000;
export const DRIVE_LINK_TYPE = "drive_file";
// Under the tool gateway's ~10 s cut (PAR-10208), so people and agents get the plain message instead of a bare 504.
export const DRIVE_TIMEOUT_MS = DRIVE_ACK_TIMEOUT_MS;
/** A large transfer: the longest wait between two progress replies (the CRM sends one per 8 MiB chunk). */
export const TRANSFER_IDLE_MS = 60_000;
/** Signed R2 links for a large transfer: long enough for 200 MB on a slow line, short enough to be worthless later. */
export const TRANSFER_LINK_SEC = 15 * 60;

export type DriveSaveFn = (ctx: Pick<PluginContext, "events">, opts: DriveSaveOptions) => Promise<DriveSaveResult>;

export type DriveListFn = (ctx: Pick<PluginContext, "events">, t: DriveReadTarget) => Promise<DriveListResult>;

export interface DriveCopy {
  fileId: string;
  url: string;
  savedAt: string | null;
}

/** Drive file ids are URL-safe; anything else is not a Drive id and gets no link. */
export function driveFileUrl(fileId: string): string | null {
  return /^[A-Za-z0-9_-]{10,200}$/.test(fileId) ? `https://drive.google.com/file/d/${fileId}/view` : null;
}

/**
 * The Google file id of a saved file (PAR-21154). The CRM's `driveFileId` is its own drive_files row id (a UUID), which
 * opens nothing on Drive; the Google id is in the file's link. A list hit (no link) already carries the Google id.
 */
export function googleFileId(result: { driveFileId: string; url?: string }): string {
  const m = /^https:\/\/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]{10,200})(?:[/?#]|$)/.exec(result.url ?? "");
  return m ? m[1]! : result.driveFileId;
}

function cleanPart(part: string): string {
  return part.replace(/[\/\\]/g, "-").replace(/[\x00-\x1f\x7f]/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
}

/**
 * The CRM's file-name convention `YYYY-MM-DD <name> vN.ext`. The date is the asset's, not today's, so saving the same
 * version twice gives the same name and the CRM dedupes it instead of making a second file.
 */
export function driveFileName(a: { id: string; name: string; createdAt: string | null; version: number; mime: string }): string {
  const day = (a.createdAt ?? new Date().toISOString()).slice(0, 10);
  return `${day} ${cleanPart(a.name) || "asset"} ${a.id.replace(/-/g, "").slice(0, 8)} v${a.version}.${extFor(a.mime)}`;
}

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Plain words for a refusal from the kit, the CRM or Google. */
export function refusalText(result: Exclude<DriveSaveResult, { status: "saved" }>): string {
  if (result.status === "no_ack") return `CRM didn't answer within ${DRIVE_TIMEOUT_MS / 1000} seconds, so the save may still have landed. Check the client's Drive Assets folder (drive_files_list) before saving again; a retry does not make a second copy.`;
  // A hint can echo a thrown message; a signed link (or any URL) must never reach a page or an agent (PAR-9264).
  const hint = result.hint ? ` (${result.hint.replace(/https?:\/\/\S+/gi, "[link removed]")})` : "";
  switch (result.reason) {
    case "too_large":
      return `Drive transfers take files up to ${mb(DRIVE_MAX_BYTES)}, the largest file Studio keeps. Download the file and add it to Drive by hand.`;
    case "sha256_mismatch":
      return "The file changed while it was being copied, so Drive kept nothing. Try again.";
    case "no_project":
      return `This client has no Drive project in CRM yet, so there is no folder to save to. Set up the client's Drive folder in CRM first.${hint}`;
    case "drive_not_bound":
    case "not_bound":
      return `This company has no Shared Drive bound in CRM, so nothing can be saved to Drive.${hint}`;
    case "broker_error":
      return `Google Drive refused the save${hint}.`;
    default:
      return `Drive refused the save: ${result.reason}${hint}.`;
  }
}

export async function driveCopies(ctx: PluginContext, companyId: string, assetId: string): Promise<DriveCopy[]> {
  const rows = await ctx.db.query<{ target_id: string; created_at: unknown }>(
    `SELECT target_id, created_at FROM ${table(ctx, "asset_links")} WHERE company_id = $1 AND asset_id = $2 AND target_type = $3 ORDER BY created_at DESC`,
    [companyId, assetId, DRIVE_LINK_TYPE],
  );
  return rows.flatMap((r) => {
    const url = driveFileUrl(r.target_id);
    return url ? [{ fileId: r.target_id, url, savedAt: iso(r.created_at) }] : [];
  });
}

/**
 * Two people saving at once both reach the CRM; it and the broker dedupe on folder + name + sha256, so both get the
 * same file id and the link insert is idempotent.
 */
export async function saveAssetToDrive(
  ctx: PluginContext,
  companyId: string,
  assetId: string,
  save: DriveSaveFn = kitDriveSave,
  restriction?: ActingRestriction,
  list: DriveListFn = kitDriveList,
  waitMs: number = DRIVE_SAVE_WAIT_MS,
): Promise<DriveCopy | TransferView> {
  const startedAt = Date.now();
  if (!assetId) throw new StudioError("assetId is required.", "bad_request");
  const row = await getAssetRow(ctx, companyId, assetId);
  // The page's caller (PAR-14290): a restricted member puts no client file into the client's Drive. Agents pass none.
  if (restriction) assertOpenToPerson(scopeOfRow(row), restriction);
  const size = num(row.bytes);
  if (size > DRIVE_MAX_BYTES) {
    throw new StudioError(`This file is ${mb(size)}. Drive transfers take files up to ${mb(DRIVE_MAX_BYTES)}, the largest file Studio keeps. Download it and add it to Drive by hand.`, "too_large");
  }
  assertOwnKey(companyId, row.r2_key);
  const bucket = await new StudioConfig(ctx, companyId).bucket();
  const scope = scopeOfRow(row);
  const base = {
    companyId,
    kind: "marketing",
    name: driveFileName({ id: row.id, name: row.name, createdAt: iso(row.created_at), version: num(row.current_version), mime: row.mime }),
    mimeType: row.mime,
    subfolder: "02 Assets" as const,
    // An asset with no client is the company's own; the CRM files it in the own folder only when told so (PAR-8128).
    ...(scope ? { client: { kind: scope.kind, ref: scope.id } } : { ownWork: true as const }),
  };
  const record = async (result: DriveSaveResult): Promise<DriveCopy> => {
    if (result.status !== "saved") throw new StudioError(refusalText(result), "drive_refused");
    const fileId = googleFileId(result);
    const url = driveFileUrl(fileId);
    if (!url) throw new StudioError("Drive answered without a usable file id, so the save could not be recorded.", "drive_refused");
    await addLink(ctx, companyId, row.id, DRIVE_LINK_TYPE, fileId);
    return { fileId, url, savedAt: new Date().toISOString() };
  };

  const mustStream = size > DRIVE_INLINE_MAX_BYTES;
  const preferTransfer =
    mustStream ||
    (Number.isInteger(size) && size > 0 && (row.mime.trim().toLowerCase().startsWith("video/") || size > DRIVE_SAVE_INLINE_MAX_BYTES));

  if (preferTransfer) {
    // Background transfer (PAR-8125, PAR-18254): the CRM streams the object from a signed R2 GET link to Google, checking
    // it against the stored sha256. The link goes only into the CRM event: never into the result, an error or a log.
    const versions = await ctx.db.query<{ sha256: string | null }>(
      `SELECT sha256 FROM ${table(ctx, "asset_versions")} WHERE company_id = $1 AND asset_id = $2 AND r2_key = $3`,
      [companyId, row.id, row.r2_key],
    );
    const sha256 = versions[0]?.sha256;
    if (sha256) {
      return startTransfer(companyId, "save", `save:${row.id}:${row.r2_key}`, size, async (progress) => {
        const r2Url = objectUrl(bucket, companyId, "GET", row.r2_key, TRANSFER_LINK_SEC);
        const result = await save(ctx, { ...base, r2Url, size, sha256, timeoutMs: TRANSFER_IDLE_MS, onProgress: (p: DriveTransferProgress) => progress(p.bytesDone, p.bytesTotal) });
        return record(result);
      });
    }
    if (mustStream) {
      throw new StudioError("Studio has no checksum for this file, so it can't check the Drive copy. Download it and add it to Drive by hand.", "drive_refused");
    }
  }

  // Small non-video files (or <= 5 MiB without a stored sha256): the same background transfer, PAR-21143. A save that ends
  // inside the wait answers with its Drive url; a slower one answers with a transferId, so the tool's timeout never fires.
  // PAR-21058: on no_ack the CRM may still finish, so look the file up by name before reporting a failure.
  const started = startTransfer(companyId, "save", `save-small:${row.id}:${row.r2_key}`, size, async (_progress, setTimings) => {
    const t0 = Date.now();
    const bytes = await getObject(bucket, companyId, row.r2_key);
    const readMs = Date.now() - t0;
    const result = await save(ctx, { ...base, bytes, timeoutMs: DRIVE_TIMEOUT_MS });
    const saveMs = Date.now() - t0 - readMs;
    setTimings({ readMs, saveMs, totalMs: Date.now() - t0 });
    ctx.logger?.info?.("studio drive save timing", { bytes: size, readMs, saveMs, status: result.status });
    if (result.status === "no_ack") {
      const hit = await findSavedByName(ctx, list, companyId, base.name, scope ? { kind: scope.kind, ref: scope.id } : undefined);
      if (hit) return record({ status: "saved", requestId: result.requestId, driveFileId: hit, url: "" });
    }
    return record(result);
  });
  const view = await waitTransfer(companyId, started.transferId, Math.max(0, waitMs - (Date.now() - startedAt))); // PAR-21154: the 3 s covers the whole call, not only the wait
  if (view.status === "done") return view.result as DriveCopy;
  if (view.status === "failed") throw new StudioError(view.error ?? "The Drive save failed.", transferErrorCode(started.transferId) ?? "drive_refused");
  return view;
}

/** The Drive file id of `name` in the client's Assets folders, or null when it is not there or the lookup fails. */
async function findSavedByName(ctx: Pick<PluginContext, "events">, list: DriveListFn, companyId: string, name: string, client?: { kind: string; ref: string }): Promise<string | null> {
  try {
    const listed = await list(ctx, { companyId, timeoutMs: DRIVE_TIMEOUT_MS, ...(client ? { client } : {}) });
    if (listed.status !== "listed") return null;
    return listed.files.find((f) => f.name === name)?.id ?? null;
  } catch {
    return null;
  }
}
