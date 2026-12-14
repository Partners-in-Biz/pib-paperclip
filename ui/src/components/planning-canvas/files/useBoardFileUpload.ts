import { useCallback, useRef, useState } from "react";
import { planningCanvasFilesApi, type PlanningCanvasUploadedFile } from "@/api/planning-canvas-files";
import { checkBoardFile, uploadErrorMessage } from "./file-rules";

export type BoardFileUploadResult = { ok: true; file: PlanningCanvasUploadedFile } | { ok: false; message: string; name: string };

/**
 * Uploads board files one at a time (PAR-19768; also used by the chat panel, 2a). A refusal is a
 * result, not a throw: the caller shows `message`. With no edit access nothing is sent.
 */
export function useBoardFileUpload(companyId: string | null | undefined, boardId: string | null | undefined, canEdit: boolean) {
  const [uploading, setUploading] = useState(false);
  const pending = useRef(0);

  const uploadFile = useCallback(
    async (file: File): Promise<BoardFileUploadResult> => {
      if (!canEdit || !companyId || !boardId) return { ok: false, name: file.name, message: "You do not have edit access to this board." };
      const refusal = checkBoardFile(file);
      if (refusal) return { ok: false, name: file.name, message: refusal };
      pending.current += 1;
      setUploading(true);
      try {
        return { ok: true, file: await planningCanvasFilesApi.upload(companyId, boardId, file) };
      } catch (err) {
        return { ok: false, name: file.name, message: uploadErrorMessage(err) };
      } finally {
        pending.current -= 1;
        if (pending.current === 0) setUploading(false);
      }
    },
    [companyId, boardId, canEdit],
  );

  return { uploadFile, uploading };
}
