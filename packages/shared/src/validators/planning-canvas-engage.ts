import { z } from "zod";
import { PLANNING_CANVAS_LIMITS as L, PLANNING_CANVAS_POLL_MODES } from "../types/planning-canvas.js";
import { PLANNING_CANVAS_ENGAGE_LIMITS as E, PLANNING_CANVAS_REACTION_EMOJI } from "../types/planning-canvas-engage.js";
import { planningCanvasItemKeySchema } from "./planning-canvas.js";

/**
 * `POST .../engage/sessions` (PAR-21337). The whole config is a snapshot:
 * vote takes `optionKeys` (live items of the board, checked at create) and
 * `maxVotes`; poll and ranking take `options`; scale takes `scaleMax`;
 * wordcloud takes neither.
 */
export const createPlanningCanvasEngageSessionSchema = z
  .strictObject({
    itemKey: planningCanvasItemKeySchema,
    mode: z.enum(PLANNING_CANVAS_POLL_MODES),
    anonymous: z.boolean(),
    question: z.string().trim().min(1).max(L.pollQuestionMaxLength),
    options: z
      .array(z.strictObject({ id: z.string().min(1).max(100), label: z.string().trim().min(1).max(L.pollOptionLabelMaxLength) }))
      .min(2)
      .max(L.pollOptionsMax)
      .optional(),
    optionKeys: z.array(planningCanvasItemKeySchema).min(1).max(L.pollOptionKeysMax).optional(),
    maxVotes: z.number().int().min(1).max(E.voteMaxVotesMax).optional(),
    scaleMax: z.number().int().min(L.pollScaleMin).max(L.pollScaleMax).optional(),
  })
  .superRefine((input, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    const wantsOptions = input.mode === "poll" || input.mode === "ranking";
    if (wantsOptions !== (input.options !== undefined)) issue("options", wantsOptions ? "options are required" : "only poll and ranking take options");
    if ((input.mode === "vote") !== (input.optionKeys !== undefined)) issue("optionKeys", "vote takes optionKeys, other modes do not");
    if (input.maxVotes !== undefined && input.mode !== "vote") issue("maxVotes", "only vote takes maxVotes");
    if ((input.mode === "scale") !== (input.scaleMax !== undefined)) issue("scaleMax", "scale takes scaleMax, other modes do not");
    if (input.options && new Set(input.options.map((o) => o.id)).size !== input.options.length) issue("options", "option ids must be distinct");
    if (input.optionKeys && new Set(input.optionKeys).size !== input.optionKeys.length) issue("optionKeys", "option keys must be distinct");
  });
export type CreatePlanningCanvasEngageSession = z.infer<typeof createPlanningCanvasEngageSessionSchema>;

/** `POST .../answer`. The shape per mode is checked against the session row on the server. */
export const planningCanvasEngageAnswerSchema = z.strictObject({
  answer: z.union([z.string().max(1000), z.number(), z.array(z.string().max(100)).max(L.pollOptionKeysMax)]),
});

export const planningCanvasReactionSchema = z.strictObject({
  itemKey: planningCanvasItemKeySchema,
  emoji: z.enum(PLANNING_CANVAS_REACTION_EMOJI),
});
