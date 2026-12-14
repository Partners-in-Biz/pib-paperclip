import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

type PdfDoc = {
  numPages: number;
  getPage: (n: number) => Promise<{
    getViewport: (o: { scale: number }) => { width: number; height: number };
    render: (o: { canvasContext: CanvasRenderingContext2D; viewport: unknown }) => { promise: Promise<unknown>; cancel: () => void };
  }>;
  destroy: () => Promise<void> | void;
};

/**
 * A page-by-page PDF preview (wave 2 / 13b). pdf.js is loaded here, in a lazy chunk, with its
 * worker served from our bundle and script evaluation off (CVE-2024-4367). Any failure, such as a
 * malformed or encrypted file, calls `onFail` so the caller shows the file card instead.
 * `onPage` is set for editors only: it saves the page; viewers browse without saving.
 */
export default function PdfPages({ src, name, page, onPage, onFail }: { src: string; name: string; page?: number; onPage?: (page: number) => void; onFail: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState<PdfDoc | null>(null);
  const [current, setCurrent] = useState(Math.max(1, page ?? 1));
  const failRef = useRef(onFail);
  failRef.current = onFail;

  // A saved page change (an editor elsewhere) moves a viewer too.
  useEffect(() => {
    if (page) setCurrent(page);
  }, [page]);

  useEffect(() => {
    let live = true;
    let loaded: PdfDoc | null = null;
    (async () => {
      const pdfjs = await import("pdfjs-dist");
      pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
      const task = pdfjs.getDocument({ url: src, isEvalSupported: false, withCredentials: true } as never);
      const pdf = (await task.promise) as unknown as PdfDoc;
      if (!live) return void pdf.destroy();
      loaded = pdf;
      setDoc(pdf);
    })().catch(() => live && failRef.current());
    return () => {
      live = false;
      void loaded?.destroy();
    };
  }, [src]);

  const total = doc?.numPages ?? 0;
  const shown = total ? Math.min(Math.max(1, current), total) : current;

  useEffect(() => {
    if (!doc || !canvas.current) return;
    let live = true;
    let task: { promise: Promise<unknown>; cancel: () => void } | null = null;
    (async () => {
      const p = await doc.getPage(shown);
      const el = canvas.current;
      const ctx = el?.getContext("2d");
      if (!live || !el || !ctx) return;
      const base = p.getViewport({ scale: 1 });
      const width = box.current?.clientWidth || base.width;
      const viewport = p.getViewport({ scale: Math.max(0.1, width / base.width) });
      el.width = Math.floor(viewport.width);
      el.height = Math.floor(viewport.height);
      task = p.render({ canvasContext: ctx, viewport });
      await task.promise;
    })().catch((e: { name?: string }) => {
      if (live && e?.name !== "RenderingCancelledException") failRef.current();
    });
    return () => {
      live = false;
      task?.cancel();
    };
  }, [doc, shown]);

  const go = (n: number) => {
    const next = Math.min(Math.max(1, n), total || n);
    if (next === shown) return;
    setCurrent(next);
    onPage?.(next);
  };
  const btn = "inline-flex size-6 items-center justify-center rounded-md text-foreground hover:bg-muted disabled:opacity-40";

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden rounded-xl bg-muted/30" data-testid="planning-canvas-pdf">
      <div ref={box} className="min-h-0 flex-1 overflow-auto" onPointerDown={stop} data-canvas-scroll="">
        <canvas ref={canvas} role="img" aria-label={`${name}, page ${shown}`} className="block max-w-full" />
      </div>
      <div className="flex shrink-0 items-center justify-center gap-2 border-t border-border py-1 text-xs text-muted-foreground" onPointerDown={stop}>
        <button type="button" aria-label="Previous page" disabled={shown <= 1} onClick={() => go(shown - 1)} className={btn}>
          <ChevronLeft className="size-3.5" />
        </button>
        <span data-testid="planning-canvas-pdf-page">{total ? `${shown} / ${total}` : "…"}</span>
        <button type="button" aria-label="Next page" disabled={!total || shown >= total} onClick={() => go(shown + 1)} className={btn}>
          <ChevronRight className="size-3.5" />
        </button>
      </div>
    </div>
  );
}
