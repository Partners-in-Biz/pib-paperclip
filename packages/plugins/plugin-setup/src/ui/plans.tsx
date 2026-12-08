/**
 * Setup → Plans (operator company owner/admin only).
 * Lists every organization's plan and module entitlements, lets an operator
 * assign a plan preset (Starter, Growth, Business, PiB) or toggle individual
 * modules, and saves through `setup.set-entitlements`.
 * `PlansSection` draws from props only; `PlansTab` loads and acts.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Building2, Button, CreditCard, EmptyState, Pill, SectionCard, breakAnywhere, errorText, fluidColumns, formatDateTime, moduleAccent, tokens } from "@partnersinbiz/pib-plugin-ui";
import { PLANS, isPlan, planModules, type EntitlementState, type Plan } from "../entitlements.js";
import { MODULES, MODULE_KEYS, type ModuleKey } from "../kit-setup.js";
import { ORDERED_MODULES } from "../modules.js";
import type { CompanyEntitlementSummary } from "../service.js";
import { useSetupAction } from "./actions.js";
import { fetchCompanies, type CompanyLite } from "./api.js";
import { Card, Switch } from "./components.js";

export interface MergedCompanyEntitlement extends CompanyEntitlementSummary {
  name: string;
  issuePrefix: string | null;
}

export interface PlanDraft {
  plan: Plan | null;
  modules: Record<ModuleKey, EntitlementState>;
}

const PLAN_LABELS: Record<Plan, { title: string; summary: string }> = {
  starter: { title: "Starter", summary: "CRM & Mailbox" },
  growth: { title: "Growth", summary: "Starter + Social, SEO, Campaigns" },
  business: { title: "Business", summary: "Growth + Billing" },
  pib: { title: "PiB (All)", summary: "Every module entitled" },
};

export function planLabel(plan: string | null | undefined): string {
  if (!plan) return "Default (Cockpit & Wiki)";
  return isPlan(plan) ? PLAN_LABELS[plan].title : plan;
}

export function mergeCompaniesWithEntitlements(
  companies: readonly CompanyLite[],
  summaries: readonly CompanyEntitlementSummary[],
): MergedCompanyEntitlement[] {
  const byId = new Map(companies.map((company) => [company.id, company]));
  const merged = summaries.map((summary) => {
    const meta = byId.get(summary.companyId);
    return {
      ...summary,
      name: meta?.name ?? summary.companyId,
      issuePrefix: meta?.issuePrefix ?? null,
    };
  });
  return merged.sort((a, b) => {
    if (a.isOwnerCompany !== b.isOwnerCompany) return a.isOwnerCompany ? 1 : -1;
    return a.name.localeCompare(b.name);
  });
}

export function planDraftFromSummary(summary: Pick<CompanyEntitlementSummary, "plan" | "states">): PlanDraft {
  const modules = Object.fromEntries(
    MODULE_KEYS.map((key) => {
      const state = summary.states[key]?.state ?? (key === "cockpit" || key === "memory" ? "entitled" : "off");
      return [key, state];
    }),
  ) as Record<ModuleKey, EntitlementState>;
  return {
    plan: isPlan(summary.plan) ? summary.plan : null,
    modules,
  };
}

export function applyPlanPreset(plan: Plan): PlanDraft {
  const included = new Set(planModules(plan));
  const modules = Object.fromEntries(
    MODULE_KEYS.map((key) => [key, included.has(key) ? "entitled" : "off"]),
  ) as Record<ModuleKey, EntitlementState>;
  return { plan, modules };
}

export function isPlansDirty(draft: PlanDraft, summary: Pick<CompanyEntitlementSummary, "plan" | "states">): boolean {
  const base = planDraftFromSummary(summary);
  if (draft.plan !== base.plan) return true;
  return MODULE_KEYS.some((key) => draft.modules[key] !== base.modules[key]);
}

export function buildEntitlementPayload(targetCompanyId: string, draft: PlanDraft): {
  targetCompanyId: string;
  plan?: Plan;
  modules: Record<ModuleKey, EntitlementState>;
} {
  // Trial modules keep their state only when explicitly sent with `until`; toggling in the UI writes entitled/off.
  const modules = Object.fromEntries(
    MODULE_KEYS.map((key) => [key, draft.modules[key] === "trial" ? "entitled" : draft.modules[key]]),
  ) as Record<ModuleKey, EntitlementState>;
  return draft.plan
    ? { targetCompanyId, plan: draft.plan, modules }
    : { targetCompanyId, modules };
}

export function entitledCount(entitled: Record<ModuleKey, boolean>): number {
  return MODULE_KEYS.filter((key) => entitled[key]).length;
}

export interface PlansSectionProps {
  companies: MergedCompanyEntitlement[];
  ready: boolean;
  selectedId: string | null;
  draft: PlanDraft | null;
  busy: boolean;
  notice: { text: string; bad: boolean } | null;
  onSelect: (companyId: string) => void;
  onPickPlan: (plan: Plan) => void;
  onToggleModule: (module: ModuleKey, enabled: boolean) => void;
  onReset: () => void;
  onSave: () => void;
}

export function PlansSection(props: PlansSectionProps) {
  const selected = props.companies.find((company) => company.companyId === props.selectedId) ?? null;
  const dirty = !!selected && !!props.draft && isPlansDirty(props.draft, selected);
  const lockedOperator = !!selected?.isOwnerCompany;

  return (
    <div style={{ display: "grid", gap: 16, minWidth: 0 }}>
      {props.notice ? (
        <p role="status" style={{ margin: 0, fontSize: 13, color: props.notice.bad ? tokens.tones.bad.fg : tokens.muted, ...breakAnywhere }}>
          {props.notice.text}
        </p>
      ) : null}

      {!props.ready ? (
        <SectionCard
          title="Entitlements backfill pending"
          tone="warn"
          subtitle="Until the one-time backfill completes, no company is locked out of modules."
          icon={CreditCard}
        >
          {null}
        </SectionCard>
      ) : null}

      <SectionCard
        title="Organizations"
        subtitle="Select an organization to assign a plan or enable individual modules."
        icon={Building2}
      >
        {props.companies.length === 0 ? (
          <EmptyState title="No organizations found" description="Create an organization first, then return here to activate its modules." />
        ) : (
          <div style={{ display: "grid", gap: 8 }}>
            {props.companies.map((company) => {
              const active = company.companyId === selected?.companyId;
              const count = entitledCount(company.entitled);
              return (
                <button
                  key={company.companyId}
                  type="button"
                  onClick={() => props.onSelect(company.companyId)}
                  aria-pressed={active}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 12,
                    flexWrap: "wrap",
                    width: "100%",
                    textAlign: "left",
                    padding: "12px 14px",
                    borderRadius: 10,
                    cursor: "pointer",
                    background: active ? tokens.secondary : tokens.bg,
                    border: `1px solid ${active ? tokens.ring : tokens.border}`,
                    color: tokens.fg,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
                    <strong style={{ fontSize: 14 }}>{company.name}</strong>
                    {company.issuePrefix ? <Pill tone="neutral" size="sm">{company.issuePrefix}</Pill> : null}
                    {company.isOwnerCompany ? <Pill tone="info" size="sm">Operator</Pill> : null}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <Pill tone={company.plan ? "ok" : "warn"} size="sm">{planLabel(company.plan)}</Pill>
                    <span style={{ fontSize: 12.5, color: tokens.muted }}>{count} of {MODULE_KEYS.length} modules</span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </SectionCard>

      {selected && props.draft ? (
        <SectionCard
          title={`Plan & modules — ${selected.name}`}
          subtitle={
            lockedOperator
              ? "The operator company stays on the PiB plan with every module entitled and cannot be downgraded."
              : selected.updatedAt
                ? `Last updated ${formatDateTime(selected.updatedAt)}. Changes unlock modules in this organization's Apps sidebar and Setup → Modules.`
                : "No plan saved yet — only Cockpit & Company wiki are active until you save."
          }
          icon={CreditCard}
          footer={
            lockedOperator ? undefined : (
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <Button type="button" onClick={props.onSave} disabled={props.busy || (!dirty && selected.updatedAt !== null)}>
                  {props.busy ? "Saving…" : "Save plan & modules"}
                </Button>
                {dirty ? (
                  <Button type="button" variant="secondary" onClick={props.onReset} disabled={props.busy}>
                    Reset
                  </Button>
                ) : null}
              </div>
            )
          }
        >
          <div style={{ display: "grid", gap: 16 }}>
            <div style={{ display: "grid", gap: 8 }}>
              <span style={{ fontSize: 12.5, fontWeight: 600, color: tokens.muted }}>Plan preset</span>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                {PLANS.map((plan) => {
                  const chosen = props.draft?.plan === plan;
                  return (
                    <Button
                      key={plan}
                      type="button"
                      variant={chosen ? "primary" : "secondary"}
                      aria-pressed={chosen}
                      disabled={props.busy || lockedOperator}
                      onClick={() => props.onPickPlan(plan)}
                    >
                      {PLAN_LABELS[plan].title}
                    </Button>
                  );
                })}
              </div>
              {props.draft.plan ? (
                <p style={{ margin: 0, fontSize: 12.5, color: tokens.muted }}>
                  {PLAN_LABELS[props.draft.plan].title}: {PLAN_LABELS[props.draft.plan].summary}. You can also toggle individual modules below before saving.
                </p>
              ) : null}
            </div>

            <div style={{ display: "grid", gap: 8 }}>
              <span style={{ fontSize: 12.5, fontWeight: 600, color: tokens.muted }}>Modules</span>
              <div style={{ display: "grid", gridTemplateColumns: fluidColumns(260), gap: 10 }}>
                {ORDERED_MODULES.map((key) => {
                  const meta = MODULES[key];
                  const state = props.draft!.modules[key];
                  const enabled = state === "entitled" || state === "trial";
                  const locked = lockedOperator || key === "cockpit";
                  const accent = moduleAccent(key);
                  return (
                    <Card key={key} highlight={enabled} module={key}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
                        <div style={{ display: "grid", gap: 4, minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <strong style={{ fontSize: 13.5 }}>{meta.title}</strong>
                            {key === "cockpit" ? <Pill tone="neutral" size="sm">Always on</Pill> : null}
                            {state === "trial" ? <Pill tone="info" size="sm">Trial</Pill> : null}
                          </div>
                          <p style={{ margin: 0, fontSize: 12, color: tokens.muted, lineHeight: 1.4 }}>{meta.description}</p>
                        </div>
                        <Switch
                          checked={enabled}
                          disabled={props.busy || locked}
                          onChange={(next) => props.onToggleModule(key, next)}
                          label={`Entitle ${meta.title} for ${selected.name}`}
                          color={accent?.solid}
                        />
                      </div>
                    </Card>
                  );
                })}
              </div>
            </div>
          </div>
        </SectionCard>
      ) : null}
    </div>
  );
}

export function PlansTab({ companyId, onChanged }: { companyId: string; onChanged?: () => Promise<void> | void }) {
  const listEntitlements = useSetupAction("setup.list-entitlements");
  const setEntitlements = useSetupAction("setup.set-entitlements");
  const [companies, setCompanies] = useState<MergedCompanyEntitlement[] | null>(null);
  const [ready, setReady] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<PlanDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; bad: boolean } | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const accessible = await fetchCompanies().catch(() => [] as CompanyLite[]);
      const result = (await listEntitlements({ companyIds: accessible.map((company) => company.id) })) as {
        ok?: boolean;
        error?: string;
        ready?: boolean;
        companies?: CompanyEntitlementSummary[];
      };
      if (result?.ok === false) {
        setError(result.error || "Could not load organization plans.");
        return;
      }
      const merged = mergeCompaniesWithEntitlements(accessible, result?.companies ?? []);
      setReady(result?.ready !== false);
      setCompanies(merged);
      setSelectedId((prev) => {
        const nextId = prev && merged.some((company) => company.companyId === prev)
          ? prev
          : (merged.find((company) => !company.isOwnerCompany)?.companyId ?? merged[0]?.companyId ?? null);
        const target = merged.find((company) => company.companyId === nextId);
        setDraft(target ? planDraftFromSummary(target) : null);
        return nextId;
      });
    } catch (err) {
      setError(errorText(err));
    }
  }, [listEntitlements]);

  useEffect(() => {
    void load();
  }, [companyId, load]);

  const selected = useMemo(
    () => (companies ?? []).find((company) => company.companyId === selectedId) ?? null,
    [companies, selectedId],
  );

  function handleSelect(id: string) {
    setSelectedId(id);
    setNotice(null);
    const target = (companies ?? []).find((company) => company.companyId === id);
    setDraft(target ? planDraftFromSummary(target) : null);
  }

  function handlePickPlan(plan: Plan) {
    setNotice(null);
    setDraft(applyPlanPreset(plan));
  }

  function handleToggleModule(module: ModuleKey, enabled: boolean) {
    setNotice(null);
    setDraft((prev) => prev ? { ...prev, modules: { ...prev.modules, [module]: enabled ? "entitled" : "off" } } : prev);
  }

  function handleReset() {
    if (!selected) return;
    setNotice(null);
    setDraft(planDraftFromSummary(selected));
  }

  async function handleSave() {
    if (!selected || !draft) return;
    setBusy(true);
    setNotice(null);
    try {
      const payload = buildEntitlementPayload(selected.companyId, draft);
      const result = (await setEntitlements(payload)) as { ok?: boolean; error?: string; note?: string | null };
      if (result?.ok === false) {
        setNotice({ text: result.error || "Could not save entitlements.", bad: true });
        return;
      }
      await load();
      if (selected.companyId === companyId && onChanged) await onChanged();
      setNotice({
        text: result?.note || `Saved entitlements for ${selected.name}. Refresh that organization to see the updated Apps in the sidebar.`,
        bad: false,
      });
    } catch (err) {
      setNotice({ text: errorText(err), bad: true });
    } finally {
      setBusy(false);
    }
  }

  if (error && !companies) {
    return (
      <EmptyState
        title="Couldn't load organization plans"
        description={error}
        action={<Button type="button" variant="secondary" onClick={() => void load()}>Try again</Button>}
      />
    );
  }
  if (!companies) {
    return <p style={{ margin: 0, fontSize: 13, color: tokens.muted }}>Loading organization plans…</p>;
  }

  return (
    <PlansSection
      companies={companies}
      ready={ready}
      selectedId={selectedId}
      draft={draft}
      busy={busy}
      notice={notice}
      onSelect={handleSelect}
      onPickPlan={handlePickPlan}
      onToggleModule={handleToggleModule}
      onReset={handleReset}
      onSave={() => void handleSave()}
    />
  );
}
