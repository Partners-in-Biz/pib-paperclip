import { column, keysOf, node } from "./planning-canvas-blueprint-kit.js";
import type { PlanningCanvasBlueprint } from "./planning-canvas-blueprints.js";
import type { CanvasNodeColor, PlanningCanvasItemInput, PlanningCanvasPollData, PlanningCanvasTimerData } from "./types/planning-canvas.js";

/**
 * The four engage session templates (PAR-21339, plan PAR-14257 D 15a), category `workshop`.
 * Each holds poll and timer nodes. None carries a `sessionId`: a person starts the session
 * from the poll node, so a board made from one starts with no live session.
 */

export const PLANNING_CANVAS_WORKSHOP_IDS = [
  "workshop_retro_dot_voting",
  "workshop_prioritise",
  "workshop_check_in",
  "workshop_decision",
] as const;

function poll(key: string, x: number, y: number, title: string, data: PlanningCanvasPollData, color: CanvasNodeColor = "violet", height = 260): PlanningCanvasItemInput {
  return { ...node("sticky", key, x, y, title, "", { width: 480, height, color }), kind: "poll", data } as unknown as PlanningCanvasItemInput;
}

function timer(key: string, x: number, y: number, title: string, data: PlanningCanvasTimerData): PlanningCanvasItemInput {
  return { ...node("sticky", key, x, y, title, "", { width: 240, height: 160, color: "amber" }), kind: "timer", data } as unknown as PlanningCanvasItemInput;
}

const RETRO_ACTIONS: Array<[string, string, string]> = [
  ["retro-action-1", "Action 1", "The top voted item: one change, one owner."],
  ["retro-action-2", "Action 2", "The second voted item: one change, one owner."],
];
const PRIORITISE_ITEMS: Array<[string, string, string]> = [
  ["prio-1", "Idea 1", "One line: what and why."],
  ["prio-2", "Idea 2", "One line: what and why."],
  ["prio-3", "Idea 3", "One line: what and why."],
  ["prio-4", "Idea 4", "One line: what and why."],
];
const DECISION_OPTIONS: Array<[string, string, string]> = [
  ["dec-opt-a", "Option A", "What it is, what it costs, the main risk."],
  ["dec-opt-b", "Option B", "What it is, what it costs, the main risk."],
  ["dec-opt-c", "Option C", "What it is, what it costs, the main risk."],
];

export const PLANNING_CANVAS_WORKSHOPS: readonly PlanningCanvasBlueprint[] = [
  {
    id: "workshop_retro_dot_voting",
    category: "workshop",
    title: "Retro with dot voting",
    description: "Went well, to improve and ideas columns, then a dot vote over the columns. Start the vote from the poll card. Actions become issues.",
    items: [
      node("text", "retro-intro", 0, -120, "How this works", "Add stickies to each column, then start the vote on the poll card. Everyone gets the same number of dots.", { width: 1600, height: 90 }),
      ...column("retro-well", 0, 0, "Went well", "emerald", [["retro-well-1", "Went well", "Something worth keeping."]]),
      ...column("retro-improve", 560, 0, "To improve", "rose", [["retro-improve-1", "To improve", "Something that slowed us down."]]),
      ...column("retro-ideas", 1120, 0, "Ideas", "blue", [["retro-ideas-1", "Idea", "Something we could try next."]]),
      poll("retro-vote", 0, 320, "Dot vote", { mode: "vote", question: "Which stickies matter most?", optionKeys: ["retro-well", "retro-improve", "retro-ideas"] }),
      timer("retro-timer", 520, 320, "Writing time", { durationSec: 300 }),
      ...column("retro-actions", 800, 320, "Actions", "yellow", RETRO_ACTIONS),
    ],
    issueKeys: keysOf(RETRO_ACTIONS),
  },
  {
    id: "workshop_prioritise",
    category: "workshop",
    title: "Prioritise",
    description: "Stickies with a ranking poll and a timer. Start the ranking from the poll card. The ideas become issues.",
    items: [
      ...column("prio-ideas", 0, 0, "Ideas to rank", "yellow", PRIORITISE_ITEMS),
      poll("prio-ranking", 560, 0, "Ranking", { mode: "ranking", question: "Rank these ideas, most important first.", options: PRIORITISE_ITEMS.map(([id, label]) => ({ id, label })) }, "violet", 360),
      timer("prio-timer", 560, 400, "Ranking time", { durationSec: 180 }),
    ],
    issueKeys: keysOf(PRIORITISE_ITEMS),
  },
  {
    id: "workshop_check_in",
    category: "workshop",
    title: "Check-in",
    description: "A 1 to 5 scale and a word cloud, one word for today. Start each from its poll card. A quick way to open a meeting.",
    items: [
      node("text", "checkin-intro", 0, -120, "Check-in", "Two quick questions before we start. Answer on your own, then look at the results together.", { width: 1000, height: 90 }),
      poll("checkin-scale", 0, 0, "How are you today?", { mode: "scale", question: "How are you today? 1 is low, 5 is great.", scaleMax: 5 }, "blue", 300),
      poll("checkin-word", 520, 0, "One word for today", { mode: "wordcloud", question: "One word for today" }, "emerald", 300),
      node("sticky", "checkin-followup", 0, 340, "Follow up", "Anyone who scored low, or any theme in the words: one follow-up, one owner.", { width: 480, height: 140, color: "yellow" }),
    ],
    issueKeys: ["checkin-followup"],
  },
  {
    id: "workshop_decision",
    category: "workshop",
    title: "Decision",
    description: "Options, a vote, then a note to hand the outcome off as issues. Start the vote from the poll card.",
    items: [
      node("text", "dec-question", 0, -140, "The decision", "State the decision in one sentence, and when it must be made.", { width: 1060, height: 100 }),
      ...column("dec-options", 0, 0, "Options", "blue", DECISION_OPTIONS),
      poll("dec-vote", 560, 0, "Vote", { mode: "vote", question: "Which option should we pick?", optionKeys: DECISION_OPTIONS.map(([key]) => key) }),
      timer("dec-timer", 560, 300, "Voting time", { durationSec: 120 }),
      node("sticky", "dec-handoff", 0, 400, "Hand off as issues", "Once decided, mark the next steps on this board and create issues from them. One owner each.", { width: 520, height: 160, color: "emerald" }),
    ],
    issueKeys: ["dec-handoff"],
  },
];
