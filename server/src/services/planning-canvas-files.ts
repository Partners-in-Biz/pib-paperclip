import { and, eq, inArray, like, sql } from "drizzle-orm";
import { assets, planningCanvases, type Db } from "@paperclipai/db";
import { conflict, notFound, payloadTooLarge } from "../errors.js";
import type { StorageService } from "../storage/types.js";

/**
 * Board files (PAR-14257 plan D 13a, C "Files"; PAR-19767; Quinn round PAR-19781).
 *
 * A board file is an asset stored under `<companyId>/assets/planning-canvas/<boardId>/...`.
 * There is no namespace column: the board is read back from the object key
 * (`asset-content-access.ts`), so only this module and its route ever write
 * that namespace; the general asset route refuses it.
 *
 * Read access is the board resolver (`view` or more) in `canActorReadAssetContent`.
 * Never revert that read branch alone: without it a board file falls through to
 * the company-wide asset read (code check PAR-19759 item 4).
 */

/** The upload route's namespace segment. `routes/assets.ts` refuses it and `canvas-recordings`. */
export const PLANNING_CANVAS_FILE_NAMESPACE = "planning-canvas";
/** Namespaces only board routes write; the general asset upload refuses them for every caller. */
export const PLANNING_CANVAS_RESERVED_ASSET_NAMESPACES = [PLANNING_CANVAS_FILE_NAMESPACE, "canvas-recordings"] as const;

/** 10 MB a file. Its own constant: the env attachment cap must not widen board files. */
export const PLANNING_CANVAS_FILE_MAX_BYTES = 10 * 1024 * 1024;
/** 200 MB a board: `SUM(byte_size)` over the board's key prefix. */
export const PLANNING_CANVAS_BOARD_STORAGE_MAX_BYTES = 200 * 1024 * 1024;
export const PLANNING_CANVAS_BOARD_STORAGE_FULL = "canvas_board_storage_full";
export const PLANNING_CANVAS_FILE_TOO_LARGE = "canvas_file_too_large";

/** Content types with a fixed file signature: the bytes must match, the declared type alone is never trusted. */
const SIGNED_TYPES = {
  "image/png": (b: Buffer) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/jpeg": (b: Buffer) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/gif": (b: Buffer) => ["GIF87a", "GIF89a"].includes(b.subarray(0, 6).toString("latin1")),
  "image/webp": (b: Buffer) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP",
  "application/pdf": (b: Buffer) => b.subarray(0, 5).toString("latin1") === "%PDF-",
} as const satisfies Record<string, (b: Buffer) => boolean>;

const ZIP = (b: Buffer) => b.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
const OLE = (b: Buffer) => b.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
/** Office documents: OOXML is a zip, the legacy formats are OLE compound files. */
const OFFICE_TYPES: Record<string, (b: Buffer) => boolean> = {
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ZIP,
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ZIP,
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ZIP,
  "application/msword": OLE,
  "application/vnd.ms-excel": OLE,
  "application/vnd.ms-powerpoint": OLE,
};
/** Text types: no NUL byte and no markup opener in the head, so a browser never renders them as HTML or SVG. */
const TEXT_TYPES = new Set(["text/plain", "text/csv"]);

const CHECKS: Record<string, (b: Buffer) => boolean> = { ...SIGNED_TYPES, ...OFFICE_TYPES };
for (const type of TEXT_TYPES) {
  CHECKS[type] = (b) => {
    const head = b.subarray(0, 8192);
    if (head.includes(0)) return false;
    return !/^\s*<(?:!doctype|html|svg|\?xml|script)/i.test(head.toString("utf8").replace(/^\uFEFF/, ""));
  };
}

/** The board-file allow-list. HTML, SVG and everything else is refused (422). */
export const PLANNING_CANVAS_FILE_TYPES: readonly string[] = Object.keys(CHECKS);

/** `image/jpg` is a common alias; parameters (`; charset=...`) are dropped. */
export function normalizePlanningCanvasFileType(declared: string | null | undefined): string {
  const base = (declared ?? "").split(";", 1)[0]!.trim().toLowerCase();
  return base === "image/jpg" ? "image/jpeg" : base;
}

/** The stored content type when the declared type is allowed and the bytes match it; else null. */
export function planningCanvasFileType(declared: string | null | undefined, body: Buffer): string | null {
  const type = normalizePlanningCanvasFileType(declared);
  const check = CHECKS[type];
  return check && body.length > 0 && check(body) ? type : null;
}

export function planningCanvasFileKeyPrefix(companyId: string, boardId: string) {
  return `${companyId}/assets/${PLANNING_CANVAS_FILE_NAMESPACE}/${boardId}/`;
}

type Reader = Pick<Db, "select">;

/** Bytes stored for the board. Board ids are UUIDs, so the LIKE prefix holds no wildcard. */
export async function planningCanvasBoardFileBytes(db: Reader, companyId: string, boardId: string): Promise<number> {
  const [row] = await db
    .select({ total: sql<string | null>`sum(${assets.byteSize})` })
    .from(assets)
    .where(and(eq(assets.companyId, companyId), like(assets.objectKey, `${planningCanvasFileKeyPrefix(companyId, boardId)}%`)));
  return Number(row?.total ?? 0);
}

/**
 * The ops check for `file` nodes (Quinn 2): every `assetId` is an asset of this
 * board's namespace with an allowed content type. Returns the ids that fail.
 */
export async function planningCanvasForeignFileAssets(
  db: Reader,
  board: { id: string; companyId: string },
  assetIds: string[],
): Promise<Set<string>> {
  const wanted = [...new Set(assetIds)];
  if (wanted.length === 0) return new Set();
  const rows = await db
    .select({ id: assets.id, contentType: assets.contentType })
    .from(assets)
    .where(and(
      eq(assets.companyId, board.companyId),
      inArray(assets.id, wanted),
      like(assets.objectKey, `${planningCanvasFileKeyPrefix(board.companyId, board.id)}%`),
    ));
  const ok = new Set(rows.filter((row) => PLANNING_CANVAS_FILE_TYPES.includes(row.contentType)).map((row) => row.id));
  return new Set(wanted.filter((id) => !ok.has(id)));
}

function boardStorageFull() {
  return payloadTooLarge("This board has no room for the file", {
    code: PLANNING_CANVAS_BOARD_STORAGE_FULL,
    limitBytes: PLANNING_CANVAS_BOARD_STORAGE_MAX_BYTES,
  });
}

export interface CreatePlanningCanvasFileInput {
  board: { id: string; companyId: string };
  originalFilename: string;
  contentType: string;
  body: Buffer;
  createdByAgentId: string | null;
  createdByUserId: string | null;
}

/**
 * Stores one checked file (Quinn 4). No storage I/O under the board lock:
 * quota pre-check, `putFile`, then one transaction that locks the board row,
 * re-sums and inserts the asset row. A refusal or failure there deletes the
 * stored object again.
 */
export async function createPlanningCanvasFile(db: Db, storage: StorageService, input: CreatePlanningCanvasFileInput) {
  const { board, body } = input;
  if ((await planningCanvasBoardFileBytes(db, board.companyId, board.id)) + body.length > PLANNING_CANVAS_BOARD_STORAGE_MAX_BYTES) {
    throw boardStorageFull();
  }
  const stored = await storage.putFile({
    companyId: board.companyId,
    namespace: `assets/${PLANNING_CANVAS_FILE_NAMESPACE}/${board.id}`,
    originalFilename: input.originalFilename,
    contentType: input.contentType,
    body,
  });
  try {
    return await db.transaction(async (tx) => {
      const [locked] = await tx
        .select({ id: planningCanvases.id, archivedAt: planningCanvases.archivedAt })
        .from(planningCanvases)
        .where(and(eq(planningCanvases.id, board.id), eq(planningCanvases.companyId, board.companyId)))
        .for("update");
      if (!locked) throw notFound("Planning canvas board not found");
      if (locked.archivedAt) throw conflict("Planning canvas board is archived");
      // The stored object is not in `assets` yet, so it is not in this sum.
      if ((await planningCanvasBoardFileBytes(tx, board.companyId, board.id)) + stored.byteSize > PLANNING_CANVAS_BOARD_STORAGE_MAX_BYTES) {
        throw boardStorageFull();
      }
      const [asset] = await tx
        .insert(assets)
        .values({
          companyId: board.companyId,
          provider: stored.provider,
          objectKey: stored.objectKey,
          contentType: stored.contentType,
          byteSize: stored.byteSize,
          sha256: stored.sha256,
          originalFilename: stored.originalFilename,
          createdByAgentId: input.createdByAgentId,
          createdByUserId: input.createdByUserId,
        })
        .returning();
      return asset!;
    });
  } catch (err) {
    await storage.deleteObject(board.companyId, stored.objectKey).catch(() => undefined);
    throw err;
  }
}
