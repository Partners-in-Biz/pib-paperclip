import { z } from "zod";
import { centreInsideFrame, getNodesInsideFrame } from "./planning-canvas-frame.js";
import {
  PLANNING_CANVAS_SCOPES,
  isKnownPlanningCanvasNodeKind,
  type PlanningCanvasItemInput,
  type PlanningCanvasItemType,
  type PlanningCanvasScope,
} from "./types/planning-canvas.js";
import { planningCanvasItemInputSchema, planningCanvasItemKeySchema } from "./validators/planning-canvas.js";

/**
 * Planning Canvas templates (PAR-14257 plan D 7a, C; PAR-19772). A template is
 * a stripped snapshot of a board or of one frame, stored in
 * the `items` column of the templates table. Not to be confused with the UI starters
 * (`CANVAS_BOARD_TEMPLATES`) or Studio's canvas templates.
 */

export const PLANNING_CANVAS_TEMPLATE_SCOPES = ["personal", "company"] as const;
export type PlanningCanvasTemplateScope = (typeof PLANNING_CANVAS_TEMPLATE_SCOPES)[number];

/** 422 code: a company template cannot come from a project board (client text cannot be stripped reliably). */
export const PLANNING_CANVAS_TEMPLATE_PROJECT_BOARD_CODE = "canvas_template_project_board";

export const PLANNING_CANVAS_TEMPLATE_LIMITS = {
  nameMaxLength: 160,
  descriptionMaxLength: 1000,
  tagsMax: 20,
  tagMaxLength: 40,
  /** JSON size of a template's items: a template is read whole, so it stays well under a board's worst case. */
  itemsMaxBytes: 10 * 1024 * 1024,
} as const;

const TL = PLANNING_CANVAS_TEMPLATE_LIMITS;

export interface PlanningCanvasTemplateSummary {
  id: string;
  companyId: string;
  scope: PlanningCanvasTemplateScope;
  ownerUserId: string;
  name: string;
  description: string;
  tags: string[];
  sourceScope: PlanningCanvasScope;
  itemCount: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface PlanningCanvasTemplate extends PlanningCanvasTemplateSummary {
  items: PlanningCanvasItemInput[];
}

const tagsSchema = z.array(z.string().trim().min(1).max(TL.tagMaxLength)).max(TL.tagsMax);

/** Body of `POST .../planning-canvases/:boardId/templates`: save the board, or one frame of it, as a template. */
export const createPlanningCanvasTemplateSchema = z.strictObject({
  scope: z.enum(PLANNING_CANVAS_TEMPLATE_SCOPES),
  name: z.string().trim().min(1).max(TL.nameMaxLength),
  description: z.string().max(TL.descriptionMaxLength).optional().default(""),
  tags: tagsSchema.optional().default([]),
  /** Save only this frame and the nodes whose centre lies inside it. */
  frameKey: planningCanvasItemKeySchema.optional(),
});
export type CreatePlanningCanvasTemplate = z.infer<typeof createPlanningCanvasTemplateSchema>;

/** Body of `PATCH .../planning-canvases/templates/:templateId`. The items never change. */
export const updatePlanningCanvasTemplateSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(TL.nameMaxLength).optional(),
    description: z.string().max(TL.descriptionMaxLength).optional(),
    tags: tagsSchema.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: "Nothing to update" });
export type UpdatePlanningCanvasTemplate = z.infer<typeof updatePlanningCanvasTemplateSchema>;

/** Body of `POST .../planning-canvases/from-template`. */
export const planningCanvasFromTemplateSchema = z.strictObject({
  templateId: z.string().uuid(),
  /** Per caller: a second call with the same key returns the same board and creates nothing. */
  idempotencyKey: z.string().min(1).max(200),
  /** Board title; the template's name when left out. */
  title: z.string().trim().min(1).max(160).optional(),
});
export type PlanningCanvasFromTemplate = z.infer<typeof planningCanvasFromTemplateSchema>;

export const planningCanvasTemplateListQuerySchema = z.strictObject({
  scope: z.enum(PLANNING_CANVAS_TEMPLATE_SCOPES).optional(),
});

export function isPlanningCanvasTemplateSourceScope(value: unknown): value is PlanningCanvasScope {
  return typeof value === "string" && (PLANNING_CANVAS_SCOPES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Snapshot builder
// ---------------------------------------------------------------------------

/** One stored item as the builder reads it: a board row, or an item of a stored template. */
export interface PlanningCanvasTemplateSourceItem {
  itemKey: string;
  itemType: PlanningCanvasItemType | string;
  data: unknown;
}

export class PlanningCanvasTemplateFrameNotFoundError extends Error {
  constructor(readonly frameKey: string) {
    super(`Frame ${frameKey} not found on the board`);
    this.name = "PlanningCanvasTemplateFrameNotFoundError";
  }
}

type Fields = Record<string, unknown>;

/** Node fields a template keeps. Everything else (`ref`, `links`, `noteId`, `legacyId`, unknown keys) is dropped. */
const NODE_FIELDS = ["kind", "x", "y", "width", "height", "zIndex", "color", "title", "content", "shape", "data", "slideOrder"] as const;
const CONNECTOR_FIELDS = ["fromKey", "toKey", "label", "color", "dashed", "startEnd", "endEnd"] as const;
const STROKE_FIELDS = ["points", "color", "width", "highlighter"] as const;
const GEOMETRY = ["x", "y", "width", "height", "zIndex", "color"] as const;
/** Kinds whose `ref` points at a host entity: they become a text card. */
const ENTITY_KINDS = new Set(["issue", "agent", "project", "goal"]);
/** Issue query filter fields that hold host ids. */
const QUERY_ID_FILTERS = ["projectId", "goalId", "assigneeAgentId", "parentId"];

function record(value: unknown): Fields | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : undefined;
}

function pick(from: Fields, keys: readonly string[]) {
  const out: Fields = {};
  for (const key of keys) if (from[key] !== undefined) out[key] = from[key];
  return out;
}

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function label(kind: string) {
  return kind ? kind.charAt(0).toUpperCase() + kind.slice(1) : "Card";
}

/** The same place and color, as a text card with this title. */
function asText(node: Fields, title: string): Fields {
  return { ...pick(node, GEOMETRY), kind: "text", title: title.slice(0, 300), content: "" };
}

/** The smallest valid issue query: no host ids in the filter (status and limit are kept). */
function bareIssueQuery(source: Fields | undefined): Fields | undefined {
  if (!source) return undefined;
  if (source.kind !== "issues") return source;
  const filter = record(source.filter) ?? {};
  const kept: Fields = {};
  for (const [name, value] of Object.entries(filter)) if (!QUERY_ID_FILTERS.includes(name)) kept[name] = value;
  return { kind: "issues", filter: kept, limit: source.limit };
}

/**
 * Strips one node as plan document `quinn-fixes-7a-server` says, per kind.
 * `tableKeys` maps an old table key to its new key (tables in the snapshot only).
 */
function stripNode(raw: Fields, tableKeys: Map<string, string>): Fields {
  const node = pick(raw, NODE_FIELDS);
  const kind = typeof node.kind === "string" ? node.kind : "";
  const data = record(node.data);
  if (!isKnownPlanningCanvasNodeKind(kind)) return asText(node, text(node.title) || label(kind));
  if (ENTITY_KINDS.has(kind)) return asText(node, text(node.title) || label(kind));
  switch (kind) {
    case "file":
      return asText(node, text(data?.name) || text(node.title) || "File");
    case "embed":
      return asText(node, text(node.title) || text(data?.type) || "Embed");
    case "kanban":
    case "timeline":
      return data ? { ...node, data: { ...data, source: bareIssueQuery(record(data.source)) } } : node;
    case "flow":
      if (data) {
        const { agentId: _agentId, ...rest } = data;
        return { ...node, data: rest };
      }
      return node;
    case "poll":
      if (data) {
        const { sessionId: _sessionId, ...rest } = data;
        return { ...node, data: rest };
      }
      return node;
    case "timer":
      if (data) {
        const { startedAt: _startedAt, pausedRemainingSec: _paused, ...rest } = data;
        return { ...node, data: rest };
      }
      return node;
    case "table":
      if (data && (data.source !== undefined || data.query !== undefined)) {
        const { source: _source, query, ...rest } = data;
        const next: Fields = { ...rest, rows: [] };
        if (query !== undefined) next.query = bareIssueQuery(record(query));
        return { ...node, data: next };
      }
      return node;
    case "weblink":
      if (data) {
        const { preview: _preview, ...rest } = data;
        return { ...node, data: rest };
      }
      return node;
    case "chart": {
      const tableKey = typeof data?.tableKey === "string" ? tableKeys.get(data.tableKey) : undefined;
      if (!data || !tableKey) return asText(node, text(data?.title) || text(node.title) || "Chart");
      return { ...node, data: { ...data, tableKey } };
    }
    default:
      return node;
  }
}

function valid(item: Fields): PlanningCanvasItemInput | null {
  const parsed = planningCanvasItemInputSchema.safeParse(item);
  return parsed.success ? (parsed.data as PlanningCanvasItemInput) : null;
}

function strokeBox(points: unknown) {
  const list = Array.isArray(points) ? (points as Array<{ x?: unknown; y?: unknown }>) : [];
  const xs = list.map((p) => Number(p?.x)).filter(Number.isFinite);
  const ys = list.map((p) => Number(p?.y)).filter(Number.isFinite);
  if (xs.length === 0 || ys.length === 0) return null;
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/**
 * Builds a template's items from a board's live items (or from a stored
 * template, when a board is created from it). Every item gets a new key from
 * `newKey`; connectors and `chart.tableKey` follow the new keys, and a
 * connector or chart whose other end is not in the snapshot is dropped (the
 * chart becomes a text card). Host pointers, connector data, link previews,
 * asset ids and entity refs are stripped per kind. Every result passes
 * `planningCanvasItemInputSchema`; a node that still fails becomes a text
 * card, and anything else that fails is dropped. Comments, chat, grants and
 * shares are not items, so they are never copied.
 *
 * With `frameKey`: the frame, the nodes whose centre lies inside it
 * (`getNodesInsideFrame`), strokes whose box centre lies inside it, and the
 * connectors between those nodes.
 */
export function planningCanvasTemplateSnapshot(
  source: readonly PlanningCanvasTemplateSourceItem[],
  options: { newKey: () => string; frameKey?: string },
): PlanningCanvasItemInput[] {
  let rows = source.filter((row) => record(row.data));
  if (options.frameKey !== undefined) {
    const geometry = (row: PlanningCanvasTemplateSourceItem) => {
      const data = row.data as Fields;
      return { id: row.itemKey, kind: String(data.kind ?? ""), x: Number(data.x), y: Number(data.y), width: Number(data.width), height: Number(data.height) };
    };
    const nodes = rows.filter((row) => row.itemType === "node").map(geometry);
    const frame = nodes.find((node) => node.id === options.frameKey && node.kind === "frame");
    if (!frame) throw new PlanningCanvasTemplateFrameNotFoundError(options.frameKey);
    const inside = new Set([frame.id, ...getNodesInsideFrame(frame, nodes).map((node) => node.id)]);
    rows = rows.filter((row) => {
      if (row.itemType === "node") return inside.has(row.itemKey);
      if (row.itemType === "stroke") {
        const box = strokeBox((row.data as Fields).points);
        return box !== null && centreInsideFrame(frame, box);
      }
      return row.itemType === "connector";
    });
  }

  const keys = new Map<string, string>();
  for (const row of rows) if (row.itemType === "node" || row.itemType === "stroke") keys.set(row.itemKey, options.newKey());
  const tableKeys = new Map(
    rows
      .filter((row) => row.itemType === "node" && (row.data as Fields).kind === "table")
      .map((row) => [row.itemKey, keys.get(row.itemKey)!] as const),
  );

  const frameKeys = new Map(
    rows
      .filter((row) => row.itemType === "node" && (row.data as Fields).kind === "frame")
      .map((row) => [row.itemKey, keys.get(row.itemKey)!] as const),
  );

  const out: PlanningCanvasItemInput[] = [];
  for (const row of rows) {
    const data = row.data as Fields;
    if (row.itemType === "node") {
      const key = keys.get(row.itemKey)!;
      const stripped = stripNode(data, tableKeys);
      // A frame link survives only when its frame is in the snapshot (PAR-21336); issue links are host ids and stay dropped.
      const frameLink = (Array.isArray(data.links) ? data.links : []).find(
        (link) => record(link)?.type === "frame" && frameKeys.has(String(record(link)?.frameKey)),
      );
      if (frameLink && stripped.kind === data.kind) {
        stripped.links = [{ type: "frame", frameKey: frameKeys.get(String(record(frameLink)?.frameKey))! }];
      }
      const item = valid({ itemType: "node", key, ...stripped }) ?? valid({ itemType: "node", key, ...asText(data, text(data.title) || label(text(data.kind))) });
      if (item) out.push(item);
    } else if (row.itemType === "connector") {
      const fromKey = keys.get(String(data.fromKey));
      const toKey = keys.get(String(data.toKey));
      if (!fromKey || !toKey) continue;
      const item = valid({ itemType: "connector", key: options.newKey(), ...pick(data, CONNECTOR_FIELDS), fromKey, toKey });
      if (item) out.push(item);
    } else if (row.itemType === "stroke") {
      const item = valid({ itemType: "stroke", key: keys.get(row.itemKey)!, ...pick(data, STROKE_FIELDS) });
      if (item) out.push(item);
    }
  }
  // A connector whose end node was dropped, or a chart whose table did not survive as a table, would dangle.
  const kept = new Set(out.filter((item) => item.itemType === "node").map((item) => item.key));
  const tables = new Set(out.filter((item) => item.itemType === "node" && item.kind === "table").map((item) => item.key));
  return out.flatMap((item): PlanningCanvasItemInput[] => {
    if (item.itemType === "connector") return kept.has(item.fromKey) && kept.has(item.toKey) ? [item] : [];
    if (item.itemType === "node" && item.kind === "chart") {
      const chart = item.data as { tableKey?: string; title?: string } | undefined;
      if (!chart?.tableKey || !tables.has(chart.tableKey)) {
        const fallback = valid({ itemType: "node", key: item.key, ...asText(item as unknown as Fields, text(chart?.title) || text(item.title) || "Chart") });
        return fallback ? [fallback] : [];
      }
    }
    return [item];
  });
}
