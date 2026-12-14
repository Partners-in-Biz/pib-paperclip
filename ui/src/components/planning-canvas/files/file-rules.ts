import { ApiError } from "@/api/client";

/** 10 MB a file: the server's own limit, checked first so a refusal costs no upload. */
export const BOARD_FILE_MAX_BYTES = 10 * 1024 * 1024;

const TYPE_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  doc: "application/msword",
  xls: "application/vnd.ms-excel",
  ppt: "application/vnd.ms-powerpoint",
  txt: "text/plain",
  csv: "text/csv",
};
const ALLOWED = new Set(Object.values(TYPE_BY_EXT));

export const BOARD_FILE_ACCEPT = Object.keys(TYPE_BY_EXT).map((e) => `.${e}`).join(",");
export const FILE_TYPE_MESSAGE = "This file type cannot be added. Use an image, PDF, Office document, CSV or text file.";
export const FILE_SIZE_MESSAGE = "This file is over 10 MB.";
export const BOARD_FULL_MESSAGE = "This board is full. Remove a file to add another.";
export const FILE_FAILED_MESSAGE = "The file could not be uploaded.";

export function boardFileType(file: Pick<File, "name" | "type">): string {
  const declared = file.type.split(";", 1)[0]!.trim().toLowerCase().replace("image/jpg", "image/jpeg");
  if (declared && declared !== "application/octet-stream") return declared;
  return TYPE_BY_EXT[file.name.split(".").pop()?.toLowerCase() ?? ""] ?? declared;
}

export const isImageType = (mime: string) => mime.startsWith("image/");

/** The refusal message for a file the server would refuse, else null. */
export function checkBoardFile(file: Pick<File, "name" | "type" | "size">): string | null {
  if (!ALLOWED.has(boardFileType(file))) return FILE_TYPE_MESSAGE;
  if (file.size > BOARD_FILE_MAX_BYTES) return FILE_SIZE_MESSAGE;
  return null;
}

/** Refusal copy for a failed upload; match on status and code, never on server text. */
export function uploadErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 413) return FILE_SIZE_MESSAGE;
    if (err.status === 422) return FILE_TYPE_MESSAGE;
    if (err.status === 409 && JSON.stringify(err.body ?? "").includes("storage_full")) return BOARD_FULL_MESSAGE;
    if (err.status === 409) return "This board is archived.";
    if (err.status === 403) return "You do not have edit access to this board.";
  }
  return FILE_FAILED_MESSAGE;
}
