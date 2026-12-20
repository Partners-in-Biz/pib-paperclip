import type { CanvasNode } from "@paperclipai/shared";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";
import type { PlaceRelatedNode } from "@/components/planning-canvas/state/placeRelated";

/** What "Related" asks about: a plugin record (embed card) or a core issue (its subtasks). */
export type RelatedSource =
  | { kind: "embed"; key: string; plugin: string; type: string; assetId: string }
  | { kind: "issue"; key: string; issueId: string };

/**
 * Edit access may write; comment and view read. The viewer's own access (edit, admin) wins when the board read has it:
 * an owner of a board shared at comment level is admin. Without it, a personal board is its owner's, so edit.
 */
export function canEditBoard(board: CanvasController["activeBoard"]): boolean {
  if (!board) return false;
  if (board.access) return board.access === "edit" || board.access === "admin";
  const level = board.scope && board.scope !== "personal" ? (board.memberAccess ?? "view") : "edit";
  return level === "edit";
}

type OpStoreMeta = Pick<CanvasController["opStore"], "typedMeta" | "linkMeta">;

/** The source a node offers "Related" for, or null (any other node kind, or a card with no record id). */
export function relatedSourceOf(node: CanvasNode | null | undefined, store: OpStoreMeta): RelatedSource | null {
  if (!node) return null;
  // The page's legacy node maps every typed or ref card to a "note" (planningCanvasItemsToLegacyBlob); only the store
  // knows the real kind, so read it from typedMeta (embed) and linkMeta (ref cards).
  const meta = store.typedMeta.get(node.id);
  if (meta?.kind === "embed") {
    if (!meta.data.assetId) return null;
    return { kind: "embed", key: node.id, plugin: meta.data.plugin, type: meta.data.type, assetId: meta.data.assetId };
  }
  const link = store.linkMeta.get(node.id);
  if (link?.refKind === "issue" && link.refId) return { kind: "issue", key: node.id, issueId: link.refId };
  return null;
}

/** Every board node in the shape `placeRelated` reads. */
export function placementNodes(nodes: readonly CanvasNode[], store: OpStoreMeta): PlaceRelatedNode[] {
  return nodes.map((n) => {
    const typed = store.typedMeta.get(n.id);
    const link = store.linkMeta.get(n.id);
    const refId = link?.refId;
    return {
      key: n.id,
      // Real kind from the store (the legacy node says "note"), so duplicate checks match.
      kind: typed?.kind ?? link?.refKind ?? n.kind,
      x: n.x,
      y: n.y,
      width: n.width,
      height: n.height,
      ref: refId ? { id: refId } : null,
      data: typed?.kind === "embed" ? typed.data : undefined,
    };
  });
}
