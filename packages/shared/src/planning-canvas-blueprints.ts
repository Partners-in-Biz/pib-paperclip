import { z } from "zod";
import type { CanvasNodeColor, CanvasShapeVariant, PlanningCanvasItemInput, PlanningCanvasTableColumnType } from "./types/planning-canvas.js";
import { planningCanvasItemKeySchema } from "./validators/planning-canvas.js";

/**
 * Planning Canvas blueprints (plan PAR-13925 G, J.4, Q11; C14). Seven built-in
 * boards. Applying one (`POST /companies/:companyId/planning-canvases/from-blueprint`)
 * creates a personal board with these items, an optional parent issue and one
 * issue per chosen marked node, and turns those nodes into `issue` cards.
 * Saved and company templates are cut (plan section N).
 */

export const PLANNING_CANVAS_BLUEPRINT_IDS = [
  "sprint_plan",
  "okr_workshop",
  "roadmap",
  "retro",
  "launch_checklist",
  "agent_workflow_map",
  "ninety_day_sprint",
  "ai_initiative_plan",
  "technical_solution_design",
  "ux_research",
  "org_plan",
] as const;
export type PlanningCanvasBlueprintId = (typeof PLANNING_CANVAS_BLUEPRINT_IDS)[number];

/** J.4 batch bucket: issues one apply may create, the parent included. */
export const PLANNING_CANVAS_BLUEPRINT_ISSUES_PER_CALL_MAX = 50;

/** Gallery category (plan PAR-14257 D 18): a `playbook` is a fuller, opinionated process board. */
export type PlanningCanvasBlueprintCategory = "blueprint" | "playbook";

export interface PlanningCanvasBlueprint {
  id: PlanningCanvasBlueprintId;
  category: PlanningCanvasBlueprintCategory;
  title: string;
  description: string;
  items: PlanningCanvasItemInput[];
  /** The marked nodes: each may become an issue. All of them by default. */
  issueKeys: string[];
}

type NodeOpts = { color?: CanvasNodeColor; width?: number; height?: number; shape?: CanvasShapeVariant };

function node(kind: "frame" | "sticky" | "text" | "shape", key: string, x: number, y: number, title: string, content: string, opts: NodeOpts = {}): PlanningCanvasItemInput {
  const frame = kind === "frame";
  return {
    itemType: "node",
    key,
    kind,
    x,
    y,
    width: opts.width ?? (frame ? 760 : 220),
    height: opts.height ?? (frame ? 420 : 120),
    zIndex: frame ? 0 : 1,
    color: opts.color ?? (frame ? "slate" : "yellow"),
    title,
    content,
    ...(opts.shape ? { shape: opts.shape } : {}),
  };
}

function edge(key: string, fromKey: string, toKey: string, label?: string): PlanningCanvasItemInput {
  return { itemType: "connector", key, fromKey, toKey, ...(label ? { label } : {}) };
}

/** Stickies laid out in a frame, two per row. */
function column(frameKey: string, x: number, y: number, title: string, color: CanvasNodeColor, stickies: Array<[key: string, title: string, content: string]>) {
  const height = 80 + Math.ceil(stickies.length / 2) * 150;
  return [
    node("frame", frameKey, x, y, title, "", { width: 520, height }),
    ...stickies.map(([key, stickyTitle, content], i) => node("sticky", key, x + 20 + (i % 2) * 250, y + 60 + Math.floor(i / 2) * 150, stickyTitle, content, { color })),
  ];
}

/** A frame with a starter table inside it (`data` is the table: columns, then rows keyed by column id). */
function tableFrame(frameKey: string, x: number, y: number, title: string, columns: Array<[id: string, name: string, type: PlanningCanvasTableColumnType]>, rows: string[][]): PlanningCanvasItemInput[] {
  return [
    node("frame", frameKey, x, y, title, "", { width: 520, height: 320 }),
    {
      ...node("sticky", `${frameKey}-table`, x + 20, y + 60, title, "", { width: 480, height: 240, color: "slate" }),
      kind: "table",
      data: {
        columns: columns.map(([id, name, type]) => ({ id, name, type })),
        rows: rows.map((cells, i) => ({ id: `r${i + 1}`, cells: Object.fromEntries(columns.map(([id], c) => [id, cells[c] ?? ""])) })),
      },
    } as PlanningCanvasItemInput,
  ];
}

const keysOf = (rows: Array<[string, string, string]>) => rows.map(([key]) => key);

const SPRINT_COMMITTED: Array<[string, string, string]> = [
  ["story-1", "Story 1", "As a user, I can ... so that ...\nAcceptance: ..."],
  ["story-2", "Story 2", "As a user, I can ... so that ...\nAcceptance: ..."],
  ["story-3", "Story 3", "As a user, I can ... so that ...\nAcceptance: ..."],
  ["story-4", "Story 4", "As a user, I can ... so that ...\nAcceptance: ..."],
];
const OKR_INITIATIVES: Array<[string, string, string]> = [
  ["init-1", "Initiative for KR 1", "What we will do to move key result 1."],
  ["init-2", "Initiative for KR 2", "What we will do to move key result 2."],
  ["init-3", "Initiative for KR 3", "What we will do to move key result 3."],
];
const ROADMAP_NOW: Array<[string, string, string]> = [
  ["now-1", "Now: first bet", "Problem, outcome, owner."],
  ["now-2", "Now: second bet", "Problem, outcome, owner."],
];
const RETRO_ACTIONS: Array<[string, string, string]> = [
  ["action-1", "Action 1", "One change we will make next sprint, and who owns it."],
  ["action-2", "Action 2", "One change we will make next sprint, and who owns it."],
  ["action-3", "Action 3", "One change we will make next sprint, and who owns it."],
];
const LAUNCH_BEFORE: Array<[string, string, string]> = [
  ["before-qa", "Final QA pass", "Test the main journeys on desktop and mobile."],
  ["before-docs", "Docs and help pages", "Update the docs and the changelog."],
  ["before-comms", "Launch announcement", "Draft the email, post and in-app note."],
  ["before-rollback", "Rollback plan", "Write down how to undo the launch."],
];
const LAUNCH_DAY: Array<[string, string, string]> = [
  ["day-ship", "Ship it", "Release and confirm it is live."],
  ["day-monitor", "Watch errors and metrics", "Check errors, latency and sign-ups for the first hours."],
];
const LAUNCH_AFTER: Array<[string, string, string]> = [
  ["after-feedback", "Collect feedback", "Gather what users say in the first week."],
  ["after-review", "Launch review", "What worked, what did not, what next."],
];

const SPRINT_FUNNEL: Array<[string, string, string]> = [
  ["funnel-followup", "Follow-up", ""],
  ["funnel-offer", "Offer", ""],
  ["funnel-website", "Website", ""],
  ["funnel-conversion", "Conversion", ""],
];
const SPRINT_TRAFFIC: Array<[string, string, string]> = [
  ["traffic-seo", "SEO", ""],
  ["traffic-social", "Social", ""],
  ["traffic-ads", "Ads", ""],
  ["traffic-referrals", "Referrals and partners", ""],
];
const SPRINT_WEEK_LINES = [
  "Tracking, access, CRM, follow-up speed.",
  "Tracking, access, CRM, follow-up speed.",
  "Sequences, offer and pricing page, form and mobile fixes.",
  "Sequences, offer and pricing page, form and mobile fixes.",
  "Conversion fixes, reviews, Google listing.",
  "Conversion fixes, reviews, Google listing.",
  "SEO and social.",
  "SEO and social.",
  "Capped ads.",
  "Capped ads.",
  "Scale and prep the review pack.",
  "Scale and prep the review pack.",
  "Day-90 review.",
];
const SPRINT_WEEKS: Array<[string, string, string]> = SPRINT_WEEK_LINES.map((line, i) => [
  `week-${i + 1}`,
  `Week ${i + 1}: ${line}`,
  "Max 3 priorities, one owner each, issue link.",
]);
const SPRINT_REVIEWS: Array<[string, string, string]> = [
  ["review-30", "Day 30 review", "Review progress against the baseline and targets. Date: ..."],
  ["review-60", "Day 60 review", "Review progress against the baseline and targets. Date: ..."],
  ["review-90", "Day 90 review", "Full review and the review pack. Date: ..."],
];
const SPRINT_BASELINE: Array<[string, string, string]> = [
  ["setup", "Level, term, start date", "Growth Partner level, term, start date (free text)."],
  ["baseline-numbers", "Baseline numbers", "From the diagnostic."],
  ["targets", "90-day targets", "3 numbers max: metric, baseline, target."],
  ...SPRINT_REVIEWS,
];

const AGENT_STEPS: Array<[string, string, string]> = [
  ["step-research", "Research", "Agent gathers the facts and sources the work needs."],
  ["step-build", "Build", "Agent does the work and attaches the result."],
  ["step-review", "Review", "Reviewer agent checks the result against the brief."],
];

const AI_PILOT: Array<[string, string, string]> = [
  ["ai-pilot-scope", "Scope the pilot", "One team, one workflow, a start and end date."],
  ["ai-pilot-eval", "Build the evaluation set", "20 real examples with the answer a person would give."],
  ["ai-pilot-guardrails", "Set guardrails and human review", "What the AI may do alone, and what a person approves."],
  ["ai-pilot-decision", "Go or no-go review", "Compare the pilot with the success metric. Decide to roll out, change or stop."],
];
const TSD_NEXT: Array<[string, string, string]> = [
  ["tsd-spike", "Spike the riskiest part", "Prove or kill the hardest assumption first."],
  ["tsd-plan", "Break into build tasks", "Slice the chosen option into tasks of a day or two."],
  ["tsd-rollout", "Rollout and rollback plan", "Flag, migration steps and how to undo them."],
  ["tsd-tests", "Test plan", "What we test, where, and what counts as done."],
];
const UX_NEXT: Array<[string, string, string]> = [
  ["ux-recruit", "Recruit participants", "5 to 8 people from the target segment."],
  ["ux-sessions", "Run the sessions", "One script, one note taker, record with consent."],
  ["ux-synthesis", "Synthesise findings", "Group notes into themes and rank by how many people hit them."],
  ["ux-readout", "Share the readout", "Top 3 insights and the change each one asks for."],
];
const ORG_NEXT: Array<[string, string, string]> = [
  ["org-draft", "Draft the structure", "Teams, leads and reporting lines for review."],
  ["org-hiring", "Open the hires", "Write the role briefs for each open role."],
  ["org-comms", "Announce the change", "Tell each person who is affected before it is public."],
  ["org-review", "Review after 90 days", "Is the structure doing what we set out to fix?"],
];

export const PLANNING_CANVAS_BLUEPRINTS: readonly PlanningCanvasBlueprint[] = [
  {
    id: "sprint_plan",
    category: "blueprint",
    title: "Sprint plan",
    description: "Sprint goal, committed stories, backlog and risks. Committed stories become issues.",
    items: [
      node("text", "goal", 0, -140, "Sprint goal", "One sentence: what this sprint delivers and why it matters.", { width: 1060, height: 100 }),
      ...column("committed", 0, 0, "Committed", "yellow", SPRINT_COMMITTED),
      ...column("backlog", 540, 0, "Backlog (not this sprint)", "slate", [
        ["backlog-1", "Later idea", "Parked; revisit at the next planning."],
        ["backlog-2", "Later idea", "Parked; revisit at the next planning."],
      ]),
      ...column("risks", 540, 260, "Risks", "rose", [["risk-1", "Risk", "What could stop us, and what we do about it."]]),
    ],
    issueKeys: keysOf(SPRINT_COMMITTED),
  },
  {
    id: "okr_workshop",
    category: "blueprint",
    title: "OKR workshop",
    description: "One objective, three key results and an initiative for each. Initiatives become issues.",
    items: [
      node("frame", "objective-frame", 0, 0, "Objective", "", { width: 820, height: 560 }),
      node("text", "objective", 20, 60, "Objective", "Qualitative and inspiring: where we want to be by the end of the quarter.", { width: 780, height: 100 }),
      ...[1, 2, 3].flatMap((n) => [
        node("sticky", `kr-${n}`, 20 + (n - 1) * 270, 190, `Key result ${n}`, "Metric: from X to Y by <date>.", { color: "blue" }),
        node("sticky", `init-${n}`, 20 + (n - 1) * 270, 380, OKR_INITIATIVES[n - 1]![1], OKR_INITIATIVES[n - 1]![2], { color: "emerald" }),
        edge(`kr-${n}-init`, `kr-${n}`, `init-${n}`, "moved by"),
      ]),
    ],
    issueKeys: keysOf(OKR_INITIATIVES),
  },
  {
    id: "roadmap",
    category: "blueprint",
    title: "Roadmap",
    description: "Now, next and later. The bets in Now become issues.",
    items: [
      ...column("now", 0, 0, "Now", "emerald", ROADMAP_NOW),
      ...column("next", 540, 0, "Next", "blue", [
        ["next-1", "Next: bet", "Shape it before it moves to Now."],
        ["next-2", "Next: bet", "Shape it before it moves to Now."],
      ]),
      ...column("later", 1080, 0, "Later", "slate", [["later-1", "Later: idea", "A direction, not a commitment."]]),
    ],
    issueKeys: keysOf(ROADMAP_NOW),
  },
  {
    id: "retro",
    category: "blueprint",
    title: "Retro",
    description: "What went well, what to improve, and action items. Action items become issues.",
    items: [
      ...column("well", 0, 0, "Went well", "emerald", [["well-1", "Went well", ""], ["well-2", "Went well", ""]]),
      ...column("improve", 540, 0, "To improve", "rose", [["improve-1", "To improve", ""], ["improve-2", "To improve", ""]]),
      ...column("actions", 1080, 0, "Action items", "amber", RETRO_ACTIONS),
    ],
    issueKeys: keysOf(RETRO_ACTIONS),
  },
  {
    id: "launch_checklist",
    category: "blueprint",
    title: "Launch checklist",
    description: "Before launch, launch day and after. Every checklist item becomes an issue.",
    items: [
      ...column("before", 0, 0, "Before launch", "yellow", LAUNCH_BEFORE),
      ...column("day", 540, 0, "Launch day", "amber", LAUNCH_DAY),
      ...column("after", 1080, 0, "After launch", "blue", LAUNCH_AFTER),
    ],
    issueKeys: [...keysOf(LAUNCH_BEFORE), ...keysOf(LAUNCH_DAY), ...keysOf(LAUNCH_AFTER)],
  },
  {
    id: "agent_workflow_map",
    category: "blueprint",
    title: "Agent workflow map",
    description: "Trigger, agent steps, a person's approval and the outcome. Agent steps become issues to assign.",
    items: [
      node("shape", "trigger", 0, 0, "Trigger", "What starts the work: a request, a schedule or an event.", { shape: "pill", color: "slate" }),
      ...AGENT_STEPS.map(([key, title, content], i) => node("sticky", key, 280 * (i + 1), 0, title, content, { color: "violet" })),
      node("shape", "approval", 1120, 0, "Approval", "A person approves before anything goes out.", { shape: "diamond", color: "amber", height: 160 }),
      node("shape", "outcome", 1400, 0, "Outcome", "What done looks like.", { shape: "pill", color: "emerald" }),
      edge("e-trigger", "trigger", "step-research"),
      edge("e-research", "step-research", "step-build"),
      edge("e-build", "step-build", "step-review"),
      edge("e-review", "step-review", "approval"),
      edge("e-approval", "approval", "outcome", "approved"),
    ],
    issueKeys: keysOf(AGENT_STEPS),
  },
  {
    id: "ninety_day_sprint",
    category: "blueprint",
    title: "90-day sprint",
    description: "Playbook 90-day Growth Partner sprint: baseline and goals, funnel fixes, traffic, Week 1-13 priorities. Day 30/60/90 reviews become issues.",
    items: [
      // `column()` takes one colour per frame, so the review stickies get amber after the call.
      ...column("baseline", 0, 0, "Baseline and goals", "blue", SPRINT_BASELINE).map((item) =>
        item.itemType === "node" && keysOf(SPRINT_REVIEWS).includes(item.key) ? { ...item, color: "amber" as const } : item,
      ),
      ...column("funnel", 540, 0, "Funnel fixes (weeks 1 to 6, first)", "yellow", SPRINT_FUNNEL),
      ...column("traffic", 1080, 0, "Traffic (weeks 5 to 12, only after funnel fixes are live)", "yellow", SPRINT_TRAFFIC),
      ...column("weekly", 0, 560, "Weekly priorities", "yellow", SPRINT_WEEKS),
      ...column("done", 540, 560, "Done this month", "emerald", [["done-1", "Done", ""]]),
      ...column("blocked", 540, 820, "Blocked and waiting on client", "rose", [["blocked-1", "Waiting on", ""]]),
      ...column("decisions", 1080, 560, "Decisions needed", "violet", [["decision-1", "Decision", ""]]),
    ],
    issueKeys: keysOf(SPRINT_REVIEWS),
  },
  {
    id: "ai_initiative_plan",
    category: "blueprint",
    title: "AI initiative plan",
    description: "Use case, value, data readiness, risks and a pilot to go or no-go. Pilot steps become issues.",
    items: [
      ...column("ai-case", 0, 0, "Use case and value", "yellow", [
        ["ai-problem", "Problem", "What slow, costly or error-prone work is this for?"],
        ["ai-users", "Who uses it", "The team or customer, and how often."],
        ["ai-value", "Expected value", "Hours saved, revenue or quality gained."],
        ["ai-metric", "Success metric", "One number: baseline, target, date."],
      ]),
      ...tableFrame("ai-data", 540, 0, "Data and model readiness", [["item", "Item", "text"], ["status", "Status", "status"], ["owner", "Owner", "person"]], [
        ["Data source identified", "Not started", ""],
        ["Privacy and consent review", "Not started", ""],
        ["Evaluation set ready", "Not started", ""],
        ["Human review step defined", "Not started", ""],
      ]),
      ...column("ai-pilot", 0, 400, "Pilot to decision", "emerald", AI_PILOT),
      ...column("ai-risks", 540, 400, "Risks", "rose", [
        ["ai-risk-1", "Wrong or made-up answers", "How we catch it and who is told."],
        ["ai-risk-2", "Data leaves our control", "What we send, to whom, and what we never send."],
      ]),
    ],
    issueKeys: keysOf(AI_PILOT),
  },
  {
    id: "technical_solution_design",
    category: "blueprint",
    title: "Technical solution design",
    description: "Context, goals, options with a decision, a sketch of the parts and the next steps. Next steps become issues.",
    items: [
      ...column("tsd-context", 0, 0, "Context and goals", "blue", [
        ["tsd-context-1", "Context", "What exists today and why it must change."],
        ["tsd-goal", "Goals", "What must be true when this ships."],
        ["tsd-nongoal", "Non-goals", "What we will not do in this design."],
        ["tsd-constraints", "Constraints", "Deadline, budget, stack, compliance."],
      ]),
      ...tableFrame("tsd-options", 540, 0, "Options and decision", [["option", "Option", "text"], ["pros", "Pros", "text"], ["cons", "Cons", "text"], ["decision", "Decision", "status"]], [
        ["Option A", "", "", "Proposed"],
        ["Option B", "", "", "Proposed"],
        ["Do nothing", "", "", "Proposed"],
      ]),
      node("frame", "tsd-sketch", 0, 400, "Sketch of the parts", "", { width: 1060, height: 260 }),
      node("shape", "tsd-client", 40, 480, "Client", "Who or what calls it.", { shape: "pill", color: "slate", width: 220 }),
      node("shape", "tsd-service", 400, 480, "Service", "The new or changed part.", { shape: "pill", color: "blue", width: 220 }),
      node("shape", "tsd-store", 780, 480, "Data store", "What it reads and writes.", { shape: "pill", color: "emerald", width: 220 }),
      edge("tsd-e1", "tsd-client", "tsd-service", "request"),
      edge("tsd-e2", "tsd-service", "tsd-store", "reads and writes"),
      ...column("tsd-next", 0, 700, "Next steps", "emerald", TSD_NEXT),
      ...column("tsd-open", 540, 700, "Open questions and risks", "rose", [
        ["tsd-q1", "Open question", "What we still need to find out, and who answers it."],
        ["tsd-risk", "Risk", "What could break, and what we do about it."],
      ]),
    ],
    issueKeys: keysOf(TSD_NEXT),
  },
  {
    id: "ux_research",
    category: "blueprint",
    title: "UX research",
    description: "Research questions, participants, findings and insights. Next steps become issues.",
    items: [
      ...column("ux-questions", 0, 0, "Research questions", "blue", [
        ["ux-q1", "What do we need to learn?", "One question per sticky."],
        ["ux-q2", "What do we need to learn?", "One question per sticky."],
        ["ux-q3", "What decision will this inform?", "The product choice that waits on the answer."],
      ]),
      ...tableFrame("ux-participants", 540, 0, "Participants", [["name", "Participant", "text"], ["segment", "Segment", "text"], ["date", "Session date", "date"], ["status", "Status", "status"]], [
        ["P1", "", "", "Not started"],
        ["P2", "", "", "Not started"],
        ["P3", "", "", "Not started"],
        ["P4", "", "", "Not started"],
        ["P5", "", "", "Not started"],
      ]),
      ...column("ux-findings", 0, 400, "Findings (what we saw)", "yellow", [
        ["ux-finding-1", "Theme", "What happened, and how many people it happened to."],
        ["ux-finding-2", "Theme", "What happened, and how many people it happened to."],
        ["ux-finding-3", "Theme", "What happened, and how many people it happened to."],
        ["ux-quote", "Quote", "A line in the participant's own words."],
      ]),
      ...column("ux-insights", 540, 400, "Insights and next steps", "emerald", UX_NEXT),
    ],
    issueKeys: keysOf(UX_NEXT),
  },
  {
    id: "org_plan",
    category: "blueprint",
    title: "Org plan",
    description: "Goals, a sketch of the structure, roles to fill and the change steps. Change steps become issues.",
    items: [
      ...column("org-goals", 0, 0, "Why change", "blue", [
        ["org-problem", "What is not working", "Slow decisions, unclear owners, overload."],
        ["org-goal", "What good looks like", "Who owns what, and how fast we decide."],
      ]),
      node("frame", "org-chart", 540, 0, "Structure sketch", "", { width: 760, height: 300 }),
      node("shape", "org-lead", 790, 60, "Lead", "Name and role.", { shape: "pill", color: "violet", width: 240, height: 80 }),
      node("shape", "org-team-a", 560, 190, "Team A", "Lead and size.", { shape: "pill", color: "blue", width: 220, height: 80 }),
      node("shape", "org-team-b", 1040, 190, "Team B", "Lead and size.", { shape: "pill", color: "emerald", width: 220, height: 80 }),
      edge("org-e1", "org-lead", "org-team-a"),
      edge("org-e2", "org-lead", "org-team-b"),
      ...tableFrame("org-roles", 0, 340, "Roles to fill", [["role", "Role", "text"], ["team", "Team", "text"], ["owner", "Hiring owner", "person"], ["status", "Status", "status"], ["start", "Start date", "date"]], [
        ["Role 1", "Team A", "", "Not started", ""],
        ["Role 2", "Team B", "", "Not started", ""],
        ["Role 3", "", "", "Not started", ""],
      ]),
      ...column("org-next", 540, 340, "Change steps", "emerald", ORG_NEXT),
    ],
    issueKeys: keysOf(ORG_NEXT),
  },
];

export function planningCanvasBlueprint(id: string): PlanningCanvasBlueprint | null {
  return PLANNING_CANVAS_BLUEPRINTS.find((blueprint) => blueprint.id === id) ?? null;
}

/** Body of `POST .../planning-canvases/from-blueprint`. */
export const planningCanvasFromBlueprintSchema = z
  .strictObject({
    blueprintId: z.enum(PLANNING_CANVAS_BLUEPRINT_IDS),
    /** Per caller: a second call with the same key returns the same board and creates nothing. */
    idempotencyKey: z.string().min(1).max(200),
    /** Board title; the blueprint's title when left out. Also the parent issue's title. */
    title: z.string().trim().min(1).max(160).optional(),
    /** Also create one parent issue; the node issues become its children. */
    parentIssue: z.boolean().optional(),
    /** Marked nodes to turn into issues, each with an optional assignee. Left out: every marked node, unassigned. */
    issues: z
      .array(z.strictObject({ key: planningCanvasItemKeySchema, assigneeAgentId: z.string().uuid().optional() }))
      .max(PLANNING_CANVAS_BLUEPRINT_ISSUES_PER_CALL_MAX)
      .optional(),
  })
  .superRefine((body, ctx) => {
    if (!body.issues) return;
    const marked = new Set(planningCanvasBlueprint(body.blueprintId)?.issueKeys ?? []);
    const seen = new Set<string>();
    body.issues.forEach((issue, index) => {
      if (!marked.has(issue.key)) ctx.addIssue({ code: "custom", message: "not a marked node of this blueprint", path: ["issues", index, "key"] });
      if (seen.has(issue.key)) ctx.addIssue({ code: "custom", message: "duplicate key", path: ["issues", index, "key"] });
      seen.add(issue.key);
    });
  });
export type PlanningCanvasFromBlueprint = z.infer<typeof planningCanvasFromBlueprintSchema>;
