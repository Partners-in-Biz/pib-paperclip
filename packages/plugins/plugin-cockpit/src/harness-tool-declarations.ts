/**
 * Declarations of the Cockpit's harness-friction and prompt/harness audit
 * tools (`partnersinbiz.cockpit:report-harness-friction` and
 * `partnersinbiz.cockpit:harness-audit`). No worker imports so the manifest
 * can load them directly.
 */
import type { JsonSchema, PluginToolDeclaration } from "@paperclipai/plugin-sdk";
import { FRICTION_KINDS, FRICTION_LIMITS } from "./harness-audit-model.js";

function schema(required: string[], properties: Record<string, JsonSchema>): JsonSchema {
  return { type: "object", required, properties, additionalProperties: false };
}

export const HARNESS_TOOL_NAMES = {
  reportFriction: "report-harness-friction",
  audit: "harness-audit",
} as const;

export const HARNESS_TOOLS: PluginToolDeclaration[] = [
  {
    name: HARNESS_TOOL_NAMES.reportFriction,
    displayName: "Report harness friction",
    description:
      "Report a problem with your task environment, tools, credentials, limits, or instructions during an unattended run (for example: a missing file, a credential that failed silently, a tool that returned no error on failure, an overly narrow tool, contradictory skill rules, or a tight timeout/budget). Deduplicated by fingerprint so repeated hits count occurrences without noise. The Operator and Reflection Coach review these in harness-audit and the weekly retro.",
    parametersSchema: schema(["kind", "summary"], {
      kind: {
        type: "string",
        enum: [...FRICTION_KINDS],
        description:
          "Category of friction: missing_file, broken_credential, silent_tool_failure, narrow_tool, contradictory_instruction, budget_or_timeout, or other.",
      },
      summary: {
        type: "string",
        maxLength: FRICTION_LIMITS.summaryMax,
        description: "One clear sentence describing what failed or got in the way and what you expected.",
      },
      toolOrSkill: {
        type: "string",
        maxLength: FRICTION_LIMITS.toolOrSkillMax,
        description: "The tool name (e.g. partnersinbiz.crm:get-company) or skill slug (e.g. pib-company-os) involved, if applicable.",
      },
      issueId: {
        type: "string",
        maxLength: FRICTION_LIMITS.issueIdMax,
        description: "The issue id or identifier you were working on when you hit this friction (optional).",
      },
      evidence: {
        type: "string",
        maxLength: FRICTION_LIMITS.evidenceMax,
        description: "Short redacted excerpt of the error, command, or contradictory lines. Never include secrets or tokens.",
      },
    }),
  },
  {
    name: HARNESS_TOOL_NAMES.audit,
    displayName: "Harness & prompt audit",
    description:
      "Audit the company's agent harness and prompts for anti-patterns (verification rituals, uncalibrated effort boosters, outdated reasoning scaffolds, per-step review mandates, mandatory specialist delegation, over-prescriptive step lists without done criteria) and summarize recent unattended friction reports from report-harness-friction. Use in the weekly retro or before pruning skills.",
    parametersSchema: schema([], {
      since: {
        type: "string",
        description: "Optional ISO timestamp (e.g. 2026-12-01T00:00:00Z) to filter recent friction reports.",
      },
      text: {
        type: "string",
        maxLength: 40_000,
        description: "Optional extra prompt or skill markdown to audit alongside the Cockpit's shipped skills.",
      },
      label: {
        type: "string",
        maxLength: 80,
        description: "Label for the custom text when text is provided (default: custom).",
      },
    }),
  },
];
