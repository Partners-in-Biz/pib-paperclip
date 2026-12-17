import { keysOf, column, node } from "./planning-canvas-blueprint-kit.js";
import type { PlanningCanvasBlueprint } from "./planning-canvas-blueprints.js";
import type { CanvasNodeColor, PlanningCanvasItemInput } from "./types/planning-canvas.js";

/**
 * The nine AI playbooks (plan PAR-14257 D 18, B.5): a playbook is a template that
 * contains one `flow` node. Each has framed working areas with prompt stickies and a
 * flow of 3 to 8 steps that tells the agent what to fill in on this board.
 *
 * Rules every flow step keeps (a test asserts them): it names board areas, never people
 * or outside tools; it asks only for reads and board writes; it never sends, publishes or
 * pays; and the flow names no `agentId` (the runner picks the agent when they confirm).
 */

export const PLANNING_CANVAS_PLAYBOOK_IDS = [
  "playbook_planning",
  "playbook_product_development",
  "playbook_rapid_prototyping",
  "playbook_competitor_analysis",
  "playbook_process_transformation",
  "playbook_research_synthesis",
  "playbook_technical_architecture",
  "playbook_brand_campaigns",
  "playbook_service_blueprints",
] as const;

type Area = [title: string, color: CanvasNodeColor, stickies: Array<[title: string, prompt: string]>];

interface PlaybookSpec {
  id: (typeof PLANNING_CANVAS_PLAYBOOK_IDS)[number];
  prefix: string;
  title: string;
  description: string;
  flowTitle: string;
  steps: string[];
  /** Working areas, top to bottom, two per row. The last one is "Next steps": its stickies are the marked nodes. */
  areas: Area[];
}

const AREA_WIDTH = 520;
const AREA_GAP = 40;
const FLOW_HEIGHT = 300;

function build(spec: PlaybookSpec): PlanningCanvasBlueprint {
  const items: PlanningCanvasItemInput[] = [
    {
      ...node("sticky", `${spec.prefix}-flow`, 0, 0, spec.flowTitle, "", { width: AREA_WIDTH * 2 + AREA_GAP, height: FLOW_HEIGHT, color: "violet" }),
      kind: "flow",
      data: { title: spec.flowTitle, steps: spec.steps },
    } as PlanningCanvasItemInput,
  ];
  let y = FLOW_HEIGHT + AREA_GAP;
  let rowHeight = 0;
  let nextKeys: string[] = [];
  spec.areas.forEach(([title, color, stickies], i) => {
    const col = i % 2;
    const rows = stickies.map(([stickyTitle, prompt], j): [string, string, string] => [`${spec.prefix}-a${i + 1}-s${j + 1}`, stickyTitle, prompt]);
    items.push(...column(`${spec.prefix}-a${i + 1}`, col * (AREA_WIDTH + AREA_GAP), y, title, color, rows));
    rowHeight = Math.max(rowHeight, 80 + Math.ceil(stickies.length / 2) * 150);
    if (i === spec.areas.length - 1) nextKeys = keysOf(rows);
    if (col === 1) {
      y += rowHeight + AREA_GAP;
      rowHeight = 0;
    }
  });
  return { id: spec.id, category: "playbook", title: spec.title, description: spec.description, items, issueKeys: nextKeys };
}

const NEXT = (...rows: Array<[string, string]>): Area => ["Next steps", "emerald", rows];

const SPECS: PlaybookSpec[] = [
  {
    id: "playbook_planning",
    prefix: "pl",
    title: "Planning playbook",
    description: "Goal, current state, options and a plan. The agent drafts each area; you decide. Next steps become issues.",
    flowTitle: "Draft the plan",
    steps: [
      "Read the \"Goal\" area and restate the goal in one sentence on its first sticky.",
      "Read the \"Where we are\" area and fill each sticky with the facts already on this board; mark gaps as open questions.",
      "Read the \"Options\" area and write two or three options, each with a plain-words cost and risk.",
      "Read the \"Risks\" area and list what could stop the plan, with one mitigation each.",
      "Fill the \"Next steps\" area with three concrete steps, each one small enough to finish in a week.",
    ],
    areas: [
      ["Goal", "blue", [["Outcome", "What is different when this succeeds?"], ["Why now", "What changes if we wait?"], ["Success measure", "One number: baseline, target, date."], ["Out of scope", "What we are not doing."]]],
      ["Where we are", "yellow", [["Facts", "What we know for certain."], ["Assumptions", "What we are treating as true."], ["Constraints", "Time, budget, people, rules."], ["Open questions", "What we still need to find out."]]],
      ["Options", "slate", [["Option A", "What it is, what it costs, what could go wrong."], ["Option B", "What it is, what it costs, what could go wrong."], ["Do nothing", "What happens if we leave it."], ["Pick", "The option we choose and why."]]],
      ["Risks", "rose", [["Risk 1", "What could stop us, and the mitigation."], ["Risk 2", "What could stop us, and the mitigation."], ["Risk 3", "What could stop us, and the mitigation."], ["Dependency", "What we wait on, and from whom."]]],
      NEXT(["Step 1", "First move and its owner."], ["Step 2", "Second move and its owner."], ["Step 3", "Third move and its owner."]),
    ],
  },
  {
    id: "playbook_product_development",
    prefix: "pd",
    title: "Product development playbook",
    description: "Problem, users, solution, scope and launch plan for one product bet. Next steps become issues.",
    flowTitle: "Shape the product bet",
    steps: [
      "Read the \"Problem\" area and tighten each sticky to one plain sentence.",
      "Read the \"Users\" area and describe the main user, the job they need done and what they do today.",
      "Fill the \"Solution\" area with the smallest version that solves the problem, and list what it leaves out.",
      "Read the \"Scope and metrics\" area and set a must-have list, a later list and one success metric.",
      "Read the \"Launch plan\" area and draft the stages: who gets it first, what we watch, when we decide to go on.",
      "Fill the \"Next steps\" area with the first three build tasks.",
    ],
    areas: [
      ["Problem", "rose", [["Pain", "What goes wrong for people today?"], ["Evidence", "What on this board shows it is real?"], ["Cost", "What does it cost them or us?"], ["Why us", "Why are we placed to fix it?"]]],
      ["Users", "blue", [["Main user", "Who they are and what they care about."], ["Job to be done", "What they are trying to get done."], ["Today", "How they cope now."], ["Edge users", "Who else is touched."]]],
      ["Solution", "yellow", [["Core idea", "The one thing the product does."], ["Smallest version", "What ships first."], ["Left out", "What waits."], ["Riskiest guess", "The belief that must be true."]]],
      ["Scope and metrics", "slate", [["Must have", "Without these it does not work."], ["Later", "Good, but not first."], ["Success metric", "Baseline, target, date."], ["Guardrail", "What must not get worse."]]],
      ["Launch plan", "amber", [["First group", "Who gets it first."], ["What we watch", "The numbers and the notes."], ["Go or stop", "The rule for going wider."], ["Rollback", "How we undo it."]]],
      NEXT(["Build task 1", "Slice of a day or two."], ["Build task 2", "Slice of a day or two."], ["Build task 3", "Slice of a day or two."]),
    ],
  },
  {
    id: "playbook_rapid_prototyping",
    prefix: "rp",
    title: "Rapid prototyping playbook",
    description: "Question, a quick prototype plan, test script and what we learned. Next steps become issues.",
    flowTitle: "Plan the prototype",
    steps: [
      "Read the \"Question to answer\" area and reduce it to one question that a prototype can settle.",
      "Fill the \"Prototype\" area with the cheapest thing that could answer it: screens, steps and fake data.",
      "Read the \"Test plan\" area and write a short script of tasks and what to watch for.",
      "Fill the \"Success signals\" area with what counts as a yes, a no and a not sure.",
      "Fill the \"Next steps\" area with the three tasks needed to build and run the test.",
    ],
    areas: [
      ["Question to answer", "blue", [["Question", "The one thing we need to learn."], ["Why it matters", "What decision waits on it."], ["Belief to test", "What we think is true."], ["Time box", "How long we spend."]]],
      ["Prototype", "yellow", [["Form", "Paper, clickable screens or a working slice."], ["Key screens", "The three to five moments that matter."], ["Fake or real", "What is faked and what is real."], ["Out of the prototype", "What we leave out."]]],
      ["Test plan", "slate", [["Who", "The kind of person to test with."], ["Tasks", "What we ask them to do."], ["Watch for", "Where we expect trouble."], ["Notes", "What we record."]]],
      ["Success signals", "emerald", [["Yes if", "What we see when the idea works."], ["No if", "What we see when it fails."], ["Not sure if", "What needs a second round."], ["What we learned", "Filled in after the test."]]],
      NEXT(["Build the prototype", "What is made and by when."], ["Run the test", "Sessions and notes."], ["Write up the result", "Yes, no or change, and why."]),
    ],
  },
  {
    id: "playbook_competitor_analysis",
    prefix: "ca",
    title: "Competitor analysis playbook",
    description: "Who we compare, a feature and price table, strengths, gaps and a response. Next steps become issues.",
    flowTitle: "Compare the field",
    steps: [
      "Read the \"Who we compare\" area and list the competitors and the nearest alternatives from the notes on this board.",
      "Fill the \"What they offer\" area with each one's offer, audience and price as far as the board notes show.",
      "Fill the \"Strengths\" area with what each does better than us, and mark any claim with no source as unconfirmed.",
      "Fill the \"Gaps\" area with what nobody does well, and where we could stand out.",
      "Fill the \"Our response\" area with two or three moves, each with the risk of making it.",
      "Fill the \"Next steps\" area with the three follow-up checks.",
    ],
    areas: [
      ["Who we compare", "blue", [["Direct", "Same offer, same buyer."], ["Indirect", "Different offer, same need."], ["Do it yourself", "What buyers do without anyone."], ["Newcomers", "Who is arriving."]]],
      ["What they offer", "yellow", [["Offer", "What they sell."], ["Audience", "Who they sell to."], ["Price", "What the board notes show."], ["Positioning", "How they describe themselves."]]],
      ["Strengths", "emerald", [["Where they win", "What they do better than us."], ["Why buyers pick them", "The reason given in the notes."], ["Proof", "The source on this board."], ["Unconfirmed", "Claims we have no source for."]]],
      ["Gaps", "rose", [["Unserved need", "What nobody does well."], ["Weak spot", "Where they are slow or costly."], ["Our edge", "Where we could stand out."], ["Open question", "What we still need to check."]]],
      ["Our response", "amber", [["Move 1", "What we do and the risk."], ["Move 2", "What we do and the risk."], ["Hold", "What we choose not to copy."], ["Watch", "What would change our mind."]]],
      NEXT(["Check 1", "A claim to confirm."], ["Check 2", "A claim to confirm."], ["Check 3", "A claim to confirm."]),
    ],
  },
  {
    id: "playbook_process_transformation",
    prefix: "pt",
    title: "Process transformation playbook",
    description: "Today's process, pain points, the redesigned process and a change plan. Next steps become issues.",
    flowTitle: "Redesign the process",
    steps: [
      "Read the \"Process today\" area and write each step as one sticky, in order, with who or what does it.",
      "Fill the \"Pain points\" area with where work waits, repeats or goes wrong, tied to the step that causes it.",
      "Fill the \"Redesign\" area with the new process: fewer steps, clear owners and where an agent can help.",
      "Read the \"Controls\" area and write which steps a person must approve and what they check.",
      "Fill the \"Change plan\" area with how we move from the old process to the new one in stages.",
      "Fill the \"Next steps\" area with the first three changes.",
    ],
    areas: [
      ["Process today", "slate", [["Start", "What kicks it off."], ["Middle steps", "The steps, in order."], ["Hand-offs", "Where work changes hands."], ["End", "What done looks like."]]],
      ["Pain points", "rose", [["Waiting", "Where work sits idle."], ["Rework", "Where work is done twice."], ["Errors", "Where mistakes get in."], ["Cost", "Hours or money lost."]]],
      ["Redesign", "yellow", [["New flow", "The redesigned steps."], ["Removed", "Steps we drop."], ["Automated", "Steps an agent can draft."], ["Owner", "Who is accountable for each step."]]],
      ["Controls", "amber", [["Approvals", "What a person must approve."], ["Checks", "What is checked before it moves on."], ["Exceptions", "What leaves the normal path."], ["Measures", "How we know it works."]]],
      ["Change plan", "blue", [["Pilot", "Where we try it first."], ["Training", "What people need to learn."], ["Switch over", "When the old process stops."], ["Fall back", "How we return if it fails."]]],
      NEXT(["Change 1", "First change and its owner."], ["Change 2", "Second change and its owner."], ["Change 3", "Third change and its owner."]),
    ],
  },
  {
    id: "playbook_research_synthesis",
    prefix: "rs",
    title: "Research synthesis playbook",
    description: "Raw notes, themes, insights and recommendations from a round of research. Next steps become issues.",
    flowTitle: "Synthesise the research",
    steps: [
      "Read the \"Raw notes\" area and tidy each note into one observation per sticky; keep the participant's own words in quotes.",
      "Group the observations into themes in the \"Themes\" area and count how many notes sit behind each theme.",
      "Fill the \"Insights\" area with what each theme means, written as a plain statement and not a quote.",
      "Fill the \"Recommendations\" area with the change each insight asks for, ranked by how many notes support it.",
      "Fill the \"Next steps\" area with the three follow-ups, and flag any claim that rests on fewer than three notes.",
    ],
    areas: [
      ["Raw notes", "yellow", [["Observation", "One thing that was said or done."], ["Observation", "One thing that was said or done."], ["Quote", "A line in the participant's words."], ["Surprise", "Something we did not expect."]]],
      ["Themes", "blue", [["Theme 1", "Name, and how many notes."], ["Theme 2", "Name, and how many notes."], ["Theme 3", "Name, and how many notes."], ["Outliers", "Notes that fit no theme."]]],
      ["Insights", "violet", [["Insight 1", "What the theme means."], ["Insight 2", "What the theme means."], ["Insight 3", "What the theme means."], ["Confidence", "How sure we are and why."]]],
      ["Recommendations", "emerald", [["Change 1", "What to change and the insight behind it."], ["Change 2", "What to change and the insight behind it."], ["Change 3", "What to change and the insight behind it."], ["Leave alone", "What works and should stay."]]],
      NEXT(["Follow-up 1", "A question to close."], ["Follow-up 2", "A question to close."], ["Follow-up 3", "A question to close."]),
    ],
  },
  {
    id: "playbook_technical_architecture",
    prefix: "ta",
    title: "Technical architecture playbook",
    description: "Requirements, components, decisions, risks and a build plan for one system. Next steps become issues.",
    flowTitle: "Draft the architecture",
    steps: [
      "Read the \"Requirements\" area and write what the system must do, how fast, how safely and for how many users.",
      "Fill the \"Components\" area with the main parts, what each one owns and what it talks to.",
      "Fill the \"Decisions\" area with each choice, the options weighed and the reason for the pick.",
      "Fill the \"Risks\" area with what could break, how we would notice and how we would recover.",
      "Fill the \"Rollout\" area with the order of work, a safe switch-on and a way back.",
      "Fill the \"Next steps\" area with the first three build tasks.",
    ],
    areas: [
      ["Requirements", "blue", [["Must do", "The behaviour the system needs."], ["Speed and size", "Load, delay and data volume."], ["Safety", "Access, privacy and audit."], ["Limits", "Budget, stack and deadline."]]],
      ["Components", "yellow", [["Entry point", "Where requests arrive."], ["Core service", "The main logic and what it owns."], ["Data store", "What is kept and for how long."], ["Outside links", "What it reads from other systems."]]],
      ["Decisions", "slate", [["Decision 1", "Options weighed and the pick."], ["Decision 2", "Options weighed and the pick."], ["Decision 3", "Options weighed and the pick."], ["Revisit if", "What would reopen a decision."]]],
      ["Risks", "rose", [["Failure mode 1", "What breaks and how we notice."], ["Failure mode 2", "What breaks and how we notice."], ["Data risk", "What could be lost or exposed."], ["Recovery", "How we get back."]]],
      ["Rollout", "amber", [["Order of work", "What is built first."], ["Switch on", "Flag or staged release."], ["Check", "What we test and watch."], ["Way back", "How we undo it."]]],
      NEXT(["Build task 1", "Slice of a day or two."], ["Build task 2", "Slice of a day or two."], ["Build task 3", "Slice of a day or two."]),
    ],
  },
  {
    id: "playbook_brand_campaigns",
    prefix: "bc",
    title: "Brand campaign playbook",
    description: "Goal, audience, message, ideas and a plan for one campaign. Nothing goes out from the board. Next steps become issues.",
    flowTitle: "Draft the campaign",
    steps: [
      "Read the \"Goal\" area and restate the campaign goal as one measurable outcome.",
      "Read the \"Audience\" area and describe the main audience, what they want and what they doubt.",
      "Fill the \"Message\" area with one core line, three supporting points and the tone to use.",
      "Fill the \"Ideas\" area with three campaign ideas, each with the hook and the format.",
      "Fill the \"Plan\" area with stages, the order of work and how success is measured.",
      "Fill the \"Next steps\" area with the first three tasks. Leave every approval to a person; draft nothing as final.",
    ],
    areas: [
      ["Goal", "blue", [["Outcome", "What the campaign must achieve."], ["Measure", "Number, baseline, date."], ["Budget", "The limit we work within."], ["Window", "Start and end."]]],
      ["Audience", "yellow", [["Who", "The main audience."], ["Want", "What they are after."], ["Doubt", "What holds them back."], ["Where they look", "Where they spend their attention."]]],
      ["Message", "violet", [["Core line", "The one thing we say."], ["Proof point", "Why they should believe it."], ["Tone", "How we sound."], ["Avoid", "What we never say."]]],
      ["Ideas", "emerald", [["Idea 1", "Hook and format."], ["Idea 2", "Hook and format."], ["Idea 3", "Hook and format."], ["Pick", "The idea we run and why."]]],
      ["Plan", "slate", [["Stages", "Teaser, launch, follow-through."], ["Assets needed", "What must be made."], ["Approvals", "What a person signs off."], ["Results", "How we read the numbers."]]],
      NEXT(["Task 1", "First piece of work."], ["Task 2", "Second piece of work."], ["Task 3", "Third piece of work."]),
    ],
  },
  {
    id: "playbook_service_blueprints",
    prefix: "sb",
    title: "Service blueprint playbook",
    description: "Customer steps, front stage, back stage, support and the weak points of one service. Next steps become issues.",
    flowTitle: "Map the service",
    steps: [
      "Read the \"Customer steps\" area and write each step the customer takes, in order, one per sticky.",
      "Fill the \"Front stage\" area with what the customer sees or hears from us at each step.",
      "Fill the \"Back stage\" area with the work behind each step that the customer does not see.",
      "Fill the \"Support\" area with the tools, data and teams each back stage task needs, in plain words.",
      "Fill the \"Weak points\" area with where the service waits, fails or confuses, tied to a step.",
      "Fill the \"Next steps\" area with the three fixes that matter most.",
    ],
    areas: [
      ["Customer steps", "blue", [["Find", "How they learn of us."], ["Choose", "How they decide."], ["Use", "What they do with the service."], ["Follow up", "What happens after."]]],
      ["Front stage", "yellow", [["Touchpoint 1", "What the customer sees or hears."], ["Touchpoint 2", "What the customer sees or hears."], ["Touchpoint 3", "What the customer sees or hears."], ["Promise", "What we say we will do."]]],
      ["Back stage", "slate", [["Task 1", "Work the customer does not see."], ["Task 2", "Work the customer does not see."], ["Task 3", "Work the customer does not see."], ["Hand-off", "Where one team passes work on."]]],
      ["Support", "violet", [["Teams", "Who is involved."], ["Data", "What information is needed."], ["Systems", "What the work runs on."], ["Rules", "Policy that shapes the work."]]],
      ["Weak points", "rose", [["Wait", "Where the customer waits."], ["Failure", "Where it goes wrong."], ["Confusion", "Where they get lost."], ["Cost", "Where we spend too much."]]],
      NEXT(["Fix 1", "What to change and where."], ["Fix 2", "What to change and where."], ["Fix 3", "What to change and where."]),
    ],
  },
];

export const PLANNING_CANVAS_PLAYBOOKS: readonly PlanningCanvasBlueprint[] = SPECS.map(build);
