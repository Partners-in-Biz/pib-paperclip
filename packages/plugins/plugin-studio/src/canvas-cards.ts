/**
 * Studio entity cards (`canvas.cards.resolve` / `.search`) for Studio Library assets,
 * Studio canvases, and Studio video edits. Uses the same per-person access scoping as
 * the Studio pages (restricted members see own work only).
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import {
  actingRestriction,
  registerCanvasCards,
  scopeOfRow,
  type CanvasCardInput,
  type CanvasCardKind,
} from "@partnersinbiz/pib-plugin-kit";
import { getAssetRow, listAssets } from "./assets.js";
import { canvasScope, getCanvas, listCanvases } from "./canvas.js";
import { StudioError } from "./errors.js";
import { STUDIO_ASSET_CARD, STUDIO_CANVAS_CARD, STUDIO_EDIT_CARD } from "./namespace.js";
import { assertOpenToPerson, personFilter } from "./scope.js";
import { getVideoEdit, listVideoEdits, videoEditScope } from "./video-edit/store.js";

function matchesQuery(q: string, parts: Array<string | null | undefined>): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  return parts.some((part) => typeof part === "string" && part.toLowerCase().includes(needle));
}

function assetCard(row: {
  id: string;
  name: string;
  kind: string;
  status: string;
  clientName?: string | null;
  client?: { name?: string | null } | null;
  model?: string | null;
}): CanvasCardInput {
  const clientLabel = row.client?.name ?? row.clientName ?? null;
  const subtitle = [row.kind, clientLabel].filter(Boolean).join(" · ");
  const meta: Array<{ label: string; value: string }> = [];
  if (row.model) meta.push({ label: "Model", value: row.model });
  return {
    id: row.id,
    title: row.name || "Untitled asset",
    subtitle: subtitle || undefined,
    status: row.status,
    meta: meta.length ? meta : undefined,
    href: `/studio?asset=${encodeURIComponent(row.id)}`,
  };
}

function studioCanvasCard(row: {
  id: string;
  title: string;
  cards?: number;
  client?: { name?: string | null } | null;
}): CanvasCardInput {
  const meta: Array<{ label: string; value: string }> = [];
  if (typeof row.cards === "number") meta.push({ label: "Cards", value: String(row.cards) });
  return {
    id: row.id,
    title: row.title || "Untitled canvas",
    subtitle: row.client?.name ?? "Own work",
    meta: meta.length ? meta : undefined,
    href: `/studio-canvas?canvas=${encodeURIComponent(row.id)}`,
  };
}

function videoEditCard(row: {
  id: string;
  title: string;
  client?: { name?: string | null } | null;
}): CanvasCardInput {
  return {
    id: row.id,
    title: row.title || "Untitled edit",
    subtitle: row.client?.name ?? "Own work",
    href: `/studio-editor?edit=${encodeURIComponent(row.id)}`,
  };
}

export function createStudioCardKinds(ctx: PluginContext): CanvasCardKind[] {
  const assetKind: CanvasCardKind = {
    type: STUDIO_ASSET_CARD,
    async resolve(ids, call) {
      const restriction = actingRestriction(call.context.actor);
      const cards: CanvasCardInput[] = [];
      for (const id of ids) {
        try {
          const row = await getAssetRow(ctx, call.companyId, id);
          assertOpenToPerson(scopeOfRow(row), restriction);
          cards.push(assetCard({
            id: row.id,
            name: row.name,
            kind: row.kind,
            status: row.status,
            clientName: row.client_name,
          }));
        } catch (error) {
          if (!(error instanceof StudioError)) throw error;
        }
      }
      return cards;
    },
    async search({ q, limit }, call) {
      const restriction = actingRestriction(call.context.actor);
      const scope = personFilter(undefined, restriction);
      const rows = await listAssets(ctx, call.companyId, { scope, limit: 200 });
      return rows
        .filter((row) => matchesQuery(q, [row.name, row.kind, row.prompt, row.client?.name, row.model]))
        .slice(0, limit)
        .map((row) => assetCard(row));
    },
    related: false,
  };

  const studioCanvasKind: CanvasCardKind = {
    type: STUDIO_CANVAS_CARD,
    async resolve(ids, call) {
      const restriction = actingRestriction(call.context.actor);
      const cards: CanvasCardInput[] = [];
      for (const id of ids) {
        try {
          assertOpenToPerson(await canvasScope(ctx, call.companyId, id), restriction);
          const canvas = await getCanvas(ctx, call.companyId, id);
          cards.push(studioCanvasCard(canvas));
        } catch (error) {
          if (!(error instanceof StudioError)) throw error;
        }
      }
      return cards;
    },
    async search({ q, limit }, call) {
      const restriction = actingRestriction(call.context.actor);
      const rows = await listCanvases(ctx, call.companyId, { limit: 200 }, restriction);
      return rows
        .filter((row) => matchesQuery(q, [row.title, row.client?.name]))
        .slice(0, limit)
        .map((row) => studioCanvasCard(row));
    },
    related: false,
  };

  const videoEditKind: CanvasCardKind = {
    type: STUDIO_EDIT_CARD,
    async resolve(ids, call) {
      const restriction = actingRestriction(call.context.actor);
      const cards: CanvasCardInput[] = [];
      for (const id of ids) {
        try {
          assertOpenToPerson(await videoEditScope(ctx, call.companyId, id), restriction);
          const edit = await getVideoEdit(ctx, call.companyId, id);
          cards.push(videoEditCard(edit));
        } catch (error) {
          if (!(error instanceof StudioError)) throw error;
        }
      }
      return cards;
    },
    async search({ q, limit }, call) {
      const restriction = actingRestriction(call.context.actor);
      const rows = await listVideoEdits(ctx, call.companyId, { limit: 200 }, restriction);
      return rows
        .filter((row) => matchesQuery(q, [row.title, row.client?.name]))
        .slice(0, limit)
        .map((row) => videoEditCard(row));
    },
    related: false,
  };

  return [assetKind, studioCanvasKind, videoEditKind];
}

export function registerStudioCanvasCards(
  ctx: PluginContext,
  register: Parameters<typeof registerCanvasCards>[0]["register"],
): void {
  registerCanvasCards({ register, kinds: createStudioCardKinds(ctx) });
}
