import { describe, expect, it } from "vitest";
import {
  auditSkills,
  auditSkillText,
  summarizeFriction,
  upsertFrictionReport,
  type HarnessFrictionReport,
} from "../src/harness-audit-model.js";
import { runHarnessTool } from "../src/harness-audit.js";
import { HARNESS_TOOL_NAMES } from "../src/harness-tool-declarations.js";
import type { Env } from "../src/env.js";

describe("harness-audit-model: friction reports", () => {
  it("records a new friction report and deduplicates repeated hits", () => {
    let seq = 0;
    const makeId = () => `hf_${++seq}`;

    const first = upsertFrictionReport(
      [],
      {
        kind: "silent_tool_failure",
        summary: "extract-brand-from-site returned 200 with empty colors array",
        toolOrSkill: "partnersinbiz.crm:extract-brand-from-site",
        issueId: "PAR-101",
        agentId: "agent-1",
        nowIso: "2026-12-12T08:00:00.000Z",
      },
      makeId,
    );
    expect(first.deduplicated).toBe(false);
    expect(first.report.occurrences).toBe(1);
    expect(first.reports).toHaveLength(1);

    const second = upsertFrictionReport(
      first.reports,
      {
        kind: "silent_tool_failure",
        summary: "extract-brand-from-site returned 200 with empty colors array!",
        toolOrSkill: "partnersinbiz.crm:extract-brand-from-site",
        issueId: "PAR-102",
        agentId: "agent-2",
        nowIso: "2026-12-12T09:00:00.000Z",
      },
      makeId,
    );
    expect(second.deduplicated).toBe(true);
    expect(second.reports).toHaveLength(1);
    expect(second.report.id).toBe("hf_1");
    expect(second.report.occurrences).toBe(2);
    expect(second.report.issueId).toBe("PAR-102");
    expect(second.report.lastSeenAt).toBe("2026-12-12T09:00:00.000Z");
  });

  it("summarizes friction by kind and target with optional since filter", () => {
    const reports: HarnessFrictionReport[] = [
      {
        id: "hf_1",
        fingerprint: "a",
        kind: "broken_credential",
        summary: "SMTP token expired silently",
        toolOrSkill: "partnersinbiz.mailbox:send",
        issueId: "PAR-1",
        evidence: null,
        reportedByAgentId: "a1",
        firstSeenAt: "2026-12-10T08:00:00.000Z",
        lastSeenAt: "2026-12-12T08:00:00.000Z",
        occurrences: 3,
      },
      {
        id: "hf_2",
        fingerprint: "b",
        kind: "narrow_tool",
        summary: "Tool only accepts one id at a time",
        toolOrSkill: "partnersinbiz.crm:get-company",
        issueId: "PAR-2",
        evidence: null,
        reportedByAgentId: "a2",
        firstSeenAt: "2026-12-01T08:00:00.000Z",
        lastSeenAt: "2026-12-01T08:00:00.000Z",
        occurrences: 1,
      },
    ];
    const all = summarizeFriction(reports);
    expect(all.uniqueReports).toBe(2);
    expect(all.totalOccurrences).toBe(4);
    expect(all.byKind).toEqual({ broken_credential: 3, narrow_tool: 1 });
    expect(all.topTargets[0]).toEqual({ target: "partnersinbiz.mailbox:send", count: 3 });

    const recent = summarizeFriction(reports, "2026-12-11T00:00:00.000Z");
    expect(recent.uniqueReports).toBe(1);
    expect(recent.totalOccurrences).toBe(3);
  });
});

describe("harness-audit-model: static prompt auditor", () => {
  it("flags verification rituals, shouting boosters, reasoning scaffolds, per-step review, and mandatory delegation", () => {
    const noisy = `
# Legacy Skill
CRITICAL: You MUST ALWAYS double-check your work after every call.
Use <brainstorm> tags to think out loud before acting.
Have a reviewer review every tool call and always delegate fact-finding to a specialist.
`;
    const findings = auditSkillText("legacy-skill", noisy);
    const rules = new Set(findings.map((f) => f.rule));
    expect(rules.has("verification_ritual")).toBe(true);
    expect(rules.has("effort_booster")).toBe(true);
    expect(rules.has("reasoning_scaffold")).toBe(true);
    expect(rules.has("per_step_review")).toBe(true);
    expect(rules.has("mandatory_delegation")).toBe(true);
  });

  it("returns zero findings for a clean goal-and-criteria skill", () => {
    const clean = `
# Modern Skill
Goal: Publish accurate client reports.
Done when: Every metric matches its module source, brand voice fits the profile, and the owner approves.
`;
    expect(auditSkillText("modern-skill", clean)).toEqual([]);
  });

  it("aggregates findings across multiple skills", () => {
    const res = auditSkills([
      { slug: "a", text: "Double-check your work." },
      { slug: "b", text: "Goal: ship cleanly. Done when tests pass." },
    ]);
    expect(res.skillsAudited).toBe(2);
    expect(res.totalFindings).toBe(1);
    expect(res.byRule).toEqual({ verification_ritual: 1 });
  });
});

describe("runHarnessTool", () => {
  function fakeEnv(): Env {
    const store = new Map<string, unknown>();
    return {
      now: () => new Date("2026-12-12T09:00:00.000Z"),
      ctx: {
        state: {
          async get(key: { scopeId: string; namespace: string; stateKey: string }) {
            return store.get(`${key.scopeId}:${key.namespace}:${key.stateKey}`);
          },
          async set(key: { scopeId: string; namespace: string; stateKey: string }, val: unknown) {
            store.set(`${key.scopeId}:${key.namespace}:${key.stateKey}`, val);
          },
        },
      },
    } as unknown as Env;
  }

  it("stores friction via report-harness-friction and surfaces it in harness-audit", async () => {
    const env = fakeEnv();
    const run = { companyId: "co-1", agentId: "agent-1" } as never;

    const rep = await runHarnessTool(
      env,
      HARNESS_TOOL_NAMES.reportFriction,
      {
        kind: "missing_file",
        summary: "Expected references/pricing.md not found in workspace",
        toolOrSkill: "pib-company-os",
        issueId: "PAR-999",
      },
      run,
    );
    expect(rep.error).toBeUndefined();
    expect(rep.content).toContain("Recorded harness friction");

    const audit = await runHarnessTool(
      env,
      HARNESS_TOOL_NAMES.audit,
      { text: "CRITICAL: always double-check your work.", label: "draft-skill" },
      run,
    );
    expect(audit.error).toBeUndefined();
    const data = audit.data as {
      friction: { uniqueReports: number; totalOccurrences: number };
      promptAudit: { skillsAudited: number; findings: Array<{ slug: string; rule: string }> };
    };
    expect(data.friction.uniqueReports).toBe(1);
    expect(data.friction.totalOccurrences).toBe(1);
    expect(data.promptAudit.skillsAudited).toBeGreaterThanOrEqual(5);
    expect(data.promptAudit.findings.some((f) => f.slug === "draft-skill" && f.rule === "verification_ritual")).toBe(true);
  });
});
