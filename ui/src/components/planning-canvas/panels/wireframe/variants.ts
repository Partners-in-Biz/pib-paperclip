import type { CanvasNode } from "@paperclipai/shared";

/** Wireframe variants (PAR-21346; plan PAR-14257 D 11): a copy of a frame and its parts, placed to its right. */

const GAP = 48;
const SUFFIX = /\s-\sVariant\s([B-Z])$/;

/** The frame's title without a "- Variant X" tail. */
export const variantBase = (title: string) => title.replace(SUFFIX, "").trim();

/** The original frame plus every "<base> - Variant X" frame, in left-to-right order. */
export function variantGroup(frame: CanvasNode, nodes: CanvasNode[]): CanvasNode[] {
  const base = variantBase(frame.title);
  return nodes
    .filter((n) => n.kind === "frame" && variantBase(n.title) === base && (n.title.trim() === base || SUFFIX.test(n.title)))
    .sort((a, b) => a.x - b.x);
}

/** The next free letter after A (the original): B, C, D ... */
export function nextVariantLetter(group: CanvasNode[]): string {
  const used = new Set(group.map((n) => SUFFIX.exec(n.title)?.[1]).filter(Boolean));
  for (let code = 66; code <= 90; code++) if (!used.has(String.fromCharCode(code))) return String.fromCharCode(code);
  return "Z";
}

/** Non-frame nodes whose centre lies inside the frame. */
export function frameParts(frame: CanvasNode, nodes: CanvasNode[]): CanvasNode[] {
  return nodes.filter((n) => {
    if (n.id === frame.id || n.kind === "frame") return false;
    const cx = n.x + n.width / 2;
    const cy = n.y + n.height / 2;
    return cx >= frame.x && cx <= frame.x + frame.width && cy >= frame.y && cy <= frame.y + frame.height;
  });
}

const overlaps = (a: CanvasNode, b: { x: number; y: number; width: number; height: number }) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** How far right the copy goes: one frame width plus a gap, then further until it touches no other node. */
export function variantOffset(frame: CanvasNode, nodes: CanvasNode[]): number {
  const own = new Set([frame.id, ...frameParts(frame, nodes).map((n) => n.id)]);
  const others = nodes.filter((n) => !own.has(n.id));
  let dx = frame.width + GAP;
  while (others.some((n) => overlaps(n, { x: frame.x + dx, y: frame.y, width: frame.width, height: frame.height }))) dx += GAP;
  return dx;
}

/** The copies (frame first), ready to append to the board's nodes. `newId` makes each key. */
export function buildVariant(frame: CanvasNode, nodes: CanvasNode[], nextZ: number, newId: (kind: CanvasNode["kind"]) => string): { copies: CanvasNode[]; frameId: string } {
  const dx = variantOffset(frame, nodes);
  const letter = nextVariantLetter(variantGroup(frame, nodes));
  const frameId = newId("frame");
  const copies: CanvasNode[] = [{ ...frame, id: frameId, x: frame.x + dx, title: `${variantBase(frame.title) || "Frame"} - Variant ${letter}`, slideOrder: undefined } as CanvasNode];
  frameParts(frame, nodes).forEach((n, i) => copies.push({ ...n, id: newId(n.kind), x: n.x + dx, zIndex: nextZ + i }));
  return { copies, frameId };
}
