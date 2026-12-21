import { useState } from "react";
import { Copy, Vote } from "lucide-react";
import { Button } from "@/components/ui/button";
import { createCanvasId } from "@/lib/planning-canvas-helpers";
import { isEngageOff } from "@/api/planning-canvas-engage";
import { startPollSession } from "@/components/planning-canvas/nodes/PollNode";
import { useEngageBoard } from "@/components/planning-canvas/panels/engage/engage-hooks";
import { canEditBoard } from "@/components/planning-canvas/panels/related/related-source";
import { buildVariant, variantBase, variantGroup } from "@/components/planning-canvas/panels/wireframe/variants";
import type { CanvasNode } from "@paperclipai/shared";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";

/**
 * Under one selected frame, for editors: "Make variant" copies the frame and its parts to the right;
 * "Vote on variants" starts a vote over the variant frames (hidden when engage is switched off, or with fewer than two).
 */
export function VariantBar({ c }: { c: CanvasController }) {
  // The gate runs no hook, so a board with no frame selected makes no engage request.
  const frame = c.selectedNodeIds.length === 1 ? c.nodeById.get(c.selectedNodeIds[0]!) : undefined;
  if (!frame || frame.kind !== "frame" || c.editingNodeId || !canEditBoard(c.activeBoard)) return null;
  return <VariantBarInner c={c} frame={frame} />;
}

function VariantBarInner({ c, frame }: { c: CanvasController; frame: CanvasNode }) {
  const { off } = useEngageBoard(c.selectedCompanyId, c.activeBoard?.id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const group = variantGroup(frame, c.nodes);
  const make = () => {
    const { copies, frameId } = buildVariant(frame, c.nodes, c.nextZIndex, createCanvasId);
    c.commitCanvasChange([...c.nodes, ...copies], c.connectors);
    c.setSelectedNodeIds([frameId]);
  };
  const vote = async () => {
    setBusy(true);
    setError(null);
    const right = Math.max(...group.map((n) => n.x + n.width));
    const key = createCanvasId("poll");
    const data = { mode: "vote" as const, question: `Which variant of ${variantBase(frame.title) || "this frame"}?`, optionKeys: group.map((n) => n.id) };
    c.opStore.addItem(key, { kind: "poll", data, x: right + 48, y: frame.y, width: 320, height: 300, zIndex: c.nextZIndex, color: "slate", title: "", content: "" });
    try {
      await startPollSession(c, key, data, { anonymous: false });
    } catch (err) {
      setError(isEngageOff(err) ? "Polls are switched off." : "Could not start the vote. The poll card was added; open it to try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="pointer-events-auto absolute flex flex-col items-start gap-1" style={{ left: frame.x, top: frame.y - 40, zIndex: 1_000 }} onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()} data-testid="variant-bar">
      <div className="flex flex-wrap items-center gap-1 rounded-full border border-border bg-popover px-1.5 py-1 shadow-md">
        <Button type="button" size="xs" variant="ghost" onClick={make}><Copy className="size-3" /> Make variant</Button>
        {!off && group.length >= 2 ? <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={() => void vote()}><Vote className="size-3" /> Vote on variants</Button> : null}
      </div>
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}
