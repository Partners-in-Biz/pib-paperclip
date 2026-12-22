import { useHostNavigation, type PluginCanvasNodeProps } from "@paperclipai/plugin-sdk/ui";
import { EntityCanvasCard, createCardBatcher, type CardBatcher, type CardsResolve } from "@partnersinbiz/pib-plugin-ui";
import { useStudioAction } from "./action.js";
import { STUDIO_ASSET_CARD, STUDIO_CANVAS_CARD, STUDIO_EDIT_CARD } from "../plugin-key.js";

const boards = new Map<string, { batcher: CardBatcher; resolve: CardsResolve }>();

function batcherFor(boardId: string, resolve: CardsResolve): CardBatcher {
  let entry = boards.get(boardId);
  if (!entry) {
    const created = { resolve, batcher: null as unknown as CardBatcher };
    created.batcher = createCardBatcher((params) => created.resolve(params));
    boards.set(boardId, (entry = created));
  }
  entry.resolve = resolve;
  return entry.batcher;
}

function StudioEntityCard(props: PluginCanvasNodeProps, type: string, kindLabel: string) {
  const { linkProps } = useHostNavigation();
  const resolve = useStudioAction("canvas.cards.resolve") as CardsResolve;
  const batcher = batcherFor(props.boardId ?? props.context?.companyId ?? "board", resolve);
  if (!props.assetId) return null;
  return <EntityCanvasCard linkProps={linkProps} batcher={batcher} type={type} id={props.assetId} kindLabel={kindLabel} />;
}

export function StudioAssetCard(props: PluginCanvasNodeProps) {
  return StudioEntityCard(props, STUDIO_ASSET_CARD, "Studio asset");
}

export function StudioBoardCard(props: PluginCanvasNodeProps) {
  return StudioEntityCard(props, STUDIO_CANVAS_CARD, "Studio canvas");
}

export function StudioVideoEditCard(props: PluginCanvasNodeProps) {
  return StudioEntityCard(props, STUDIO_EDIT_CARD, "Video edit");
}
