import { createHash } from "node:crypto";
import { realpath as realpathAsync } from "node:fs/promises";
import { join } from "node:path";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { DRIVE_TRANSFER_MAX_BYTES, isR2ObjectUrl, isSha256Hex, normalizeUrl, safeFetchBytes } from "@partnersinbiz/pib-plugin-kit";
import type { Viewer } from "../domain.js";
import { BrokerError, DriveNotBoundError, type Broker } from "./broker.js";
import { r2Chunks, R2StreamError, type R2Fetch } from "./r2-stream.js";
import { findDriveFile, upsertDriveFile } from "./store.js";
import { createBrokerForCompany, driveFolderEnsure, type EnsureTiming } from "./tools.js";
import { DRIVE_SUBFOLDERS, translateSubfolder } from "./convention.js";
import { acquireTransferSlot } from "./transfer-slots.js";
import { openRunFile, resolveRunRoots, type RunScopeRefusal } from "./run-scope.js";
import { fileChunks, hashFile, sameFile } from "./file-stream.js";
import { DriveJobFailure, TEXTS, saveJobKey, startDriveJob } from "./jobs.js";
import type { FileHandle } from "node:fs/promises";
import type { Stats } from "node:fs";

const VALID_KINDS = ["client", "product", "book", "marketing", "company", "seo", "social", "campaigns", "ads", "ops"] as const;
// Dated files, or evidence named ISSUE[-step]-ts: the Cockpit's evidence-save sends `PAR-123-login-20261021T101500Z.png` (PAR-7712).
export const NAME_PATTERN = /^(\d{4}-\d{2}-\d{2}\s+.+\s+v\d+\.\w+|[A-Z]+-\d+-(?:[a-z0-9]+(?:-[a-z0-9]+)*-)?(?:\d+|\d{8}T\d{6}Z)\.\w+)$/;
const MAX_FILE_BYTES = 5 * 1024 * 1024;

export async function fetchPublicBytes(ctx: PluginContext, url: string): Promise<Uint8Array> {
  // Validate scheme is http or https
  const normalized = normalizeUrl(url);
  try {
    const urlObj = new URL(normalized);
    if (!["http:", "https:"].includes(urlObj.protocol)) {
      throw new Error("fetch_failed");
    }
  } catch {
    throw new Error("fetch_failed");
  }

  try {
    const result = await safeFetchBytes(ctx, url, { maxRedirects: 3, maxBytes: MAX_FILE_BYTES });
    if (result.status !== 200) {
      throw new Error("fetch_failed");
    }
    return result.bytes;
  } catch {
    throw new Error("fetch_failed");
  }
}

export interface SaveDriveFileInput {
  companyId: string;
  projectId: string;
  fileKind: string;
  name: string;
  mimeType: string;
  contentBase64?: string;
  publicUrl?: string;
  path?: string;
  sha256?: string;
  subfolder?: string | null;
  requestId?: string;
  /** A file over 5 MiB (PAR-8125): a signed R2 GET link, with `size` and `sha256`. Never logged or shown. */
  r2Url?: string;
  size?: number;
  /** Large files: called after each chunk reaches Drive. */
  onProgress?: (bytesDone: number, bytesTotal: number) => Promise<void> | void;
}

function tooLargeHint(size: number): string {
  const mb = (n: number) => Math.round(n / (1024 * 1024));
  return `This file is ${mb(size)} MB. Drive transfers take files up to ${mb(DRIVE_TRANSFER_MAX_BYTES)} MB, the largest file Studio keeps.`;
}

/** Row 1 of the path decision table (PAR-9219 A): a file over 5 MB that only the old root holds. */
export const OVER_5MB_PATH_HINT = "Over 5 MB, Drive saves by path take files from this run's workspace or $PAPERCLIP_TMPDIR, up to 200 MB.";
const STARTED_HINT = "The file is being saved in the background. Call drive_transfer_status with this jobId every 20-30 s until it is done.";
const PATH_HINT = "Path not allowed: source must be a file inside the permitted drive root";

export interface SaveDriveFileResult {
  status: "saved" | "started" | "busy" | "drive_not_bound" | "invalid_name" | "invalid_input" | "invalid_kind" | "too_large" | "sha_mismatch" | "broker_error" | "project_not_found" | "path_not_allowed" | "fetch_failed" | "invalid_subfolder";
  driveFileId?: string;
  url?: string;
  name?: string;
  sha256?: string;
  subfolder?: string | null;
  duplicate?: boolean;
  code?: string;
  retryable?: boolean;
  hint?: string;
  /** A save by path over 5 MB (PAR-9219): the background transfer to ask drive_transfer_status about. */
  jobId?: string;
  bytesTotal?: number;
  alreadyRunning?: true;
}

export async function saveDriveFile(ctx: PluginContext, viewer: Viewer, input: SaveDriveFileInput, opts?: { allowedRoots?: string[]; r2FetchFn?: R2Fetch; onTiming?: (timings: Record<string, number>) => void }): Promise<SaveDriveFileResult> {
  // A run file's handle is closed here on every return, unless a job took it over (the job closes it).
  const held: SaveHeld = { timing: {} };
  const startedAt = Date.now();
  let result: SaveDriveFileResult | undefined;
  try {
    result = await saveDriveFileInner(ctx, viewer, input, held, opts);
    return result;
  } finally {
    // One line per save that reached Drive (PAR-10249): numbers and two flags only, no bytes, names or clients.
    if (held.reachedDrive) {
      const t = held.timing;
      ctx.logger.info("drive save timing", {
        sourceMs: held.sourceMs ?? 0, brokerMs: held.brokerMs ?? 0, factsMs: t.factsMs ?? 0, findSubfolderMs: t.findSubfolderMs ?? 0, upsertMs: held.upsertMs ?? 0,
        resolveMs: t.resolveMs ?? 0, siblingsMs: t.siblingsMs ?? 0, ensureMs: t.ensureMs ?? 0, ensureLockWaitMs: t.ensureLockWaitMs ?? 0,
        driveLookups: t.driveLookups ?? 0, adoptedUntagged: t.adoptedUntagged ?? 0, dedupeMs: held.dedupeMs ?? 0, uploadMs: (held.uploadListMs ?? 0) + (held.uploadPostMs ?? 0) || (held.uploadMs ?? 0), uploadListMs: held.uploadListMs ?? 0, uploadPostMs: held.uploadPostMs ?? 0,
        totalMs: Date.now() - startedAt, deduplicated: result?.status === "saved" && result.duplicate === true, path: held.ensurePath ?? "full",
      });
    }
    // PAR-21143: the stage times of this save, for drive_transfer_status. Numbers only.
    {
      const t = held.timing;
      const stages = {
        readMs: held.sourceMs ?? 0, authMs: held.brokerMs ?? 0, folderMs: t.ensureMs ?? t.resolveMs ?? 0,
        uploadMs: held.uploadMs ?? 0, responseMs: held.upsertMs ?? 0,
      };
      const totalMs = Date.now() - startedAt;
      // PAR-21154: the stages the canary left unexplained (~25 s): the project lookup and the duplicate check, then whatever
      // is still left over, so the stages add up to totalMs.
      const factsMs = t.factsMs ?? 0;
      const dedupeMs = held.dedupeMs ?? 0;
      const otherMs = Math.max(0, totalMs - Object.values(stages).reduce((a, b) => a + b, 0) - factsMs - dedupeMs);
      opts?.onTiming?.({ ...stages, factsMs, dedupeMs, otherMs, totalMs });
    }
    if (held.fh && !held.handedOff) await held.fh.close().catch(() => undefined);
  }
}

interface SaveHeld { fh?: FileHandle; handedOff?: boolean; timing: EnsureTiming; reachedDrive?: boolean; ensurePath?: "full" | "exists" | "fast"; dedupeMs?: number; uploadMs?: number; sourceMs?: number; brokerMs?: number; upsertMs?: number; uploadListMs?: number; uploadPostMs?: number }

async function saveDriveFileInner(ctx: PluginContext, viewer: Viewer, input: SaveDriveFileInput, held: SaveHeld, opts?: { allowedRoots?: string[]; r2FetchFn?: R2Fetch }): Promise<SaveDriveFileResult> {
  const { companyId, projectId, fileKind, name, mimeType, contentBase64, publicUrl, path: filePath, sha256: inputSha256 } = input;

  if (!NAME_PATTERN.test(name)) {
    return { status: "invalid_name", hint: 'Name must be YYYY-MM-DD <what> v<n>.<ext> or ISSUE-step-ts.<ext>' };
  }

  // Validate subfolder early, before any file/broker work. The producer plugins still send the old numbered names
  // ("02 Assets", "04 Reports"): those are translated to the drive's own names first, then everything is validated against the same list.
  let subfolder: string | undefined = input.subfolder || undefined;
  if (subfolder) {
    if (typeof subfolder !== "string" || subfolder.trim() === "") {
      return { status: "invalid_subfolder", hint: `subfolder must be a non-empty string` };
    }
    subfolder = translateSubfolder(subfolder);
    if (!(DRIVE_SUBFOLDERS as readonly string[]).includes(subfolder)) {
      return { status: "invalid_subfolder", hint: `subfolder must be one of: ${DRIVE_SUBFOLDERS.join(", ")}` };
    }
  }

  const dateMatch = name.match(/^(\d{4})-(\d{2})-(\d{2})\s/);
  if (dateMatch) {
    const [, yStr, mStr, dStr] = dateMatch;
    const y = parseInt(yStr, 10), m = parseInt(mStr, 10), d = parseInt(dStr, 10);
    const testDate = new Date(Date.UTC(y, m - 1, d));
    if (testDate.getUTCFullYear() !== y || testDate.getUTCMonth() + 1 !== m || testDate.getUTCDate() !== d) {
      return { status: "invalid_name", hint: `Invalid date ${yStr}-${mStr}-${dStr}` };
    }
  }

  if (!new Set(VALID_KINDS).has(fileKind as never)) {
    return { status: "invalid_kind", hint: `fileKind must be one of: ${VALID_KINDS.join(", ")}` };
  }

  const r2Url = input.r2Url;
  const sourceCount = [contentBase64, publicUrl, filePath, r2Url].filter(Boolean).length;
  if (sourceCount !== 1) {
    return { status: "invalid_input", hint: "Provide exactly one of contentBase64, publicUrl, or path" };
  }

  // A large file (PAR-8125): never loaded whole. Its size and sha256 are the producer's; the bytes are checked on the
  // way to Drive. The link is a secret: no hint, log or reply carries it.
  let large: { url: string; size: number } | null = null;
  if (r2Url) {
    const size = input.size;
    if (!isR2ObjectUrl(r2Url)) return { status: "invalid_input", hint: "The storage link is not a Cloudflare R2 link, so it was not opened." };
    if (!isSha256Hex(inputSha256) || typeof size !== "number" || !Number.isInteger(size) || size <= 0) {
      return { status: "invalid_input", hint: "A large file needs its exact size and sha256." };
    }
    if (size > DRIVE_TRANSFER_MAX_BYTES) {
      return { status: "too_large", hint: tooLargeHint(size) };
    }
    large = { url: r2Url, size };
  }

  const sourceStart = Date.now();
  let bytes: Uint8Array = new Uint8Array(0);
  // A file over 5 MB in the calling run's own workspace or scratch dir (PAR-9219 A rows 2-3): its open handle goes to a job.
  let local: { fh: FileHandle; stat: Stats } | null = null;
  if (!large) try {
    if (contentBase64) {
      bytes = new Uint8Array(Buffer.from(contentBase64, "base64"));
    } else if (publicUrl) {
      bytes = await fetchPublicBytes(ctx, publicUrl);
    } else {
      const picked = await pathSource(ctx, viewer, filePath!, opts?.allowedRoots);
      if ("status" in picked) return picked;
      if ("bytes" in picked) bytes = picked.bytes;
      else held.fh = (local = picked).fh;
    }
  } catch (e) {
    if (e instanceof Error && e.message === "too_large") {
      return { status: "too_large" };
    }
    // Treat file-not-found and other path errors as path_not_allowed to avoid leaking path info
    if (e instanceof Error && (
      e.message.includes("ENOENT") || e.message.includes("No such file") ||
      e.message.includes("not found") || e.message.includes("ENOTDIR") ||
      e.message.includes("Not a regular file")
    )) {
      return { status: "path_not_allowed", hint: "Path not allowed: source must be a file inside the permitted drive root" };
    }
    if (e instanceof Error && e.message === "fetch_failed") {
      return { status: "fetch_failed", hint: "Failed to fetch file from public URL" };
    }
    return { status: "invalid_input", hint: "Failed to load file from path" };
  }

  if (!large && !local && bytes.byteLength > MAX_FILE_BYTES) {
    return { status: "too_large" };
  }

  const computedSha256 = large ? inputSha256!.toLowerCase() : local ? "" : createHash("sha256").update(bytes).digest("hex");
  if (!large && !local && inputSha256 && inputSha256.toLowerCase() !== computedSha256) {
    return { status: "sha_mismatch", hint: `Expected ${inputSha256}, got ${computedSha256}` };
  }

  held.sourceMs = Date.now() - sourceStart;
  const brokerStart = Date.now();
  let broker;
  try {
    broker = await createBrokerForCompany(ctx, companyId);
  } catch (e) {
    if (e instanceof DriveNotBoundError) {
      return { status: "drive_not_bound", hint: "Bind Drive in CRM settings (drive.sharedDriveId)." };
    }
    throw e;
  }
  if (!broker) {
    return { status: "drive_not_bound", hint: "Bind Drive in CRM settings (drive.sharedDriveId)." };
  }

  held.brokerMs = Date.now() - brokerStart;

  let resolvedSubfolderId: string | null = null;
  // The sub-folder the file really goes into (null: the folder itself, also when the folder has no sub-folders and the requested one is ignored)
  let savedSubfolder: string | null = null;
  // want_subfolder: one query for that sub-folder; a miss falls back to the full tree (PAR-10250)
  held.reachedDrive = true;
  const folderRes = await driveFolderEnsure(ctx, viewer, { entity_type: "project", entity_id: projectId, timing: held.timing, broker, ...(subfolder ? { want_subfolder: subfolder } : {}) });
  if (typeof folderRes !== "object" || !folderRes) {
    return { status: "invalid_input", hint: "Failed to ensure folder" };
  }
  const folderAny = folderRes as any;
  if (folderAny.status === "not_found") {
    return { status: "project_not_found" };
  }
  if (folderAny.status && folderAny.status !== "created" && folderAny.status !== "exists") {
    return { status: folderAny.status as any, hint: folderAny.hint };
  }

  held.ensurePath = held.timing.fast ? "fast" : folderAny.status === "exists" ? "exists" : "full";
  const folderId = folderAny.folder_id;
  if (!folderId) {
    return { status: "invalid_input", hint: "No folder_id from ensure result" };
  }

  // Resolve subfolder to folderId from tree, by the exact path below the folder (a nested name such as "Assets/Social" is one path)
  if (subfolder) {
    const tree: Array<{ path?: string; folderId?: string }> = folderAny.tree ?? [];
    const folderPath: string = folderAny.path;
    if (tree.length === 0) {
      // A folder with no standard sub-folders (a book, company or marketing folder): the sub-folder is ignored and the file goes into the folder itself.
      // It is stored with no sub-folder, which is where it is.
    } else {
      let wanted = subfolder;
      // A product project has no Assets/Social: the producers' legacy "02 Assets" goes to its Marketing assets by file type (PAR-18721).
      if (input.subfolder === "02 Assets" && !tree.some((entry) => entry.path === `${folderPath}/${wanted}`)) {
        wanted = (mimeType ?? "").toLowerCase().startsWith("video/") ? "Marketing assets/Video" : "Marketing assets/Images";
      }
      const subfolderEntry = tree.find((entry) => entry.path === `${folderPath}/${wanted}`);
      if (!subfolderEntry?.folderId) {
        const options = tree.filter((entry) => entry.path?.startsWith(`${folderPath}/`)).map((entry) => entry.path!.slice(folderPath.length + 1));
        return { status: "invalid_subfolder", hint: `This project's Drive folder has no "${subfolder}" sub-folder. Its sub-folders are: ${options.join(", ")}` };
      }
      resolvedSubfolderId = subfolderEntry.folderId;
      savedSubfolder = wanted;
    }
  }

  const uploadFolderId = resolvedSubfolderId ?? folderId;
  if (local) {
    held.handedOff = true;
    return startLocalSave(ctx, viewer, input, local, { broker, uploadFolderId, savedSubfolder, subfolder });
  }

  const dedupeStart = Date.now();
  const existing = await findDriveFile(ctx, companyId, { folderId: uploadFolderId, name, sha256: computedSha256 });
  held.dedupeMs = Date.now() - dedupeStart;
  if (existing) {
    return savedResult(existing, true);
  }

  let uploadResult;
  const uploadTiming: { listMs?: number; postMs?: number } = {};
  const uploadStart = Date.now();
  try {
    if (large) {
      if (!broker.uploadFileStream) {
        return { status: "broker_error", code: "unsupported", retryable: false, hint: "This Drive connection cannot take files over 5 MB." };
      }
      // Counted in the shared transfer slots (PAR-9219 C.4), never refused: a producer route keeps its behaviour.
      const releaseSlot = acquireTransferSlot();
      try {
        uploadResult = await broker.uploadFileStream({
          name, mimeType, parentFolderId: uploadFolderId, size: large.size, sha256: computedSha256,
          chunks: r2Chunks(large.url, large.size, opts?.r2FetchFn ? { fetchFn: opts.r2FetchFn } : {}),
          onProgress: input.onProgress ? (done) => input.onProgress!(done, large!.size) : undefined,
        });
      } finally {
        releaseSlot();
      }
    } else {
      uploadResult = await broker.uploadFile({ name, bytes, mimeType, parentFolderId: uploadFolderId, timing: uploadTiming });
    }
    held.uploadMs = Date.now() - uploadStart;
    held.uploadListMs = uploadTiming.listMs ?? 0;
    held.uploadPostMs = uploadTiming.postMs ?? 0;
  } catch (e) {
    if (e instanceof R2StreamError) {
      return { status: "fetch_failed", code: e.code, retryable: e.code === "fetch_failed", hint: e.message };
    }
    if (e instanceof BrokerError && (e.code === "sha_mismatch" || e.code === "size_mismatch")) {
      return { status: "sha_mismatch", code: e.code, retryable: false, hint: e.message };
    }
    if (e instanceof BrokerError) {
      return { status: "broker_error", code: e.code, retryable: e.retryable, hint: e.message };
    }
    return { status: "broker_error", code: "unknown", retryable: false, hint: "File upload failed" };
  }

  const upsertStart = Date.now();
  try {
    const { file: inserted } = await upsertDriveFile(ctx, {
      companyId, projectId, kind: fileKind, folderId: uploadFolderId, name, sha256: computedSha256,
      driveFileId: uploadResult.fileId, webUrl: uploadResult.webViewLink, sourcePlugin: null, subfolder: savedSubfolder,
    });
    held.upsertMs = Date.now() - upsertStart;
    return savedResult(inserted, false);
  } catch (e) {
    return { status: "broker_error", code: "db_error", retryable: false, hint: "Failed to store file metadata" };
  }
}

const savedResult = (f: { id: string; webUrl: string; name: string; sha256: string; subfolder: string | null }, duplicate: boolean): SaveDriveFileResult =>
  ({ status: "saved", driveFileId: f.id, url: stripSignedUrl(f.webUrl), name: f.name, sha256: f.sha256, subfolder: f.subfolder, duplicate });

/**
 * Where a `path` file is read from (PAR-9219 A decision table, PAR-9265 R5). The old root is opened first through the
 * same fd checks as a run root (O_NOFOLLOW, /proc path, fstat, deny-list): no realpath/stat/read window. A file up to
 * 5 MB is read from that handle. The calling run's roots are tried when the old root refuses or the file is over
 * 5 MB, and only for a call with a runId: a call without one never reads the database.
 */
async function pathSource(ctx: PluginContext, viewer: Viewer, filePath: string, allowedRoots?: string[]): Promise<SaveDriveFileResult | { bytes: Uint8Array } | { fh: FileHandle; stat: Stats }> {
  let old: { size: number } | null = null;
  const oldFile = await openOldRootFile(viewer, filePath, allowedRoots);
  if (oldFile) {
    const size = oldFile.stat.size;
    old = { size };
    if (size <= MAX_FILE_BYTES) {
      try {
        let bytes: Uint8Array = new Uint8Array(0);
        for await (const chunk of fileChunks(oldFile.fh, size, MAX_FILE_BYTES)) bytes = chunk;
        return { bytes };
      } catch {
        return { status: "invalid_input", hint: "Failed to load file from path" };
      } finally {
        await oldFile.fh.close().catch(() => undefined);
      }
    }
    await oldFile.fh.close().catch(() => undefined);
  }
  const refused = (r: RunScopeRefusal): SaveDriveFileResult => (old ? { status: "too_large", hint: OVER_5MB_PATH_HINT } : { status: "path_not_allowed", hint: r.hint });
  if (!viewer.runId) {
    return old ? { status: "too_large", hint: OVER_5MB_PATH_HINT } : { status: "path_not_allowed", hint: PATH_HINT };
  }
  const run = await resolveRunRoots(ctx, viewer);
  if (!run.ok) return refused(run);
  const file = await openRunFile(run.roots, filePath);
  if (!file.ok) return refused(file);
  const size = file.stat.size;
  if (size > MAX_FILE_BYTES && size <= DRIVE_TRANSFER_MAX_BYTES) return { fh: file.fh, stat: file.stat };
  try {
    if (size > DRIVE_TRANSFER_MAX_BYTES) return { status: "too_large", hint: tooLargeHint(size) };
    let bytes: Uint8Array = new Uint8Array(0);
    for await (const chunk of fileChunks(file.fh, size, MAX_FILE_BYTES)) bytes = chunk;
    return { bytes };
  } catch {
    return { status: "invalid_input", hint: "Failed to load file from path" };
  } finally {
    await file.fh.close().catch(() => undefined);
  }
}

/**
 * Rows 2-3 over 5 MB: a background job on the open handle. Pass 1 hashes it, pass 2 streams it to a Google resumable
 * upload. fstat is compared before pass 1, after pass 1 and after pass 2's last read (before its last chunk is sent),
 * and the broker hashes pass 2 again, so a file that changes fails as `file_changed` and no Drive file is made.
 * Synchronous up to `startDriveJob`, which owns the handle from then on.
 */
function startLocalSave(
  ctx: PluginContext, viewer: Viewer, input: SaveDriveFileInput, local: { fh: FileHandle; stat: Stats },
  target: { broker: { uploadFileStream?: Broker["uploadFileStream"] }; uploadFolderId: string; savedSubfolder: string | null; subfolder: string | undefined },
): SaveDriveFileResult {
  const { fh, stat } = local;
  const { size } = stat;
  const { companyId, projectId, fileKind, name, mimeType } = input;
  const check = async () => {
    if (!sameFile(stat, await fh.stat())) throw new DriveJobFailure("file_changed", TEXTS.fileChanged);
  };
  async function* chunks(): AsyncGenerator<Uint8Array> {
    let read = 0;
    for await (const chunk of fileChunks(fh, size)) {
      read += chunk.byteLength;
      if (read === size) await check();
      yield chunk;
    }
  }
  const started = startDriveJob({ companyId, agentId: viewer.agentId, runId: viewer.runId ?? null }, {
    kind: "save",
    key: saveJobKey(companyId, projectId, target.subfolder, name),
    bytesTotal: size,
    logger: ctx.logger,
    cleanup: () => fh.close(),
    work: async (progress) => {
      await check();
      const sha256 = await hashFile(fh, size);
      await check();
      if (input.sha256 && input.sha256.toLowerCase() !== sha256) throw new DriveJobFailure("sha_mismatch", "The file's sha256 is not the one you gave.");
      const existing = await findDriveFile(ctx, companyId, { folderId: target.uploadFolderId, name, sha256 });
      if (existing) return savedResult(existing, true);
      if (!target.broker.uploadFileStream) throw new DriveJobFailure("unsupported", "This Drive connection cannot take files over 5 MB.");
      const uploaded = await target.broker.uploadFileStream({ name, mimeType, parentFolderId: target.uploadFolderId, size, sha256, chunks: chunks(), onProgress: progress });
      const { file } = await upsertDriveFile(ctx, {
        companyId, projectId, kind: fileKind, folderId: target.uploadFolderId, name, sha256,
        driveFileId: uploaded.fileId, webUrl: uploaded.webViewLink, sourcePlugin: null, subfolder: target.savedSubfolder,
      });
      return savedResult(file, false);
    },
  });
  return started.status === "busy" ? started : { ...started, hint: STARTED_HINT };
}

/** The company dirs of every agent on this host; the old root defaults to the caller's own company dir below it. */
const DEFAULT_COMPANIES_DIR = "/home/paperclip/.paperclip/instances/default/companies";
const COMPANY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The old root, opened read-only through `openRunFile` (PAR-9265). Roots: the `allowedRoots` option, else
 * PIB_DRIVE_ALLOWED_ROOTS (operator's choice, comma list), else only the calling company's own dir under the companies dir.
 * Null when the file is refused for any reason (outside the roots, symlink, secret name, not a file, missing).
 */
async function openOldRootFile(viewer: Viewer, filePath: string, allowedRootsInput?: string[]): Promise<{ fh: FileHandle; stat: Stats } | null> {
  let configured = allowedRootsInput;
  if (!configured) {
    const env = process.env.PIB_DRIVE_ALLOWED_ROOTS;
    configured = env
      ? env.split(",").map((r) => r.trim()).filter(Boolean)
      : COMPANY_ID.test(viewer.companyId) ? [join(process.env.PIB_COMPANIES_DIR || DEFAULT_COMPANIES_DIR, viewer.companyId)] : [];
  }
  const roots: string[] = [];
  for (const r of configured) {
    const real = await realpathAsync(r).catch(() => null);
    if (real && !roots.includes(real)) roots.push(real);
  }
  const file = await openRunFile(roots, filePath);
  return file.ok ? { fh: file.fh, stat: file.stat } : null;
}

export function stripSignedUrl(url: string): string {
  try {
    const urlObj = new URL(url);
    const params = new URLSearchParams(urlObj.search);
    const keysToRemove = Array.from(params.keys()).filter(
      (key) => key.startsWith("X-Amz-") || key === "Signature" || key === "token" || key === "access_token"
    );
    keysToRemove.forEach((key) => params.delete(key));
    if (keysToRemove.length > 0) urlObj.search = params.toString();
    return urlObj.toString();
  } catch {
    return url;
  }
}
