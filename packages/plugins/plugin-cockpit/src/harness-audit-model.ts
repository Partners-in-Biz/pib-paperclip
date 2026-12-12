/**
 * Pure model for unattended agent harness-friction reporting and static
 * prompt/harness anti-pattern auditing (inspired by Anthropic's
 * "Unhobbling Agent Harnesses" playbook).
 *
 * No Node or SDK runtime imports so it can be unit-tested directly and
 * shared between declarations, worker handlers, and tests.
 */

export const FRICTION_KINDS = [
  "missing_file",
  "broken_credential",
  "silent_tool_failure",
  "narrow_tool",
  "contradictory_instruction",
  "budget_or_timeout",
  "other",
] as const;

export type FrictionKind = (typeof FRICTION_KINDS)[number];

export const FRICTION_LIMITS = {
  maxReports: 200,
  summaryMax: 400,
  toolOrSkillMax: 120,
  issueIdMax: 80,
  evidenceMax: 600,
} as const;

export interface HarnessFrictionReport {
  id: string;
  fingerprint: string;
  kind: FrictionKind;
  summary: string;
  toolOrSkill: string | null;
  issueId: string | null;
  evidence: string | null;
  reportedByAgentId: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  occurrences: number;
}

export interface HarnessFrictionInput {
  kind: FrictionKind;
  summary: string;
  toolOrSkill?: string | null;
  issueId?: string | null;
  evidence?: string | null;
  agentId?: string | null;
  nowIso: string;
}

/** Stable dedup fingerprint so repeated unattended failures increment occurrences instead of flooding storage. */
export function frictionFingerprint(kind: FrictionKind, toolOrSkill: string | null, summary: string): string {
  const normTool = (toolOrSkill ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  const normSummary = summary
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .slice(0, 80);
  return `${kind}|${normTool}|${normSummary}`;
}

export function trimText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.trim();
  if (!cleaned) return null;
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

export function isFrictionKind(value: unknown): value is FrictionKind {
  return typeof value === "string" && (FRICTION_KINDS as readonly string[]).includes(value);
}

/** Insert or merge a friction report into the ring buffer, newest first, capped at FRICTION_LIMITS.maxReports. */
export function upsertFrictionReport(
  existing: HarnessFrictionReport[],
  input: HarnessFrictionInput,
  makeId: () => string,
): { reports: HarnessFrictionReport[]; report: HarnessFrictionReport; deduplicated: boolean } {
  const summary = trimText(input.summary, FRICTION_LIMITS.summaryMax);
  if (!summary) throw new Error("summary is required");
  const toolOrSkill = trimText(input.toolOrSkill, FRICTION_LIMITS.toolOrSkillMax);
  const issueId = trimText(input.issueId, FRICTION_LIMITS.issueIdMax);
  const evidence = trimText(input.evidence, FRICTION_LIMITS.evidenceMax);
  const fp = frictionFingerprint(input.kind, toolOrSkill, summary);

  const matchIdx = existing.findIndex((r) => r.fingerprint === fp);
  if (matchIdx >= 0) {
    const prev = existing[matchIdx]!;
    const updated: HarnessFrictionReport = {
      ...prev,
      lastSeenAt: input.nowIso,
      occurrences: prev.occurrences + 1,
      issueId: issueId ?? prev.issueId,
      evidence: evidence ?? prev.evidence,
      reportedByAgentId: input.agentId ?? prev.reportedByAgentId,
    };
    const rest = existing.filter((_, i) => i !== matchIdx);
    return {
      reports: [updated, ...rest].slice(0, FRICTION_LIMITS.maxReports),
      report: updated,
      deduplicated: true,
    };
  }

  const created: HarnessFrictionReport = {
    id: makeId(),
    fingerprint: fp,
    kind: input.kind,
    summary,
    toolOrSkill,
    issueId,
    evidence,
    reportedByAgentId: input.agentId ?? null,
    firstSeenAt: input.nowIso,
    lastSeenAt: input.nowIso,
    occurrences: 1,
  };
  return {
    reports: [created, ...existing].slice(0, FRICTION_LIMITS.maxReports),
    report: created,
    deduplicated: false,
  };
}

export function summarizeFriction(reports: HarnessFrictionReport[], sinceIso?: string | null) {
  const filtered = sinceIso ? reports.filter((r) => r.lastSeenAt >= sinceIso) : reports;
  const byKind: Record<string, number> = {};
  const byTarget: Record<string, number> = {};
  let totalOccurrences = 0;
  for (const r of filtered) {
    byKind[r.kind] = (byKind[r.kind] ?? 0) + r.occurrences;
    const target = r.toolOrSkill ?? "(unspecified)";
    byTarget[target] = (byTarget[target] ?? 0) + r.occurrences;
    totalOccurrences += r.occurrences;
  }
  const topTargets = Object.entries(byTarget)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([target, count]) => ({ target, count }));
  return {
    uniqueReports: filtered.length,
    totalOccurrences,
    byKind,
    topTargets,
    recent: filtered.slice(0, 20),
  };
}

// ---------------------------------------------------------------------------
// Static Prompt & Harness Anti-Pattern Auditor
// ---------------------------------------------------------------------------

export type AuditRuleId =
  | "verification_ritual"
  | "effort_booster"
  | "reasoning_scaffold"
  | "per_step_review"
  | "mandatory_delegation"
  | "over_prescriptive_steps";

export interface AuditFinding {
  rule: AuditRuleId;
  severity: "warn" | "info";
  slug: string;
  excerpt: string;
  suggestion: string;
}

interface PatternSpec {
  rule: AuditRuleId;
  severity: "warn" | "info";
  pattern: RegExp;
  suggestion: string;
}

const AUDIT_PATTERNS: PatternSpec[] = [
  {
    rule: "verification_ritual",
    severity: "warn",
    pattern: /\b(double[- ]check your work|re-verify after every|verify every single step|look .+ up again after)\b/gi,
    suggestion:
      "Remove redundant verification rituals (+23% cost with no accuracy gain on frontier models). Check finished work once against clear completion criteria instead.",
  },
  {
    rule: "effort_booster",
    severity: "info",
    pattern: /\b(CRITICAL|IMPORTANT|MUST ALWAYS|BE EXTRA CAREFUL|EXTREMELY IMPORTANT)\b/g,
    suggestion:
      "Replace uncalibrated shouting boosters (+11% cost) with plain rules that state when they apply and why, or tune model effort directly.",
  },
  {
    rule: "reasoning_scaffold",
    severity: "warn",
    pattern: /<(brainstorm|thinking|scratchpad)>|\b(think out loud|write out your reasoning step by step)\b/gi,
    suggestion:
      "Remove manual reasoning tags/scaffolds. Modern models perform interleaved thinking natively; forced reasoning tags add cost or trigger refusals.",
  },
  {
    rule: "per_step_review",
    severity: "warn",
    pattern: /\b(review every tool call|review each intermediate step|evaluator after each stage|check every intermediate)\b/gi,
    suggestion:
      "Move review from intermediate steps (+89% cost) to a single outcome-based completion check on the finished deliverable.",
  },
  {
    rule: "mandatory_delegation",
    severity: "info",
    pattern: /\b(always delegate .+ to a specialist|must hand off every|mandatory delegation)\b/gi,
    suggestion:
      "Avoid mandatory specialist delegation (+55% cost). Let a single capable agent with the right skills carry coherent workflows end-to-end unless a compliance or context boundary requires splitting.",
  },
];

function snippetAround(text: string, index: number, matchLen: number): string {
  const start = Math.max(0, index - 35);
  const end = Math.min(text.length, index + matchLen + 45);
  return text.slice(start, end).replace(/\s+/g, " ").trim();
}

export function auditSkillText(slug: string, text: string): AuditFinding[] {
  const findings: AuditFinding[] = [];
  for (const spec of AUDIT_PATTERNS) {
    spec.pattern.lastIndex = 0;
    let count = 0;
    let m: RegExpExecArray | null;
    while ((m = spec.pattern.exec(text)) !== null) {
      count++;
      // Cap per-rule noise per skill at 3 examples
      if (count <= 3) {
        findings.push({
          rule: spec.rule,
          severity: spec.severity,
          slug,
          excerpt: snippetAround(text, m.index, m[0].length),
          suggestion: spec.suggestion,
        });
      }
    }
  }

  // Flag very long numbered step lists (> 10 numbered steps) without explicit done criteria.
  const numberedSteps = (text.match(/^\s*\d+\.\s+/gm) ?? []).length;
  const hasDoneCriteria = /\b(done when|completion criteria|what "done" means|finished when)\b/i.test(text);
  if (numberedSteps > 10 && !hasDoneCriteria) {
    findings.push({
      rule: "over_prescriptive_steps",
      severity: "info",
      slug,
      excerpt: `${numberedSteps} numbered steps with no explicit completion criteria`,
      suggestion:
        "Prefer Goal + Constraints + clear Completion Criteria over long fixed step recipes unless step order is safety-critical.",
    });
  }

  return findings;
}

export function auditSkills(skills: Array<{ slug: string; text: string }>) {
  const findings: AuditFinding[] = [];
  for (const s of skills) {
    findings.push(...auditSkillText(s.slug, s.text));
  }
  const byRule: Record<string, number> = {};
  for (const f of findings) byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
  return {
    skillsAudited: skills.length,
    totalFindings: findings.length,
    byRule,
    findings,
  };
}
