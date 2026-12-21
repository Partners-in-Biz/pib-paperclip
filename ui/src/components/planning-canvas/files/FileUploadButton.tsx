import { useRef } from "react";
import { Paperclip } from "lucide-react";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";
import { canEditBoard } from "@/components/planning-canvas/panels/related/related-source";
import { BOARD_FILE_ACCEPT } from "./file-rules";

/** Tool-rail button: pick files to upload. Not drawn for view or comment access. */
export function FileUploadButton({
  c,
  text,
  className,
  onPick,
}: {
  c: Pick<CanvasController, "activeBoard" | "uploadFiles" | "filesUploading">;
  text?: string;
  className?: string;
  onPick?: () => void;
}) {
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
        onClick={() => {
          input.current?.click();
          onPick?.();
        }}
        className={className}
      >
        <Paperclip className="size-4 shrink-0" />
        {text ? <span className="truncate">{text}</span> : null}
      </button>
    </>
  );
}
