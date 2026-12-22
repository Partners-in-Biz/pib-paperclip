/**
 * The Books cards of a planning-canvas embed node: `{ plugin, type: "card-book" | "card-series" | "card-niche" | "card-pen-name", assetId: <record id> }`.
 * The shared EntityCanvasCard draws each one (text only); the cards of one board share one batcher so they go out as one `resolve` call.
 */
import { useHostNavigation, type PluginCanvasNodeProps } from "@paperclipai/plugin-sdk/ui";
import { EntityCanvasCard, createCardBatcher, type CardBatcher, type CardsResolve } from "@partnersinbiz/pib-plugin-ui";
import { useBooksAction } from "./actions.js";

const boards = new Map<string, { batcher: CardBatcher; resolve: CardsResolve }>();

/** One batcher per open board; a reload of the page builds a new one. */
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

function BooksCanvasCard({ props, type, kindLabel }: { props: PluginCanvasNodeProps; type: string; kindLabel: string }) {
  const { linkProps } = useHostNavigation();
  const resolve = useBooksAction("canvas.cards.resolve") as CardsResolve;
  const batcher = batcherFor(props.boardId ?? props.context?.companyId ?? "board", resolve);
  if (!props.assetId) return null;
  return <EntityCanvasCard linkProps={linkProps} batcher={batcher} type={type} id={props.assetId} kindLabel={kindLabel} />;
}

export const BookCanvasCard = (props: PluginCanvasNodeProps) => <BooksCanvasCard props={props} type="card-book" kindLabel="book" />;
export const SeriesCanvasCard = (props: PluginCanvasNodeProps) => <BooksCanvasCard props={props} type="card-series" kindLabel="series" />;
export const NicheCanvasCard = (props: PluginCanvasNodeProps) => <BooksCanvasCard props={props} type="card-niche" kindLabel="niche" />;
export const PenNameCanvasCard = (props: PluginCanvasNodeProps) => <BooksCanvasCard props={props} type="card-pen-name" kindLabel="pen name" />;
