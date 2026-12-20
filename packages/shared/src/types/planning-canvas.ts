import type { IssueStatus } from "../constants.js";

export const CANVAS_NODE_KINDS = [
  "sticky",
  "note",
  "frame",
  "shape",
  "text",
] as const;

export type CanvasNodeKind = (typeof CANVAS_NODE_KINDS)[number];

export const CANVAS_NODE_COLORS = [
  "yellow",
  "amber",
  "blue",
  "emerald",
  "rose",
  "violet",
  "slate",
] as const;

export type CanvasNodeColor = (typeof CANVAS_NODE_COLORS)[number];

export const CANVAS_SHAPE_VARIANTS = [
  "rect",
  "pill",
  "diamond",
  // Wave 3 (PAR-20549): flowchart, BPMN, UML and ERD variants. These names are the 14a/14b contract.
  "parallelogram",
  "document",
  "cylinder",
  "hexagon",
  "circle",
  "subroutine",
  "stadium",
  "bpmn_task",
  "bpmn_event_start",
  "bpmn_event_end",
  "bpmn_event_intermediate",
  "bpmn_gateway_exclusive",
  "bpmn_gateway_parallel",
  "bpmn_pool",
  "uml_class",
  "uml_actor",
  "uml_usecase",
  "uml_package",
  "uml_component",
  "uml_note",
  "erd_entity",
  "erd_weak_entity",
  "erd_relationship",
  "erd_attribute",
  // Wave 4 (PAR-21336): wireframe stencils. These names are the 11a contract.
  "wf_browser",
  "wf_phone",
  "wf_button",
  "wf_input",
  "wf_checkbox",
  "wf_toggle",
  "wf_dropdown",
  "wf_image",
  "wf_nav",
  "wf_card",
  "wf_list",
  "wf_text_block",
] as const;

export type CanvasShapeVariant = (typeof CANVAS_SHAPE_VARIANTS)[number];

export interface CanvasNode {
  id: string;
  kind: CanvasNodeKind;
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex: number;
  color: CanvasNodeColor;
  title: string;
  content: string;
  /** When kind === "note", references a PersonalNote.id */
  noteId?: string | null;
  /** When kind === "shape", selects rect / pill / diamond */
  shape?: CanvasShapeVariant;
  /** Linked Paperclip issue identifier if this sticky/frame was handed to an agent */
  handedOffIssueId?: string | null;
  handedOffIssueIdentifier?: string | null;
}

export interface CanvasConnector {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  label?: string;
  color?: CanvasNodeColor;
  dashed?: boolean;
  /** Marker at each end; missing = today's arrow at the target and nothing at the source. */
  startEnd?: PlanningCanvasConnectorEnd;
  endEnd?: PlanningCanvasConnectorEnd;
}

export interface CanvasStroke {
  id: string;
  points: Array<{ x: number; y: number }>;
  color: CanvasNodeColor;
  width: number;
  highlighter?: boolean;
}

export interface CanvasViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface PlanningCanvasData {
  nodes: CanvasNode[];
  connectors: CanvasConnector[];
  strokes?: CanvasStroke[];
  viewport: CanvasViewport;
}

export interface PlanningCanvasBoard {
  id: string;
  companyId: string;
  /** Owner. Null only on non-personal boards (agent-created or owner removed). */
  userId: string | null;
  title: string;
  description: string;
  data: PlanningCanvasData;
  createdAt: string;
  updatedAt: string;
}

// Planning Canvas item-row contract (PAR-13930, plan PAR-13925 section C).
// Item rows replace the legacy jsonb blob from C2 on. Item data stores ids
// only (links, ref); identifiers, titles and status are hydrated per reader.

/** Every node kind items may carry. The legacy blob keeps `CANVAS_NODE_KINDS`. */
export const PLANNING_CANVAS_NODE_KINDS = [
  "sticky",
  "note",
  "frame",
  "shape",
  "text",
  "issue",
  "agent",
  "project",
  "goal",
  "table",
  "kanban",
  "timeline",
  "markdown",
  "embed",
  "weblink",
  "file",
  "chart",
  "flow",
  // Wave 4 (PAR-21336): live poll and shared timer. Totals are never stored in node data.
  "poll",
  "timer",
] as const;
export type PlanningCanvasNodeKind = (typeof PLANNING_CANVAS_NODE_KINDS)[number];

/** False for a stored kind this build does not know (newer build, or a kind removed on rollback). */
export function isKnownPlanningCanvasNodeKind(kind: unknown): kind is PlanningCanvasNodeKind {
  return typeof kind === "string" && (PLANNING_CANVAS_NODE_KINDS as readonly string[]).includes(kind);
}

/** Node kinds whose `ref.id` points at a Paperclip entity. */
export const PLANNING_CANVAS_REF_NODE_KINDS = ["issue", "agent", "project", "goal"] as const;
export type PlanningCanvasRefNodeKind = (typeof PLANNING_CANVAS_REF_NODE_KINDS)[number];

export const PLANNING_CANVAS_ITEM_TYPES = ["node", "connector", "stroke"] as const;
export type PlanningCanvasItemType = (typeof PLANNING_CANVAS_ITEM_TYPES)[number];

export const PLANNING_CANVAS_SCOPES = ["personal", "project", "company"] as const;
export type PlanningCanvasScope = (typeof PLANNING_CANVAS_SCOPES)[number];

export const PLANNING_CANVAS_MEMBER_ACCESS = ["edit", "comment", "view"] as const;
export type PlanningCanvasMemberAccess = (typeof PLANNING_CANVAS_MEMBER_ACCESS)[number];

export const PLANNING_CANVAS_ACCESS_LEVELS = ["none", "view", "comment", "edit", "admin"] as const;
export type PlanningCanvasAccessLevel = (typeof PLANNING_CANVAS_ACCESS_LEVELS)[number];

/** Level a linked partner company gets on a board shared with it directly (M5, PAR-16414). */
export const PLANNING_CANVAS_PARTNER_ACCESS = ["view", "comment", "edit"] as const;
export type PlanningCanvasPartnerAccess = (typeof PLANNING_CANVAS_PARTNER_ACCESS)[number];

/** `planning_canvases.partner_project_access`: what the partners of the board's Shared Project get. */
export const PLANNING_CANVAS_PARTNER_PROJECT_ACCESS = ["none", "view", "comment", "edit"] as const;
export type PlanningCanvasPartnerProjectAccess = (typeof PLANNING_CANVAS_PARTNER_PROJECT_ACCESS)[number];

export const PLANNING_CANVAS_PARTNER_SHARE_STATUSES = ["active", "revoked"] as const;
export type PlanningCanvasPartnerShareStatus = (typeof PLANNING_CANVAS_PARTNER_SHARE_STATUSES)[number];

/** One direct share of a board with a linked partner company, as the host's admins see it. */
export interface PlanningCanvasPartnerShare {
  id: string;
  boardId: string;
  partnerCompanyId: string;
  partnerCompanyName: string | null;
  access: PlanningCanvasPartnerAccess;
  status: PlanningCanvasPartnerShareStatus;
  /** False when the partner link is no longer active: the share then grants nothing. */
  linkActive: boolean;
  sharedByUserId: string | null;
  createdAt: string;
}

/** `GET .../:boardId/partner-shares`: the shares, and the linked partners the board could be shared with. */
export interface PlanningCanvasPartnerSharesRead {
  shares: PlanningCanvasPartnerShare[];
  candidates: Array<{ companyId: string; name: string }>;
}

/** One board another company shared with the caller's company (`GET .../planning-canvases/shared-with-us`). */
export interface PlanningCanvasSharedWithUs {
  id: string;
  companyId: string;
  companyName: string;
  title: string;
  description: string;
  access: PlanningCanvasPartnerAccess;
  updatedAt: string;
  sharedAt: string;
}

/** Limits. Board caps count live items only; tombstones do not count. */
export const PLANNING_CANVAS_LIMITS = {
  itemKeyMaxLength: 100,
  itemDataMaxBytes: 64 * 1024,
  linksMax: 50,
  tableColumnsMax: 50,
  tableRowsMax: 500,
  markdownMaxLength: 50_000,
  embedPropsMaxBytes: 2048,
  issueQueryLimitMax: 200,
  opsPerBatchMax: 500,
  clientBatchIdMaxLength: 100,
  commentBodyMaxLength: 10_000,
  mentionsPerCommentMax: 5,
  handoffKeysMax: 50,
  /** Hand-off: the person's own instruction, put first in the brief. */
  handoffInstructionMaxLength: 4000,
  tombstoneRetentionDays: 30,
  tombstonePurgePerBatchMax: 500,
  opBatchRetentionHours: 24,
  /** Board chat (PAR-14257 C): messages per person per rolling hour, over all boards of the company. */
  chatMessagesPerHourMax: 30,
  /** Board chat: item keys one message may name as its context. */
  chatContextKeysMax: 50,
  chatClientRequestIdMaxLength: 100,
  /** Connector `source` of a table node (PAR-14257 C, D 4a): tool name length and params JSON size. */
  sourceToolMaxLength: 300,
  sourceParamsMaxBytes: 4096,
  /** Web link node (PAR-14389 C.5): stored `url` and the `preview` text caps. */
  webLinkUrlMaxLength: 2000,
  webLinkPreviewTitleMaxLength: 200,
  webLinkPreviewDescriptionMaxLength: 500,
  webLinkPreviewSiteNameMaxLength: 100,
  /** Poll node (PAR-21336): question, option label, option count, vote-mode item keys, scale top. */
  pollQuestionMaxLength: 300,
  pollOptionLabelMaxLength: 120,
  pollOptionsMax: 12,
  pollOptionKeysMax: 50,
  pollScaleMin: 3,
  pollScaleMax: 10,
  /** Timer node (PAR-21336): duration range in seconds. */
  timerDurationMinSec: 10,
  timerDurationMaxSec: 7200,
} as const;

export const PLANNING_CANVAS_BOARD_CAPS: Record<PlanningCanvasItemType, number> = {
  node: 5_000,
  connector: 5_000,
  stroke: 2_000,
};

export interface PlanningCanvasIssueLink {
  type: "issue";
  issueId: string;
}

/** Link from a node to a frame on the same board (PAR-21336). At most one per node. */
export interface PlanningCanvasFrameLink {
  type: "frame";
  frameKey: string;
}

export type PlanningCanvasLink = PlanningCanvasIssueLink | PlanningCanvasFrameLink;

export const PLANNING_CANVAS_POLL_MODES = ["vote", "poll", "scale", "ranking", "wordcloud"] as const;
export type PlanningCanvasPollMode = (typeof PLANNING_CANVAS_POLL_MODES)[number];

export interface PlanningCanvasPollData {
  mode: PlanningCanvasPollMode;
  question: string;
  options?: Array<{ id: string; label: string }>;
  /** Vote mode: the cards being voted on. */
  optionKeys?: string[];
  scaleMax?: number;
  sessionId?: string;
}

export interface PlanningCanvasTimerData {
  durationSec: number;
  startedAt?: string;
  pausedRemainingSec?: number;
}

/** Fonts a board or company theme may name (PAR-21336). */
export const PLANNING_CANVAS_THEME_FONTS = ["inter", "merriweather", "poppins", "caveat"] as const;
export type PlanningCanvasThemeFont = (typeof PLANNING_CANVAS_THEME_FONTS)[number];

/** Board theme and company palette (PAR-21336). Colors are `#rrggbb`. */
export interface PlanningCanvasTheme {
  colors?: Partial<Record<CanvasNodeColor, string>>;
  fonts?: { heading?: PlanningCanvasThemeFont; body?: PlanningCanvasThemeFont };
}

/** A theme or palette PUT body may not exceed this many bytes of JSON (PAR-21340, Q-10). */
export const PLANNING_CANVAS_THEME_BODY_MAX_BYTES = 2048;

/** Who wrote a board theme, as the activity row records it: the settings UI or a plugin panel (Q-11). */
export type PlanningCanvasThemeSource = "settings" | `plugin:${string}`;

export interface PlanningCanvasRef {
  id: string;
}

export interface PlanningCanvasIssueQuery {
  kind: "issues";
  filter: {
    projectId?: string;
    goalId?: string;
    assigneeAgentId?: string;
    parentId?: string;
    status?: IssueStatus[];
  };
  limit: number;
}

export const PLANNING_CANVAS_TABLE_COLUMN_TYPES = ["text", "number", "status", "person", "date", "computed"] as const;
export type PlanningCanvasTableColumnType = (typeof PLANNING_CANVAS_TABLE_COLUMN_TYPES)[number];
export type PlanningCanvasTableCellValue = string | number | boolean | null;

export const PLANNING_CANVAS_COMPUTED_FNS = ["sum", "average", "weighted_sum", "count"] as const;
export type PlanningCanvasComputedFn = (typeof PLANNING_CANVAS_COMPUTED_FNS)[number];

/** A column computed from other columns of the same table. No expressions: one function over 1-4 column ids. */
export interface PlanningCanvasComputedSpec {
  fn: PlanningCanvasComputedFn;
  args: string[];
  weightColumnId?: string;
}

export interface PlanningCanvasTableColumn {
  id: string;
  name: string;
  type: PlanningCanvasTableColumnType;
  /** Only when `type` is `computed`. */
  computed?: PlanningCanvasComputedSpec;
}

export interface PlanningCanvasTableRow {
  id: string;
  /** Set on a row bound to an issue by a table `query`; its cells are custom values. */
  issueId?: string;
  cells: Record<string, PlanningCanvasTableCellValue>;
}

/**
 * Where a table's rows came from: one read action of a connector, fetched by an
 * agent in a board chat run (PAR-14257 C "Data model", D 4a). `tool` and
 * `params` come from the op. The server sets `fetchedAt`, `fetchedBy` (the
 * writing run's person), `agentId` (the writing agent) and `issueId` (the run's
 * chat thread); an op never chooses them.
 */
export interface PlanningCanvasConnectorSource {
  tool: string;
  params: Record<string, unknown>;
  fetchedAt: string;
  fetchedBy: string;
  agentId: string;
  issueId: string;
}

export interface PlanningCanvasTableData {
  columns: PlanningCanvasTableColumn[];
  rows: PlanningCanvasTableRow[];
  source?: PlanningCanvasConnectorSource;
  /** Rows follow an issue query. Never together with `source`. */
  query?: PlanningCanvasIssueQuery;
}

export interface PlanningCanvasKanbanData {
  source: PlanningCanvasIssueQuery;
  groupBy: "status" | "assignee" | "priority";
  collapsed: string[];
}

export interface PlanningCanvasTimelineData {
  source: PlanningCanvasIssueQuery | { kind: "projects" };
  scale: "day" | "week" | "month";
  range?: { from: string; to: string };
}

export interface PlanningCanvasMarkdownData {
  markdown: string;
}

/** One flat prop of an embed node: text, number or boolean only (core never interprets it). */
export type PlanningCanvasEmbedProp = string | number | boolean;

/**
 * A plugin card on the board (P2 plan C). `plugin` is the stable plugin key, never an install id.
 * `props` is flat and at most `embedPropsMaxBytes` as JSON; only the plugin reads it.
 */
export interface PlanningCanvasEmbedData {
  plugin: string;
  type: string;
  assetId?: string;
  props: Record<string, PlanningCanvasEmbedProp>;
}

/** Preview metadata of a web link, fetched by the server on a click (D3). Any editor may write it: never trusted. */
export interface PlanningCanvasWebLinkPreview {
  title: string;
  description: string;
  siteName: string;
  image?: string;
  fetchedAt: string;
}

/**
 * A web link card (PAR-14389 C.5). `url` is `https:` only, without userinfo,
 * at most `webLinkUrlMaxLength` characters. No frame URL is ever stored: a
 * renderer rebuilds it from `url` (see `parseYouTubeUrl`).
 */
export interface PlanningCanvasWebLinkData {
  url: string;
  preview?: PlanningCanvasWebLinkPreview;
}

/** An uploaded file card (wave 2). Ids and facts only: never a URL. */
export interface PlanningCanvasFileData {
  assetId: string;
  name: string;
  mime: string;
  size: number;
  /** First page to show for a multi-page file (1-based). */
  page?: number;
}

export const PLANNING_CANVAS_CHART_TYPES = ["bar", "line", "pie"] as const;
export type PlanningCanvasChartType = (typeof PLANNING_CANVAS_CHART_TYPES)[number];

/** A chart over a table node on the same board (wave 2). Keys and column ids only. */
export interface PlanningCanvasChartData {
  type: PlanningCanvasChartType;
  tableKey: string;
  labelColumnId: string;
  valueColumnIds: string[];
  title?: string;
}

export const PLANNING_CANVAS_FLOW_LIMITS = {
  stepsMax: 20,
  stepMaxLength: 2000,
  /** Runs one person starts in the rolling hour, over every board of the company (PAR-20550). */
  runsPerPersonPerHour: 5,
  /** Runs started on one board in the rolling hour, by anyone. */
  runsPerBoardPerHour: 10,
} as const;

/** Refusal codes of the flow run route (PAR-14257 C "Flows", D 6). */
export const PLANNING_CANVAS_FLOW_ERROR_CODES = {
  /** `PLANNING_CANVAS_FLOWS` is off, or reading it failed. */
  disabled: "canvas_flow_disabled",
  agentCaller: "canvas_flow_agent_caller",
  personRequired: "canvas_flow_person_required",
  /** The item is not a live flow node of this board. */
  notFlow: "canvas_flow_not_found",
  /** The stored flow no longer validates (no steps). */
  invalid: "canvas_flow_invalid",
  /** The flow's steps or agent changed after the version the runner confirmed. */
  changed: "flow_changed",
  /** Neither the node nor the body names an agent. */
  agentRequired: "canvas_flow_agent_required",
  unknownAgent: "canvas_flow_unknown_agent",
  /** 5 runs per person or 10 per board in the rolling hour. */
  rateLimited: "canvas_flow_rate_limited",
} as const;

/** Answer of `POST .../flows/:itemKey/run`. The run is an ordinary issue. */
export interface PlanningCanvasFlowRunResult {
  runIssueId: string;
  runIdentifier: string | null;
  agentId: string;
  /** True when `clientRequestId` was seen before: nothing new was written. */
  repeat: boolean;
}

/** One row of `GET .../flows/:itemKey/runs`: only run issues the caller may read. Cost: `GET /issues/:id/cost-summary`. */
export interface PlanningCanvasFlowRunRow {
  issueId: string;
  identifier: string | null;
  status: string;
  runnerUserId: string | null;
  createdAt: string;
}

/** A flow card: an ordered list of steps an agent may run (wave 3). */
export interface PlanningCanvasFlowData {
  title?: string;
  agentId?: string;
  steps: string[];
}

export type PlanningCanvasTypedData =
  | PlanningCanvasFlowData
  | PlanningCanvasTableData
  | PlanningCanvasKanbanData
  | PlanningCanvasTimelineData
  | PlanningCanvasMarkdownData
  | PlanningCanvasEmbedData
  | PlanningCanvasWebLinkData
  | PlanningCanvasFileData
  | PlanningCanvasChartData;

/** Fields a node item stores in `planning_canvas_items.data`. */
export interface PlanningCanvasNodeFields {
  kind: PlanningCanvasNodeKind;
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex: number;
  color: CanvasNodeColor;
  title: string;
  content: string;
  noteId?: string | null;
  shape?: CanvasShapeVariant;
  links?: PlanningCanvasLink[];
  ref?: PlanningCanvasRef;
  data?: PlanningCanvasTypedData;
  /** Slide position of a frame (0-based). Frames only. */
  slideOrder?: number;
  /** Set by the C1 backfill when the legacy element had no usable id. */
  legacyId?: unknown;
}

export const PLANNING_CANVAS_CONNECTOR_ENDS = [
  "none",
  "arrow",
  "open",
  "triangle",
  "diamond",
  "diamond_filled",
  "crow_one",
  "crow_many",
  "crow_zero_many",
  "crow_one_many",
] as const;
export type PlanningCanvasConnectorEnd = (typeof PLANNING_CANVAS_CONNECTOR_ENDS)[number];

export interface PlanningCanvasConnectorFields {
  fromKey: string;
  toKey: string;
  label?: string;
  color?: CanvasNodeColor;
  dashed?: boolean;
  /** Missing = today's arrow at `endEnd` and nothing at `startEnd`. */
  startEnd?: PlanningCanvasConnectorEnd;
  endEnd?: PlanningCanvasConnectorEnd;
  legacyId?: unknown;
}

export interface PlanningCanvasStrokeFields {
  points: Array<{ x: number; y: number }>;
  color: CanvasNodeColor;
  width: number;
  highlighter?: boolean;
  legacyId?: unknown;
}

export type PlanningCanvasItemFields =
  | PlanningCanvasNodeFields
  | PlanningCanvasConnectorFields
  | PlanningCanvasStrokeFields;

/** Geometry is last writer wins and never bumps `version` (plan B.3). */
export const PLANNING_CANVAS_GEOMETRY_FIELDS = ["x", "y", "width", "height", "zIndex", "points"] as const;
/** Content fields bump `version` and need `baseVersion` on update (plan B.3). */
export const PLANNING_CANVAS_CONTENT_FIELDS = [
  "title",
  "content",
  "color",
  "kind",
  "data",
  "links",
  "ref",
  "fromKey",
  "toKey",
  "label",
  "noteId",
  "shape",
  "dashed",
  "startEnd",
  "endEnd",
  "highlighter",
] as const;

/** Item as written by an `add` op. `kind` and `zIndex` are copied to columns. */
export type PlanningCanvasItemInput =
  | ({ itemType: "node"; key: string } & PlanningCanvasNodeFields)
  | ({ itemType: "connector"; key: string } & PlanningCanvasConnectorFields)
  | ({ itemType: "stroke"; key: string } & PlanningCanvasStrokeFields);

/** Item as read back. `data` is the row's jsonb; `kind`/`zIndex` mirror it. */
export interface PlanningCanvasItem {
  key: string;
  itemType: PlanningCanvasItemType;
  kind: PlanningCanvasNodeKind | null;
  data: PlanningCanvasItemFields;
  zIndex: number | null;
  version: number;
  fieldVersions: Record<string, number>;
  revision: number;
  deletedAt: string | null;
  deletedWithKey: string | null;
  updatedByUserId: string | null;
  updatedByAgentId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PlanningCanvasBoardSharing {
  scope: PlanningCanvasScope;
  projectId: string | null;
  memberAccess: PlanningCanvasMemberAccess;
  revision: number;
  purgedThroughRevision: number;
  archivedAt: string | null;
  createdByAgentId: string | null;
}

export type PlanningCanvasOp =
  | { op: "add"; item: PlanningCanvasItemInput }
  | { op: "update"; key: string; baseVersion?: number; set: Partial<PlanningCanvasItemFields> & Record<string, unknown> }
  | { op: "delete"; key: string; baseVersion?: number }
  | { op: "restore"; key: string }
  | { op: "table.setCell"; key: string; rowId: string; colId: string; value: PlanningCanvasTableCellValue }
  | { op: "table.addRow"; key: string; row: PlanningCanvasTableRow; index?: number }
  | { op: "table.removeRow"; key: string; rowId: string }
  | { op: "table.addColumn"; key: string; column: PlanningCanvasTableColumn; index?: number }
  | { op: "table.removeColumn"; key: string; colId: string }
  | { op: "table.moveRow"; key: string; rowId: string; toIndex: number };

export type PlanningCanvasOpName = PlanningCanvasOp["op"];

export interface PlanningCanvasOpBatch {
  ops: PlanningCanvasOp[];
  atomic?: boolean;
  clientBatchId?: string;
}

export const PLANNING_CANVAS_OP_REJECT_REASONS = [
  "base_version_required",
  "not_found",
  "already_exists",
  "deleted",
  "not_deleted",
  "wrong_item_type",
  "invalid_item",
  "unknown_kind",
  "item_too_large",
  "cap_exceeded",
  "missing_endpoint",
  "table_row_not_found",
  "table_column_not_found",
  "table_row_exists",
  "table_column_exists",
  "table_cap_exceeded",
  "atomic_aborted",
  /** A table `source` from a writer that is not a board chat run of this board with a person (PAR-14282 s.3). */
  "source_not_allowed",
  /** A `file` node whose `assetId` is not a board file of this board (PAR-19767). */
  "file_asset_not_allowed",
] as const;
export type PlanningCanvasOpRejectReason = (typeof PLANNING_CANVAS_OP_REJECT_REASONS)[number];

export type PlanningCanvasOpResult =
  | { status: "applied"; key: string; version: number; revision: number }
  | { status: "conflict"; key: string; current: PlanningCanvasItem; conflictingFields: string[] }
  | { status: "rejected"; key: string; reason: PlanningCanvasOpRejectReason };

export interface PlanningCanvasOpBatchResponse {
  revision: number;
  results: PlanningCanvasOpResult[];
  /** True when `clientBatchId` was seen before: stored results, nothing applied. */
  replayed: boolean;
}

export type PlanningCanvasDeltaResponse =
  | { resync: true; revision: number }
  | { resync?: false; revision: number; items: PlanningCanvasItem[] };

export const PLANNING_CANVAS_MENTION_STATES = ["sent", "added_to_open"] as const;
/** Per agent: `sent`, `added_to_open` or `not_sent:<reason>`. */
export type PlanningCanvasMentionState =
  | (typeof PLANNING_CANVAS_MENTION_STATES)[number]
  | `not_sent:${string}`;

export interface PlanningCanvasComment {
  id: string;
  companyId: string;
  boardId: string;
  itemKey: string | null;
  parentId: string | null;
  body: string;
  authorUserId: string | null;
  authorAgentId: string | null;
  linkedIssueId: string | null;
  mentionState: Record<string, PlanningCanvasMentionState>;
  resolvedAt: string | null;
  resolvedByUserId: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

/** Refusal codes of the board chat route (PAR-14257 C, D 1a). */
export const PLANNING_CANVAS_CHAT_ERROR_CODES = {
  disabled: "canvas_chat_disabled",
  agentCaller: "canvas_chat_agent_caller",
  personRequired: "canvas_chat_person_required",
  rateLimited: "canvas_chat_rate_limited",
  unknownContextKey: "canvas_chat_unknown_context_key",
  unknownAgent: "canvas_chat_unknown_agent",
  /** A3 precheck (PAR-15441, Q11): the agent's run would get `none` on the board. Nothing is created or woken. */
  agentNoAccess: "canvas_agent_no_access",
  /** A3 precheck (Q11): the agent's run would get only `view` or `comment`, so it cannot answer on the board. */
  agentReadOnly: "canvas_agent_read_only",
  /** A3 precheck (Q12): the owner revoked this thread's chat grant; only "Allow again" clears it. */
  agentAccessRevoked: "canvas_agent_access_revoked",
} as const;

/** Refusal codes of the agent grant routes (A3, PAR-15441). */
export const PLANNING_CANVAS_AGENT_GRANT_ERROR_CODES = {
  /** "Allow again": only the board owner, signed in as himself, on a personal board, with the grants switch on. */
  ownerSessionOnly: "canvas_agent_grant_owner_session_only",
} as const;

/** Refusal codes of connector sources on a board (PAR-14257 C "Interfaces", D 4a). */
export const PLANNING_CANVAS_SOURCE_ERROR_CODES = {
  /** Tool gateway: a personal credential for a run started from a board that is not the person's own personal board. */
  personalSourceRefused: "canvas_personal_source_refused",
  /** Refresh: `PLANNING_CANVAS_CHAT` is off, or reading it failed. */
  refreshDisabled: "canvas_source_refresh_disabled",
  /** Refresh: the item is not a live table node with a connector source. */
  noSource: "canvas_source_missing",
  /** Refresh: `source.tool` is not a read action the source's agent may use. */
  toolNotAllowed: "canvas_source_tool_not_allowed",
  /** Read actions or refresh: the agent is not an active agent of this company. */
  unknownAgent: "canvas_source_unknown_agent",
  agentCaller: "canvas_source_agent_caller",
  personRequired: "canvas_source_person_required",
} as const;

/** Refusal codes of the web link preview route (PAR-14389 C.5 "Preview fetch", D3). */
export const PLANNING_CANVAS_UNFURL_ERROR_CODES = {
  /** `PLANNING_CANVAS_UNFURL` is off, or reading it failed. Nothing is fetched. */
  disabled: "canvas_unfurl_disabled",
  /** 30 previews per person per company per hour. */
  rateLimited: "canvas_unfurl_rate_limited",
  /** 2 previews in flight per person, or 6 per server process. */
  busy: "canvas_unfurl_busy",
  /** The node is not a live web link node of this board. */
  noWebLink: "canvas_unfurl_not_weblink",
  agentCaller: "canvas_unfurl_agent_caller",
  personRequired: "canvas_unfurl_person_required",
} as const;

/** Answer of `POST .../planning-canvases/:boardId/unfurl`: every fetch failure is the same `null`. */
export interface PlanningCanvasUnfurlResult {
  preview: PlanningCanvasWebLinkPreview | null;
}

/** One connector action a board may offer for a source-bound node: read-only, names and descriptions only. */
export interface PlanningCanvasReadAction {
  tool: string;
  name: string;
  description: string | null;
  application: string | null;
}

export interface PlanningCanvasSourceRefreshResult extends PlanningCanvasChatMessageResult {
  itemKey: string;
  agentId: string;
}

/** One board chat message as the route answers it. The thread is an ordinary issue. */
export interface PlanningCanvasChatMessageResult {
  threadIssueId: string;
  threadIdentifier: string | null;
  commentId: string;
  /** `created`: a new thread; `reopened`: a done or cancelled thread; `open`: an open one. */
  thread: "created" | "reopened" | "open";
  /** True when `clientRequestId` was seen before: nothing new was written. */
  repeat: boolean;
}

/** `chat` (A3, PAR-15441): the grant of the owner's board chat thread with the agent. */
export const PLANNING_CANVAS_AGENT_GRANT_SOURCES = ["mention", "handoff", "chat"] as const;
export type PlanningCanvasAgentGrantSource = (typeof PLANNING_CANVAS_AGENT_GRANT_SOURCES)[number];

export interface PlanningCanvasAgentGrant {
  id: string;
  companyId: string;
  boardId: string;
  agentId: string;
  issueId: string;
  grantedByUserId: string;
  source: PlanningCanvasAgentGrantSource;
  createdAt: string;
  revokedAt: string | null;
}
