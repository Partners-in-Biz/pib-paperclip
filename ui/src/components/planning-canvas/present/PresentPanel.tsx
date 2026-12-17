import { useMemo } from "react";
import { getNodesInsideFrame } from "@/lib/planning-canvas-helpers";
import { NodesLayer } from "@/components/planning-canvas/nodes/NodeView";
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
      renderFrame={(frame, box) => {
        const scale = box.width > 0 && box.height > 0 ? Math.min(box.width / frame.width, box.height / frame.height) * 0.95 : 1;
        const inside = getNodesInsideFrame(frame, nodes);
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
          </div>
        );
      }}
    />
  );
}
