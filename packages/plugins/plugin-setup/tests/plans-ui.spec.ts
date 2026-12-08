import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { entitledModules } from "../src/entitlements.js";
import { MODULE_KEYS, type ModuleKey } from "../src/kit-setup.js";
import type { CompanyEntitlementSummary } from "../src/service.js";
import { setupFocus } from "../src/team.js";
import { setupTabs } from "../src/ui/index.js";
import {
  PlansSection,
  applyPlanPreset,
  buildEntitlementPayload,
  isPlansDirty,
  mergeCompaniesWithEntitlements,
  planDraftFromSummary,
  planLabel,
  type MergedCompanyEntitlement,
  type PlansSectionProps,
} from "../src/ui/plans.js";

const noop = () => undefined;

function summary(over: Partial<CompanyEntitlementSummary> & { companyId: string }): CompanyEntitlementSummary {
  const states = Object.fromEntries(
    MODULE_KEYS.map((key) => [key, { state: key === "cockpit" || key === "memory" ? ("entitled" as const) : ("off" as const), until: null }]),
  ) as CompanyEntitlementSummary["states"];
  return {
    isOwnerCompany: false,
    plan: null,
    entitled: entitledModules([], new Date("2026-12-02T08:00:00.000Z")),
    states,
    updatedAt: null,
    ...over,
  };
}

function render(props: PlansSectionProps): string {
  return renderToStaticMarkup(createElement(PlansSection, props));
}

describe("Plans tab", () => {
  it("shows only when showPlans is true, and supports ?section=plans", () => {
    expect(setupTabs({ firstVisit: false, showTeam: true, showPeople: true, showPlans: true, requested: null }).ids).toEqual([
      "team",
      "people",
      "checklist",
      "modules",
      "plans",
      "new-company",
    ]);
    expect(setupTabs({ firstVisit: false, showTeam: true, showPeople: true, showPlans: true, requested: "plans" }).active).toBe("plans");
    const nonOperator = setupTabs({ firstVisit: false, showTeam: true, showPeople: true, showPlans: false, requested: "plans" });
    expect(nonOperator.ids).not.toContain("plans");
    expect(nonOperator.active).toBe("team");
    expect(setupFocus("?section=plans", "")).toEqual({ section: "plans", anchor: null });
  });

  it("merges company names/prefixes and sorts client orgs ahead of the operator org", () => {
    const merged = mergeCompaniesWithEntitlements(
      [
        { id: "par", name: "Partners in Biz", issuePrefix: "PAR" },
        { id: "ope", name: "OpenC", issuePrefix: "OPE" },
      ],
      [
        summary({ companyId: "par", isOwnerCompany: true, plan: "pib" }),
        summary({ companyId: "ope", isOwnerCompany: false, plan: null }),
      ],
    );
    expect(merged.map((c) => c.companyId)).toEqual(["ope", "par"]);
    expect(merged[0]).toMatchObject({ name: "OpenC", issuePrefix: "OPE" });
    expect(merged[1]).toMatchObject({ name: "Partners in Biz", issuePrefix: "PAR", isOwnerCompany: true });
  });

  it("builds plan drafts, detects dirtiness, and builds set-entitlements payloads", () => {
    const base = summary({ companyId: "ope" });
    const initial = planDraftFromSummary(base);
    expect(isPlansDirty(initial, base)).toBe(false);

    const growth = applyPlanPreset("growth");
    expect(growth.plan).toBe("growth");
    expect(growth.modules.crm).toBe("entitled");
    expect(growth.modules.social).toBe("entitled");
    expect(growth.modules.billing).toBe("off");
    expect(isPlansDirty(growth, base)).toBe(true);

    const payload = buildEntitlementPayload("ope", {
      ...growth,
      modules: { ...growth.modules, ads: "entitled" },
    });
    expect(payload.targetCompanyId).toBe("ope");
    expect(payload.plan).toBe("growth");
    expect(payload.modules.ads).toBe("entitled");
    expect(payload.modules.crm).toBe("entitled");
    expect(planLabel("pib")).toBe("PiB (All)");
    expect(planLabel(null)).toBe("Default (Cockpit & Wiki)");
  });

  it("renders editable plan presets and module switches for a client org, and locks the operator org", () => {
    const client: MergedCompanyEntitlement = { ...summary({ companyId: "ope" }), name: "OpenC", issuePrefix: "OPE" };
    const par: MergedCompanyEntitlement = {
      ...summary({
        companyId: "par",
        isOwnerCompany: true,
        plan: "pib",
        entitled: Object.fromEntries(MODULE_KEYS.map((k) => [k, true])) as Record<ModuleKey, boolean>,
      }),
      name: "Partners in Biz",
      issuePrefix: "PAR",
    };

    const clientHtml = render({
      companies: [client, par],
      ready: true,
      selectedId: "ope",
      draft: planDraftFromSummary(client),
      busy: false,
      notice: null,
      onSelect: noop,
      onPickPlan: noop,
      onToggleModule: noop,
      onReset: noop,
      onSave: noop,
    });
    expect(clientHtml).toContain("OpenC");
    expect(clientHtml).toContain("Default (Cockpit &amp; Wiki)");
    expect(clientHtml).toContain("Save plan &amp; modules");
    expect(clientHtml).toContain("Starter");
    expect(clientHtml).toContain("Growth");
    expect(clientHtml).toContain("Business");
    expect(clientHtml).toContain("PiB (All)");
    expect(clientHtml).toContain("CRM");

    const operatorHtml = render({
      companies: [client, par],
      ready: true,
      selectedId: "par",
      draft: planDraftFromSummary(par),
      busy: false,
      notice: null,
      onSelect: noop,
      onPickPlan: noop,
      onToggleModule: noop,
      onReset: noop,
      onSave: noop,
    });
    expect(operatorHtml).toContain("cannot be downgraded");
    expect(operatorHtml).not.toContain("Save plan &amp; modules");
  });
});
