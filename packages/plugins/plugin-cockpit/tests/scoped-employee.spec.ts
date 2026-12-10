import { describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { accessCompanyScope, accessGrantScope, rememberClientProjects } from "@partnersinbiz/pib-plugin-kit";
import { createEnv } from "../src/register.js";
import manifest from "../src/manifest.js";
import { paperTick } from "../src/paper.js";
import plugin from "../src/worker.js";

const COMPANY = "a1700000-0000-4000-8000-000000000001";
const OWNER = "a1700000-0000-4000-8000-000000000011";
const EMP = "a1700000-0000-4000-8000-000000000012";
const OTHER_EMP = "a1700000-0000-4000-8000-000000000013";

const PROJ_STEAN_CRM = "b1700000-0000-4000-8000-000000000001";
const PROJ_STEAN_TASK = "b1700000-0000-4000-8000-000000000002";
const PROJ_OTHER = "b1700000-0000-4000-8000-000000000099";

describe("scoped employee Cockpit (Overview + personal Daily Paper)", () => {
  async function boot(options?: { withScopedDb?: boolean }) {
    const harness = createTestHarness({ manifest });
    const at = new Date().toISOString();
    const member = (userId: string, role: string) => ({
      id: `m-${userId}`,
      companyId: COMPANY,
      principalType: "user" as const,
      principalId: userId,
      status: "active" as const,
      membershipRole: role,
      grants: [],
      createdAt: at,
      updatedAt: at,
    });
    harness.seed({
      companies: [{ id: COMPANY, name: "Partners in Biz", issuePrefix: "PAR", status: "active" } as never],
      accessMembers: [member(OWNER, "owner"), member(EMP, "operator"), member(OTHER_EMP, "operator")],
      issues: options?.withScopedDb
        ? []
        : [
            { id: "iss-emp-1", companyId: COMPANY, identifier: "PAR-101", title: "Stean client deliverable", status: "in_progress", priority: "medium", assigneeUserId: EMP, updatedAt: new Date(at) } as never,
            { id: "iss-owner-1", companyId: COMPANY, identifier: "PAR-102", title: "Owner secret payroll review", status: "todo", priority: "high", assigneeUserId: OWNER, updatedAt: new Date(at) } as never,
          ],
    });

    if (options?.withScopedDb) {
      const crmCompanies = [
        { id: "crm-humanaut", company_id: COMPANY, name: "Humanaut", domain: "humanautai.com", lifecycle: "lead", deleted: false, managers: { ownerUserId: OWNER, managerUserIds: [EMP] } },
        { id: "crm-mammoth", company_id: COMPANY, name: "Mammoth Group", domain: "mammothgroup.co.za", lifecycle: "lead", deleted: false, managers: { ownerUserId: EMP, managerUserIds: [] } },
        { id: "crm-secret-other", company_id: COMPANY, name: "Secret Uninvolved Client", domain: "secret.example", lifecycle: "customer", deleted: false, managers: { ownerUserId: OWNER, managerUserIds: [OTHER_EMP] } },
      ];
      const projects = [
        { id: PROJ_STEAN_CRM, company_id: COMPANY, name: "Humanaut · SEO", status: "in_progress", target_date: null, updated_at: at, personal_owner_user_id: null, privacy_owner_user_id: null },
        { id: PROJ_STEAN_TASK, company_id: COMPANY, name: "Humanaut - Agent Auditor 2", status: "planned", target_date: null, updated_at: at, personal_owner_user_id: null, privacy_owner_user_id: null },
        { id: PROJ_OTHER, company_id: COMPANY, name: "Secret Other Project", status: "in_progress", target_date: null, updated_at: at, personal_owner_user_id: null, privacy_owner_user_id: null },
      ];
      const issues = [
        { id: "iss-stean-1", company_id: COMPANY, identifier: "PAR-17994", title: "Attach Humanaut Brevo key", status: "in_review", priority: "high", project_id: PROJ_STEAN_TASK, assignee_user_id: EMP, updated_at: at },
        { id: "iss-stean-proj", company_id: COMPANY, identifier: "PAR-17048", title: "Fix Core Web Vitals on Humanaut", status: "blocked", priority: "high", project_id: PROJ_STEAN_CRM, assignee_user_id: null, updated_at: at },
        { id: "iss-stean-done", company_id: COMPANY, identifier: "PAR-17000", title: "Shipped Humanaut sitemap", status: "done", priority: "medium", project_id: PROJ_STEAN_CRM, assignee_user_id: null, updated_at: at },
        { id: "iss-other-secret", company_id: COMPANY, identifier: "PAR-99999", title: "Confidential payroll run", status: "blocked", priority: "high", project_id: PROJ_OTHER, assignee_user_id: OWNER, updated_at: at },
      ];

      (harness.ctx as unknown as { db: { query: (sql: string, params?: unknown[]) => Promise<unknown[]> } }).db = {
        ...harness.ctx.db,
        query: async (sql: string, params: unknown[] = []) => {
          if (sql.includes(".crm_companies")) {
            const uid = String(params[1] ?? "");
            return crmCompanies.filter(
              (c) => c.company_id === params[0] && !c.deleted && (c.managers.ownerUserId === uid || c.managers.managerUserIds.includes(uid)),
            );
          }
          if (sql.includes("FROM public.issues") && sql.includes("assignee_user_id = $2")) {
            return issues.filter((i) => i.company_id === params[0] && i.assignee_user_id === params[1]);
          }
          if (sql.includes("FROM public.issues") && sql.includes("project_id::text = ANY")) {
            const ids = new Set<string>(JSON.parse(String(params[1] ?? "[]")) as string[]);
            return issues.filter((i) => i.company_id === params[0] && i.project_id && ids.has(i.project_id));
          }
          if (sql.includes("FROM public.projects") && sql.includes("personal_owner_user_id")) {
            return projects.filter((p) => p.company_id === params[0] && (p.personal_owner_user_id === params[1] || p.privacy_owner_user_id === params[1]));
          }
          if (sql.includes("FROM public.projects") && sql.includes("id::text = ANY")) {
            const ids = new Set<string>(JSON.parse(String(params[1] ?? "[]")) as string[]);
            return projects.filter((p) => p.company_id === params[0] && ids.has(p.id));
          }
          if (sql.includes(".roles")) {
            return [{ company_id: COMPANY, operator_agent_id: null, reviewer_agent_id: null, owner_user_id: OWNER, review_outward: false, created_at: at, updated_at: at }];
          }
          return [];
        },
      };
    }

    await plugin.definition.setup(harness.ctx);
    if (options?.withScopedDb) {
      await rememberClientProjects(harness.ctx, COMPANY, {
        clientKind: "company",
        clientRef: "crm-humanaut",
        projects: [{ projectId: PROJ_STEAN_CRM, kind: "seo" }],
        updatedAt: at,
      });
    }
    await harness.ctx.state.set(accessCompanyScope(COMPANY), { mode: "enforce", rev: 1, userIds: [EMP], receivedAt: at });
    await harness.ctx.state.set(accessGrantScope(COMPANY, EMP), {
      userId: EMP,
      preset: "clientManager",
      allow: ["cockpit.dashboards:view", "cockpit.paper:view", "cockpit.paper:create", "cockpit.paper:edit"],
      deny: [],
      linkedCompanyIds: [],
      scopeOverrides: {},
      updatedBy: OWNER,
      updatedAt: at,
    });
    const as = (userId: string) => ({ companyId: COMPANY, actor: { type: "user" as const, userId } });
    return { harness, as };
  }

  it("cockpit.load returns scoped: true with no company-wide data for a linked employee", async () => {
    const { harness, as } = await boot();
    const empLoad = (await harness.performAction("cockpit.load", {}, as(EMP))) as Record<string, unknown>;
    expect(empLoad.scoped).toBe(true);
    expect(empLoad.snapshots).toEqual({});
    expect(empLoad.asks).toEqual([]);
    expect(empLoad.team).toBeNull();
    expect(empLoad.unassigned).toEqual({ count: 0, items: [] });

    const ownerLoad = (await harness.performAction("cockpit.load", { team: false }, as(OWNER))) as Record<string, unknown>;
    expect(ownerLoad.scoped).toBeUndefined();
  });

  it("Daily Paper keeps employee settings and editions isolated from the company paper and includes only their tasks", async () => {
    const { harness, as } = await boot();

    // Employee saves personal paper name and compiles an edition.
    const saved = (await harness.performAction(
      "paper.save",
      { settings: { name: "Stean's Desk" } },
      as(EMP),
    )) as { settings: { name: string } };
    expect(saved.settings.name).toBe("Stean's Desk");

    const compiled = (await harness.performAction("paper.compile-now", { edition: "morning" }, as(EMP))) as { number: number };
    expect(compiled.number).toBe(1);

    const empView = (await harness.performAction("paper.load", {}, as(EMP))) as {
      name: string;
      edition: { headline: string; sections: Array<{ body: string }> } | null;
    };
    expect(empView.name).toBe("Stean's Desk");
    expect(empView.edition).not.toBeNull();
    const allText = empView.edition!.sections.map((s) => s.body).join("\n");
    expect(allText).toContain("Stean client deliverable");
    expect(allText).not.toContain("Owner secret payroll review");

    // Owner's company paper is completely untouched.
    const ownerView = (await harness.performAction("paper.load", {}, as(OWNER))) as {
      name: string;
      edition: unknown;
    };
    expect(ownerView.name).not.toBe("Stean's Desk");
    expect(ownerView.edition).toBeNull();
  });

  it("includes only the employee's assigned tasks, involved projects, and managed CRM companies (never others)", async () => {
    const { harness, as } = await boot({ withScopedDb: true });

    const written = (await harness.performAction("paper.write-now", { edition: "morning" }, as(EMP))) as {
      requested: boolean;
      personal: boolean;
      number: number;
    };
    expect(written.requested).toBe(true);
    expect(written.personal).toBe(true);
    expect(written.number).toBe(1);

    const empView = (await harness.performAction("paper.load", {}, as(EMP))) as {
      edition: {
        headline: string;
        figures: Array<{ label: string; value: string }>;
        sections: Array<{ id: string; title: string; body: string }>;
      } | null;
    };
    expect(empView.edition).not.toBeNull();
    const sectionIds = empView.edition!.sections.map((s) => s.id);
    expect(sectionIds).toEqual(["my-open", "my-companies", "my-projects", "my-done"]);

    const allText = empView.edition!.sections.map((s) => `${s.title}\n${s.body}`).join("\n");
    // Stean's own assigned task, involved projects, and managed CRM companies are all present.
    expect(allText).toContain("PAR-17994: Attach Humanaut Brevo key");
    expect(allText).toContain("Humanaut");
    expect(allText).toContain("Mammoth Group");
    expect(allText).toContain("Humanaut · SEO");
    expect(allText).toContain("Humanaut - Agent Auditor 2");
    expect(allText).toContain("PAR-17048: Fix Core Web Vitals on Humanaut");
    expect(allText).toContain("PAR-17000: Shipped Humanaut sitemap");

    // Uninvolved companies, projects, and tasks are strictly excluded.
    expect(allText).not.toContain("Secret Uninvolved Client");
    expect(allText).not.toContain("Secret Other Project");
    expect(allText).not.toContain("Confidential payroll run");
    expect(allText).not.toContain("PAR-99999");

    // Figures reflect Stean's scoped counts.
    const figs = Object.fromEntries(empView.edition!.figures.map((f) => [f.label, f.value]));
    expect(figs["On your desk"]).toBe("1");
    expect(figs["Blocked"]).toBe("1");
    expect(figs["Your companies"]).toBe("2");
    expect(figs["Your projects"]).toBe("2");
  });

  it("paperTick automatically compiles due personal editions for scoped members and is idempotent", async () => {
    const { harness, as } = await boot({ withScopedDb: true });
    // 08:30 SAST (06:30 UTC) — morning edition (07:00 SAST) is due, evening (17:00 SAST) is not.
    const env = createEnv(harness.ctx, () => new Date("2026-12-10T06:30:00Z"));
    const first = await paperTick(env);
    expect(first.compiled).toBe(1);

    const second = await paperTick(env);
    expect(second.compiled).toBe(0);

    const empView = (await harness.performAction("paper.load", {}, as(EMP))) as {
      edition: { date: string; edition: string; sections: Array<{ body: string }> } | null;
    };
    expect(empView.edition?.date).toBe("2026-12-10");
    expect(empView.edition?.edition).toBe("morning");
    expect(empView.edition!.sections.map((s) => s.body).join("\n")).toContain("Humanaut");
  });
});
