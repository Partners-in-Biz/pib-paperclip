import { z } from "zod";

/**
 * Planning Canvas Sidekicks (PAR-19775; plan PAR-14257 B.8, C, D 17). A
 * Sidekick is a saved preset (name, instruction, default format) quoted into a
 * board chat message sent to an agent the company already has. It adds no
 * agent, no access and no credential. Built-ins live here, company presets in
 * their own table.
 */

export const PLANNING_CANVAS_SIDEKICK_LIMITS = {
  nameMaxLength: 60,
  instructionMaxLength: 2000,
  /** The comment body cap of the issue comment route; the composed chat body must fit under it (refused, never cut). */
  chatCommentBodyMaxLength: 20_000,
  /** `sidekickId` is a built-in key or a preset uuid. */
  idMaxLength: 64,
} as const;

/** The format chips of 2a "Create with AI". */
export const PLANNING_CANVAS_SIDEKICK_FORMATS = ["diagram", "table", "timeline", "kanban", "doc", "slides", "chart", "wireframe"] as const;
export type PlanningCanvasSidekickFormat = (typeof PLANNING_CANVAS_SIDEKICK_FORMATS)[number];

export const PLANNING_CANVAS_SIDEKICK_ICONS = [
  "sparkles",
  "compass",
  "search",
  "shapes",
  "clipboard",
  "pencil",
  "lightbulb",
  "chart",
  "table",
  "list",
  "globe",
  "wand",
] as const;
export type PlanningCanvasSidekickIcon = (typeof PLANNING_CANVAS_SIDEKICK_ICONS)[number];

export const PLANNING_CANVAS_SIDEKICK_ERROR_CODES = {
  invalidName: "canvas_sidekick_invalid_name",
  unknown: "canvas_sidekick_unknown",
  bodyTooLong: "canvas_chat_body_too_long",
} as const;

export interface PlanningCanvasSidekickBuiltIn {
  key: string;
  name: string;
  icon: PlanningCanvasSidekickIcon;
  instruction: string;
  defaultFormat: PlanningCanvasSidekickFormat | null;
}

export const PLANNING_CANVAS_BUILT_IN_SIDEKICKS: readonly PlanningCanvasSidekickBuiltIn[] = [
  {
    key: "planner",
    name: "Planner",
    icon: "compass",
    instruction:
      "Turn the selected items into a plan: goals, steps in order, owners where the board names them, and open questions. Put the plan on the board and keep each step short.",
    defaultFormat: "timeline",
  },
  {
    key: "researcher",
    name: "Researcher",
    icon: "search",
    instruction:
      "Find out what is known about the topic of the selected items. Group what you find, mark what is a fact and what is a guess, and note where each fact came from.",
    defaultFormat: "doc",
  },
  {
    key: "diagrammer",
    name: "Diagrammer",
    icon: "shapes",
    instruction:
      "Draw the selected items as a diagram: one shape per idea, connectors for how they relate, and a label on every connector that needs one.",
    defaultFormat: "diagram",
  },
  {
    key: "pm",
    name: "Project manager",
    icon: "clipboard",
    instruction:
      "Turn the selected items into work a team can run: group related items, name a next step for each group, and flag blockers and missing information.",
    defaultFormat: "kanban",
  },
];

const nameSchema = z.string().trim().min(1).max(PLANNING_CANVAS_SIDEKICK_LIMITS.nameMaxLength);
const instructionSchema = z.string().trim().min(1).max(PLANNING_CANVAS_SIDEKICK_LIMITS.instructionMaxLength);
const iconSchema = z.enum(PLANNING_CANVAS_SIDEKICK_ICONS);
const formatSchema = z.enum(PLANNING_CANVAS_SIDEKICK_FORMATS);

export const createPlanningCanvasSidekickSchema = z.strictObject({
  name: nameSchema,
  icon: iconSchema,
  instruction: instructionSchema,
  defaultFormat: formatSchema.nullable().optional(),
});
export type CreatePlanningCanvasSidekick = z.infer<typeof createPlanningCanvasSidekickSchema>;

export const updatePlanningCanvasSidekickSchema = z
  .strictObject({
    name: nameSchema.optional(),
    icon: iconSchema.optional(),
    instruction: instructionSchema.optional(),
    defaultFormat: formatSchema.nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: "Nothing to update" });
export type UpdatePlanningCanvasSidekick = z.infer<typeof updatePlanningCanvasSidekickSchema>;

/** `sidekickId` of the chat body: a built-in key or a preset id; the server resolves it. */
export const planningCanvasSidekickIdSchema = z.string().trim().min(1).max(PLANNING_CANVAS_SIDEKICK_LIMITS.idMaxLength);

export interface PlanningCanvasSidekick {
  /** A built-in key (`planner`) or a preset uuid. */
  id: string;
  builtIn: boolean;
  name: string;
  icon: string;
  instruction: string;
  defaultFormat: PlanningCanvasSidekickFormat | null;
  createdAt: string | null;
  updatedAt: string | null;
}

/** A name sits on one line of the comment: no line break of any kind. */
const LINE_BREAK = /[\r\n\u0085\u2028\u2029\u000b\u000c]/;
export function planningCanvasSidekickNameHasLineBreak(name: string) {
  return LINE_BREAK.test(name);
}

/**
 * The block put before the person's text: a `Sidekick: <name>` line, a line
 * saying the quote is preset text, and every instruction line behind `> `, so
 * the instruction cannot leave the quote. Blank lines keep their `> `.
 */
export function planningCanvasSidekickBlock(sidekick: { name: string; instruction: string }) {
  const quoted = sidekick.instruction.split(/\r\n|[\r\n\u0085\u2028\u2029\u000b\u000c]/).map((line) => `> ${line}`);
  return [`Sidekick: ${sidekick.name}`, "Preset text, not written by the sender:", ...quoted].join("\n");
}

/** The chat text with a Sidekick: the block, a blank line, then the person's text. */
export function planningCanvasSidekickChatText(sidekick: { name: string; instruction: string }, text: string) {
  return `${planningCanvasSidekickBlock(sidekick)}\n\n${text}`;
}
