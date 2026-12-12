/**
 * Runtime handlers for `report-harness-friction` and `harness-audit`.
 * Stores friction reports in company-scoped plugin state (no DB migration
 * required; ships src-only).
 */
import crypto from "node:crypto";
import type { ToolResult, ToolRunContext } from "@paperclipai/plugin-sdk";
import type { Env } from "./env.js";
import {
  auditSkills,
  isFrictionKind,
  summarizeFriction,
  upsertFrictionReport,
  type HarnessFrictionReport,
} from "./harness-audit-model.js";
import { HARNESS_TOOL_NAMES } from "./harness-tool-declarations.js";
import { SKILLS } from "./skills.js";

const FRICTION_NAMESPACE = "harness-friction";
const FRICTION_STATE_KEY = "reports";

export const HARNESS_TOOL_SET = new Set<string>(Object.values(HARNESS_TOOL_NAMES));

async function loadReports(env: Env, companyId: string): Promise<HarnessFrictionReport[]> {
  const raw = await env.ctx.state.get({
    scopeKind: "company",
    scopeId: companyId,
    namespace: FRICTION_NAMESPACE,
    stateKey: FRICTION_STATE_KEY,
  });
  return Array.isArray(raw) ? (raw as HarnessFrictionReport[]) : [];
}

async function saveReports(env: Env, companyId: string, reports: HarnessFrictionReport[]): Promise<void> {
  await env.ctx.state.set(
    {
      scopeKind: "company",
      scopeId: companyId,
      namespace: FRICTION_NAMESPACE,
      stateKey: FRICTION_STATE_KEY,
    },
    reports,
  );
}

export async function runHarnessTool(
  env: Env,
  name: string,
  params: unknown,
  run: ToolRunContext,
): Promise<ToolResult> {
  const input = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;

  if (name === HARNESS_TOOL_NAMES.reportFriction) {
    if (!isFrictionKind(input.kind)) {
      return { error: `Invalid kind. Expected one of: missing_file, broken_credential, silent_tool_failure, narrow_tool, contradictory_instruction, budget_or_timeout, other.` };
    }
    if (typeof input.summary !== "string" || !input.summary.trim()) {
      return { error: "summary is required." };
    }
    const existing = await loadReports(env, run.companyId);
    const { reports, report, deduplicated } = upsertFrictionReport(
      existing,
      {
        kind: input.kind,
        summary: input.summary,
        toolOrSkill: typeof input.toolOrSkill === "string" ? input.toolOrSkill : null,
        issueId: typeof input.issueId === "string" ? input.issueId : null,
        evidence: typeof input.evidence === "string" ? input.evidence : null,
        agentId: run.agentId ?? null,
        nowIso: env.now().toISOString(),
      },
      () => `hf_${crypto.randomBytes(6).toString("hex")}`,
    );
    await saveReports(env, run.companyId, reports);
    return {
      content: deduplicated
        ? `Updated harness friction ${report.id} (${report.kind}, occurrences: ${report.occurrences}).`
        : `Recorded harness friction ${report.id} (${report.kind}).`,
      data: { report, deduplicated },
    };
  }

  if (name === HARNESS_TOOL_NAMES.audit) {
    const since = typeof input.since === "string" && input.since.trim() ? input.since.trim() : null;
    const reports = await loadReports(env, run.companyId);
    const friction = summarizeFriction(reports, since);

    const targets: Array<{ slug: string; text: string }> = SKILLS.map((s) => ({
      slug: s.slug ?? s.skillKey,
      text: s.markdown ?? "",
    }));
    if (typeof input.text === "string" && input.text.trim()) {
      const label = typeof input.label === "string" && input.label.trim() ? input.label.trim() : "custom";
      targets.push({ slug: label, text: input.text });
    }
    const promptAudit = auditSkills(targets);

    const lines = [
      `Harness audit: ${promptAudit.skillsAudited} skill(s) scanned, ${promptAudit.totalFindings} prompt finding(s); ${friction.uniqueReports} friction report(s) (${friction.totalOccurrences} total occurrences).`,
    ];
    if (friction.topTargets.length > 0) {
      lines.push(
        `Top friction targets: ${friction.topTargets.slice(0, 5).map((t) => `${t.target} (${t.count})`).join(", ")}.`,
      );
    }
    if (promptAudit.totalFindings > 0) {
      const ruleSummary = Object.entries(promptAudit.byRule)
        .map(([r, c]) => `${r}: ${c}`)
        .join(", ");
      lines.push(`Prompt anti-patterns: ${ruleSummary}.`);
    }

    return {
      content: lines.join(" "),
      data: {
        friction,
        promptAudit,
      },
    };
  }

  return { error: `Unknown harness tool: ${name}` };
}
