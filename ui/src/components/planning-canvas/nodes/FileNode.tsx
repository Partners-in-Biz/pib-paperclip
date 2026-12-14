import { lazy, memo, Suspense, useContext, useEffect, useState } from "react";
import { Download, ExternalLink, File, FileImage, FileSpreadsheet, FileText, Sparkles } from "lucide-react";
import type { PlanningCanvasFileData } from "@paperclipai/shared";
import { CanvasRefContext } from "@/components/planning-canvas/nodes/canvas-context";
import { RefCard } from "@/components/planning-canvas/nodes/RefCard";
import { isImageType } from "@/components/planning-canvas/files/file-rules";
import { canEditBoard } from "@/components/planning-canvas/panels/related/related-source";

const PdfPages = lazy(() => import("@/components/planning-canvas/files/PdfPages"));

const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

/** Where a board file is read: the asset content route (the server checks board access). */
export const fileContentPath = (assetId: string) => `/api/assets/${encodeURIComponent(assetId)}/content`;

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function iconFor(mime: string) {
  if (isImageType(mime)) return <FileImage className="size-3.5" />;
  if (mime === "text/csv" || mime.includes("spreadsheet") || mime.includes("excel")) return <FileSpreadsheet className="size-3.5" />;
  if (mime === "application/pdf" || mime.startsWith("text/") || mime.includes("word")) return <FileText className="size-3.5" />;
  return <File className="size-3.5" />;
}

/** A card whose file this reader cannot read: no error, no name. */
function Unavailable() {
  return (
    <RefCard label="File" icon={<File className="size-3.5" />}>
      <p data-testid="planning-canvas-file-unavailable" className="text-sm font-medium text-muted-foreground">
        File not available
      </p>
    </RefCard>
  );
}

/** One request per card: only a refusal or a missing asset hides it; a network fault does not. */
function useReadable(assetId: string, probe: boolean): boolean {
  const [readable, setReadable] = useState(true);
  useEffect(() => {
    if (!probe) return;
    let live = true;
    fetch(fileContentPath(assetId), { method: "HEAD", credentials: "same-origin" })
      .then((res) => {
        if (live && [401, 403, 404].includes(res.status)) setReadable(false);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [assetId, probe]);
  return readable;
}

/** An uploaded file (wave 2 / 13a): images and GIFs preview, anything else is a card. The name is always text. */
export const FileNode = memo(function FileNode({ nodeKey, data }: { nodeKey: string; data: PlanningCanvasFileData }) {
  const canvas = useContext(CanvasRefContext);
  const image = isImageType(data.mime);
  const [imageFailed, setImageFailed] = useState(false);
  const [pdfFailed, setPdfFailed] = useState(false);
  const readable = useReadable(data.assetId, !image);
  if (!readable || imageFailed) return <Unavailable />;
  const src = fileContentPath(data.assetId);

  if (image) {
    return (
      <div className="relative h-full min-w-0 overflow-hidden rounded-xl bg-muted/30">
        <img src={src} alt={data.name} draggable={false} loading="lazy" onError={() => setImageFailed(true)} className="size-full object-contain" />
      </div>
    );
  }

  const editable = canvas ? canEditBoard(canvas.current.activeBoard) : false;
  if (data.mime === "application/pdf" && !pdfFailed) {
    const savePage = (page: number) => canvas?.current.opStore.setNodeData(nodeKey, { ...data, page });
    return (
      <Suspense fallback={<p className="p-3 text-xs text-muted-foreground">Loading…</p>}>
        <PdfPages src={src} name={data.name} page={data.page} onPage={editable ? savePage : undefined} onFail={() => setPdfFailed(true)} />
      </Suspense>
    );
  }
  const askForTable = () => {
    const c = canvas?.current;
    if (!c) return;
    c.setSelectedNodeIds([nodeKey]);
    c.setChatAsk((p) => ({ itemKeys: [nodeKey], seq: (p?.seq ?? 0) + 1 }));
  };
  return (
    <RefCard label="File" icon={iconFor(data.mime)}>
      <p className="min-w-0 truncate text-sm font-medium text-foreground" title={data.name}>
        {data.name}
      </p>
      <p className="text-xs text-muted-foreground">{formatFileSize(data.size)}</p>
      <div className="mt-auto flex min-w-0 flex-wrap items-center gap-2 text-xs">
        <a href={src} target="_blank" rel="noopener noreferrer" onPointerDown={stop} className="inline-flex items-center gap-1 text-foreground underline-offset-2 hover:underline">
          <ExternalLink className="size-3" />
          Open
        </a>
        <a href={src} download={data.name} onPointerDown={stop} className="inline-flex items-center gap-1 text-foreground underline-offset-2 hover:underline">
          <Download className="size-3" />
          Download
        </a>
        {editable ? (
          <button type="button" onPointerDown={stop} onClick={askForTable} className="inline-flex items-center gap-1 text-foreground underline-offset-2 hover:underline">
            <Sparkles className="size-3" />
            Turn into a table or doc
          </button>
        ) : null}
      </div>
    </RefCard>
  );
});
