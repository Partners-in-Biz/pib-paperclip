import { useCallback, useEffect, useRef } from "react";
import { isTypingTarget } from "@/components/planning-canvas/keyboard/canvas-keymap";
import { canEditBoard } from "@/components/planning-canvas/panels/related/related-source";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";
import { createCanvasId, snapToGrid } from "@/lib/planning-canvas-helpers";
import { isImageType } from "./file-rules";
import { useBoardFileUpload } from "./useBoardFileUpload";

type Ctx = Pick<
  CanvasController,
  "selectedCompanyId" | "activeBoard" | "opStore" | "pushToast" | "canvasRef" | "screenToWorld" | "getViewportCenterWorld" | "nodes" | "setSelectedNodeIds" | "setTool"
>;

const filesOf = (list: FileList | null | undefined) => Array.from(list ?? []);

/**
 * Board files: the tool-rail button, drag and drop, and paste each upload and add a `file` node
 * from the returned asset. View and comment access get no handlers at all.
 */
export function useCanvasFiles(ctx: Ctx) {
  const latest = useRef(ctx);
  latest.current = ctx;
  const canEdit = canEditBoard(ctx.activeBoard);
  const { uploadFile, uploading } = useBoardFileUpload(ctx.selectedCompanyId, ctx.activeBoard?.id, canEdit);
  const upload = useRef(uploadFile);
  upload.current = uploadFile;

  const uploadFiles = useCallback(async (files: File[], at?: { x: number; y: number }) => {
    let index = 0;
    const keys: string[] = [];
    const refusals: string[] = [];
    for (const file of files) {
      const result = await upload.current(file);
      const c = latest.current;
      if (!result.ok) {
        refusals.push(`${result.name}: ${result.message}`);
        c.pushToast({ title: `${result.name}: ${result.message}`, tone: "warn" });
        continue;
      }
      const { assetId, name, mime, size } = result.file;
      const image = isImageType(mime);
      const width = image ? 320 : 280;
      const height = image ? 240 : 132;
      const center = at ?? c.getViewportCenterWorld();
      const key = createCanvasId("file");
      c.opStore.addItem(key, {
        kind: "file",
        data: { assetId, name, mime, size },
        x: snapToGrid(center.x - width / 2 + index * 24),
        y: snapToGrid(center.y - height / 2 + index * 24),
        width,
        height,
        zIndex: c.nodes.reduce((max, n) => Math.max(max, n.zIndex), 1) + 1 + index,
        color: "slate",
        title: "",
        content: "",
      });
      c.setSelectedNodeIds([key]);
      c.setTool("select");
      keys.push(key);
      index += 1;
    }
    return { keys, refusals };
  }, []);

  useEffect(() => {
    if (!canEdit) return;
    const overCanvas = (e: DragEvent) => !!latest.current.canvasRef.current?.contains(e.target as Node);
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const onDragOver = (e: DragEvent) => {
      if (hasFiles(e) && overCanvas(e)) e.preventDefault();
    };
    const onDrop = (e: DragEvent) => {
      const files = filesOf(e.dataTransfer?.files);
      if (e.defaultPrevented || !files.length || !overCanvas(e)) return;
      e.preventDefault();
      void uploadFiles(files, latest.current.screenToWorld(e.clientX, e.clientY));
    };
    const onPaste = (e: ClipboardEvent) => {
      const files = filesOf(e.clipboardData?.files);
      if (e.defaultPrevented || !files.length || isTypingTarget(e.target) || isTypingTarget(document.activeElement)) return;
      e.preventDefault();
      void uploadFiles(files);
    };
    document.addEventListener("dragover", onDragOver);
    document.addEventListener("drop", onDrop);
    document.addEventListener("paste", onPaste);
    return () => {
      document.removeEventListener("dragover", onDragOver);
      document.removeEventListener("drop", onDrop);
      document.removeEventListener("paste", onPaste);
    };
  }, [canEdit, uploadFiles]);

  return { uploadFiles, filesUploading: uploading };
}
