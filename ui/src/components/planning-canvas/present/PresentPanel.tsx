import { useMemo } from "react";
import { getNodesInsideFrame } from "@/lib/planning-canvas-helpers";
import { NodesLayer, frameTitleOf } from "@/components/planning-canvas/nodes/NodeView";
import { orderFrames } from "@/components/planning-canvas/present/frame-order";
import { PresentMode } from "@/components/planning-canvas/present/PresentMode";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";

/** Wires present mode to the board: frames in slide order, each drawn read-only and scaled to fit. */
export function PresentPanel({ c }: { c: CanvasController }) {
  const { presentOpen, setPresentOpen, nodes, opStore, notesById } = c;
  const frames = useMemo(() => (presentOpen ? orderFrames(nodes, opStore.slideOrders) : []), [presentOpen, nodes, opStore.slideOrders]);
  if (!presentOpen) return null;
  return (
    <PresentMode
      frames={frames}
      onExit={() => setPresentOpen(false)}
      renderFrame={(frame, box, goToFrame) => {
        const scale = box.width > 0 && box.height > 0 ? Math.min(box.width / frame.width, box.height / frame.height) * 0.95 : 1;
        const inside = getNodesInsideFrame(frame, nodes);
        // Above every node, so the link button gets the click, not the node under it.
        const top = Math.max(0, ...inside.map((n) => n.zIndex)) + 1;
        const shown = [frame, ...inside].map((n) => ({ ...n, x: n.x - frame.x, y: n.y - frame.y }));
        return (
          <div
            className="pointer-events-none absolute left-1/2 top-1/2 origin-center"
            style={{ width: frame.width, height: frame.height, transform: `translate(-50%, -50%) scale(${scale})` }}
          >
            <NodesLayer
              nodes={shown}
              allNodes={nodes}
              selectedNodeIds={[]}
              editingNodeId={null}
              connectFromId={null}
              notesById={notesById}
              linkMeta={opStore.linkMeta}
              typedMeta={opStore.typedMeta}
              lowDetail={false}
            />
            {inside.map((n) => {
              const key = opStore.linkMeta.get(n.id)?.frameKey;
              if (!key) return null;
              const title = frameTitleOf(key, frames);
              return (
                <button
                  key={n.id}
                  type="button"
                  data-testid="present-frame-link"
                  data-missing={title === null ? "" : undefined}
                  aria-label={title === null ? "Linked frame is missing" : `Go to frame ${title || "Untitled frame"}`}
                  className="pointer-events-auto absolute cursor-pointer bg-transparent focus-visible:outline-2 focus-visible:outline-ring"
                  style={{ left: n.x - frame.x, top: n.y - frame.y, width: n.width, height: n.height, zIndex: top }}
                  onClick={() => {
                    if (title !== null) goToFrame(key);
                  }}
                />
              );
            })}
          </div>
        );
      }}
    />
  );
}
