import { Link2 } from "lucide-react";
import { useLatestCanvas } from "@/components/planning-canvas/nodes/canvas-context";

/**
 * "Made from N" on a card and "Made into" on a sticky (PAR-14257 D 16). Clicking jumps to the
 * linked nodes on this board and selects them. It reads the links already on the stickies.
 */
export function MadeFromButton({ keys, label }: { keys: string[]; label: "from" | "into" }) {
  const latest = useLatestCanvas();
  if (keys.length === 0) return null;
  const text = label === "from" ? `Made from ${keys.length}` : "Made into";
  const jump = () => {
    const c = latest.current;
    const found = c.nodes.filter((n) => keys.includes(n.id));
    if (found.length === 0) return;
    c.focusNodeOnBoard(found[0]!);
    c.setSelectedNodeIds(found.map((n) => n.id));
  };
  return (
    <button
      type="button"
      title={label === "from" ? "Jump to the stickies this was made from" : "Jump to the card this was made into"}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        jump();
      }}
      className="pointer-events-auto inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 text-xs font-medium text-foreground shadow-xs hover:underline"
    >
      <Link2 className="size-3 shrink-0" />
      <span className="truncate">{text}</span>
    </button>
  );
}
