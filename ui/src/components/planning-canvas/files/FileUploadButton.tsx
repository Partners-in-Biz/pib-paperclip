import { useRef } from "react";
import { Paperclip } from "lucide-react";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";
import { canEditBoard } from "@/components/planning-canvas/panels/related/related-source";
import { BOARD_FILE_ACCEPT } from "./file-rules";

/** Tool-rail button: pick files to upload. Not drawn for view or comment access. */
export function FileUploadButton({ c }: { c: Pick<CanvasController, "activeBoard" | "uploadFiles" | "filesUploading"> }) {
  const input = useRef<HTMLInputElement>(null);
  if (!canEditBoard(c.activeBoard)) return null;
  return (
    <>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        accept={BOARD_FILE_ACCEPT}
        data-testid="planning-canvas-file-input"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (files.length) void c.uploadFiles(files);
        }}
      />
      <button
        type="button"
        title="Upload a file or image"
        aria-label="Upload file"
        disabled={c.filesUploading}
        onClick={() => input.current?.click()}
        className="flex size-9 shrink-0 max-md:size-11 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
      >
        <Paperclip className="size-4" />
      </button>
    </>
  );
}
