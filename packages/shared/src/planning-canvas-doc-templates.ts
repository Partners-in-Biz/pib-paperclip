/**
 * Built-in doc templates for markdown nodes (PAR-14257 plan D 12a; PAR-19778). Each one is plain markdown
 * with no raw HTML, so it renders through the same safe path as any other markdown node. They are not
 * board templates (`planning-canvas-templates.ts`): inserting one adds a single markdown node.
 */

export const PLANNING_CANVAS_DOC_TEMPLATE_IDS = ["meeting-notes", "one-pager", "prd", "retro-summary"] as const;
export type PlanningCanvasDocTemplateId = (typeof PLANNING_CANVAS_DOC_TEMPLATE_IDS)[number];

export interface PlanningCanvasDocTemplate {
  id: PlanningCanvasDocTemplateId;
  name: string;
  description: string;
  markdown: string;
}

export const PLANNING_CANVAS_DOC_TEMPLATES: readonly PlanningCanvasDocTemplate[] = [
  {
    id: "meeting-notes",
    name: "Meeting notes",
    description: "Attendees, agenda, decisions and action items.",
    markdown: [
      "# Meeting notes",
      "",
      "**Date:** ",
      "**Attendees:** ",
      "",
      "## Agenda",
      "- ",
      "",
      "## Discussion",
      "- ",
      "",
      "## Decisions",
      "- ",
      "",
      "## Action items",
      "| Owner | Action | Due |",
      "| --- | --- | --- |",
      "|  |  |  |",
    ].join("\n"),
  },
  {
    id: "one-pager",
    name: "One-pager",
    description: "The idea on one page: problem, solution, ask.",
    markdown: [
      "# One-pager",
      "",
      "## Problem",
      "What hurts, and for whom?",
      "",
      "## Solution",
      "What we will do about it.",
      "",
      "## Why now",
      "- ",
      "",
      "## Risks",
      "- ",
      "",
      "## The ask",
      "What we need, from whom, by when.",
    ].join("\n"),
  },
  {
    id: "prd",
    name: "PRD",
    description: "Product requirements: goals, users, requirements, open questions.",
    markdown: [
      "# Product requirements",
      "",
      "## Goal",
      "One sentence on the outcome.",
      "",
      "## Users",
      "- ",
      "",
      "## Requirements",
      "1. ",
      "",
      "## Out of scope",
      "- ",
      "",
      "## Success measures",
      "| Measure | Target |",
      "| --- | --- |",
      "|  |  |",
      "",
      "## Open questions",
      "- ",
    ].join("\n"),
  },
  {
    id: "retro-summary",
    name: "Retro summary",
    description: "What went well, what did not, and what we change.",
    markdown: [
      "# Retro summary",
      "",
      "## What went well",
      "- ",
      "",
      "## What did not go well",
      "- ",
      "",
      "## What we will change",
      "- [ ] ",
      "",
      "## Shout-outs",
      "- ",
    ].join("\n"),
  },
];

/** The doc template with `id`, or undefined. */
export function getPlanningCanvasDocTemplate(id: string): PlanningCanvasDocTemplate | undefined {
  return PLANNING_CANVAS_DOC_TEMPLATES.find((t) => t.id === id);
}
