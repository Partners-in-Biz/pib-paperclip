import { memo, useState } from "react";
import { FileText, Maximize2 } from "lucide-react";
import { PLANNING_CANVAS_LIMITS, type PlanningCanvasMarkdownData } from "@paperclipai/shared";
import { MarkdownBody } from "@/components/MarkdownBody";
import { useLatestCanvas } from "@/components/planning-canvas/nodes/canvas-context";
import { RefCard } from "@/components/planning-canvas/nodes/RefCard";
import { DocView } from "@/components/planning-canvas/nodes/markdown/DocView";
import { canEditBoard } from "@/components/planning-canvas/panels/related/related-source";

const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

/**
 * A markdown node. The text is untrusted (an agent or another person wrote it), so it only ever
 * goes through `MarkdownBody`: raw HTML is not rendered, unsafe link schemes are dropped and
 * Mermaid runs lazily with `securityLevel: "strict"`. Double-click edits the source.
 */
export const MarkdownNode = memo(function MarkdownNode({ nodeKey, data, title }: { nodeKey: string; data: PlanningCanvasMarkdownData; title: string }) {
  const latest = useLatestCanvas();
  const [editing, setEditing] = useState(false);
  const [full, setFull] = useState(false);
  const editable = canEditBoard(latest.current.activeBoard);
  const setMarkdown = (markdown: string) => latest.current.opStore.setNodeData(nodeKey, { markdown });

  return (
    <div className="relative size-full">
    <RefCard label={title || "Markdown"} icon={<FileText className="size-3.5" />}>
      <div
        className="min-h-0 flex-1 overflow-auto text-sm"
        onPointerDown={editing ? stop : undefined}
        data-canvas-scroll=""
        onDoubleClick={(e) => {
          stop(e);
          if (editable) setEditing(true);
        }}
      >
        {editing ? (
          <textarea
            autoFocus
            aria-label="Markdown source"
            className="h-full w-full resize-none bg-transparent font-mono text-xs text-foreground outline-none"
            value={data.markdown}
            maxLength={PLANNING_CANVAS_LIMITS.markdownMaxLength}
            onChange={(e) => setMarkdown(e.target.value)}
            onBlur={() => setEditing(false)}
          />
        ) : data.markdown.trim() ? (
          <MarkdownBody mediaMode="render">{data.markdown}</MarkdownBody>
        ) : (
          <p className="text-xs text-muted-foreground">{editable ? "Double-click to write markdown." : "Empty."}</p>
        )}
      </div>
    </RefCard>
      <button
        type="button"
        aria-label="Open full page"
        title="Open full page"
        data-testid="canvas-doc-open"
        onPointerDown={stop}
        onDoubleClick={stop}
        onClick={() => setFull(true)}
        className="absolute top-2 right-2 flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground max-md:size-11"
      >
        <Maximize2 className="size-3.5" />
      </button>
      {full ? <DocView title={title} markdown={data.markdown} editable={editable} onChange={setMarkdown} onClose={() => setFull(false)} /> : null}
    </div>
  );
});
