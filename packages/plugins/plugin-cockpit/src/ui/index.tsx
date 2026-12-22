import { withHelp } from "./help-page.js";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import {
  useHostLocation,
  useHostNavigation,
  type PluginPageProps,
  type PluginSidebarProps,
  type PluginTaskSidePanelTabProps,
  type PluginWidgetProps,
} from "@paperclipai/plugin-sdk/ui";
import { teamSetupPath } from "@partnersinbiz/pib-plugin-kit/team";
import { AccessGate, Activity, Banknote, Bot, Building2, Button, EmptyState, HeartPulse, Inbox, KeyRound, Lightbulb, Megaphone, Newspaper, PageFrame, PageHeader, PageMessage, Scale, ShieldCheck, TrendingUp, Tabs, Workflow, Wrench, tokens, tone, useAccess } from "@partnersinbiz/pib-plugin-ui";
import { MODULES } from "@partnersinbiz/pib-plugin-kit/setup";
import { PLUGIN_KEY } from "../constants.js";
import { KPI_GROUP_TITLES, scopedCompanyIssuesToWaiting, type IssueLite, type RunLite } from "../merge.js";
import type { CockpitView, LoadResult } from "../view.js";
import { ActivityList, AgentsTable, Card, HealthList, HealthSummary, KPI_GROUPS_ROW, KpiGroup, Light, Muted, TodayCard, TodayCardStatus, TodayHero, WaitingKinds, WaitingList, WaitingOthers, type LinkPropsFor } from "./components.js";
import { uiBase, useCockpitData, useSidebarView } from "./data.js";
import { FlowsPanel, FlowsSummary } from "./flows.js";
import { dedupeKpis, visibleKpis } from "./kpis.js";
import { runAlert, runStats } from "./series.js";
import { MemoryPanel } from "./memory.js";
import { installationIdFromUiBase, settingsPath } from "./memory-model.js";
import { MaintenancePanel } from "./maintenance.js";
import { PolicyPanel } from "./policy.js";
import { BrowserPanel } from "./browser-page.js";
import { BrowserLiveChipBody } from "./browser-live-chip.js";
import { BrowserLiveTabBody } from "./browser-live-tab.js";
import { ProfilePanel } from "./profile.js";
import { NotificationsPage } from "./NotificationsPage.js";
import { GrowthView, growthAllowed, useGrowthPartners } from "./growth.js";
import { EconomicsView, economicsAllowed, useMemberEconomics } from "./economics.js";
import { tabAfterGates } from "./economics-model.js";
import { HostedView, hostedAllowed, useHostedUsage } from "./hosted.js";
import { PaperPanel } from "./paper.js";
import { DecidePanel } from "./decide.js";
import { useAccessMe, useCockpitAction } from "./actions.js";

/** Tier A info cards (key outward-send:*) need no action, so they do not count as waiting. */
const needsAction = (w: { key: string }) => !w.key.startsWith("outward-send:");

export { ClientsNav, FinanceNav, HostedClientsNav, MarketingNav } from "./nav.js";

export { buildView } from "../view.js";

function useLinkFor(): LinkPropsFor {
  const navigation = useHostNavigation();
  return (href: string) => navigation.linkProps(href);
}

/**
 * The company prefix from a host path (`/PAR/dashboard` gives `PAR`). The
 * dashboard hands widgets no `companyPrefix`, so the host cannot prefix their
 * links and `/billing` opens "Organization not found". Null for a path with
 * only one segment.
 */
export function prefixFromPath(pathname: string | null | undefined): string | null {
  const [first, second] = (pathname ?? "").split("/").filter(Boolean);
  return first && second && /^[A-Za-z][A-Za-z0-9]{0,9}$/.test(first) ? first : null;
}

/** Prefix a relative host path with the company prefix; paths that already carry it or are absolute urls stay. */
export function withCompanyPrefix(href: string, prefix: string | null): string {
  if (!prefix || !href.startsWith("/") || href.startsWith("//")) return href;
  const first = href.split(/[/?#]/)[1] ?? "";
  return first.toUpperCase() === prefix.toUpperCase() ? href : `/${prefix.toUpperCase()}${href}`;
}

function useWidgetLinkFor(context: { companyPrefix?: string | null }): LinkPropsFor {
  const navigation = useHostNavigation();
  const location = useHostLocation();
  const prefix = context.companyPrefix || prefixFromPath(location.pathname);
  return (href: string) => navigation.linkProps(withCompanyPrefix(href, prefix));
}

function Shell({ children }: { children: ReactNode }) {
  return <PageFrame accent="cockpit">{children}</PageFrame>;
}

const TAB_IDS = ["overview", "decide", "paper", "flows", "profile", "memory", "notifications", "maintenance", "policy", "browser", "hosted", "economics", "growth"] as const;
type TabId = (typeof TAB_IDS)[number];

/** `?tab=decide`, `?tab=paper`, `?tab=flows`, `?tab=profile`, `?tab=memory`, `?tab=notifications` and `?tab=maintenance` open those tabs; anything else is the overview. */
export function tabFromSearch(search: string | null | undefined): TabId {
  const value = new URLSearchParams(search ?? "").get("tab");
  return (TAB_IDS as readonly string[]).includes(value ?? "") ? (value as TabId) : "overview";
}

/**
 * The team is staffed in Setup → Team now (the Cockpit has no Team tab). An
 * old `/cockpit?tab=team` link goes there; null for every other address.
 */
export function movedTabTarget(search: string | null | undefined): string | null {
  return new URLSearchParams(search ?? "").get("tab") === "team" ? teamSetupPath() : null;
}

/** "Fix in Setup": a small primary link to Setup → Team (the host only styles its own class names). */
export const setupLinkStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  height: 32,
  padding: "0 12px",
  borderRadius: 8,
  background: tokens.primary,
  color: tokens.primaryFg,
  fontSize: 13,
  fontWeight: 600,
  textDecoration: "none",
  whiteSpace: "nowrap",
};

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

/** The page body while there is no view: a failed load shows only the message above, never a placeholder. */
export function emptyViewText(state: { loading: boolean; error: string | null }): string {
  if (state.error) return "";
  return state.loading ? "Loading the Cockpit…" : "Nothing to show yet.";
}

/** The line above the overview while live answers are still coming in. */
export function updatingText({ answered, total }: { answered: number; total: number }): string {
  return total > 0 && answered < total
    ? `Showing the last saved numbers while the live ones load (${answered} of ${total} in).`
    : "Finishing the page…";
}

export const CockpitPage = withHelp(CockpitPageMain);

/** The page asks `access.me` first; closed shows the "no access" page (the guard still refuses every call). */
function CockpitPageMain(props: PluginPageProps) {
  const access = useAccess(useAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="page" moduleName="the Cockpit">
      <CockpitPageBody {...props} />
    </AccessGate>
  );
}

function CockpitPageBody({ context }: PluginPageProps) {
  const companyId = context.companyId;
  const location = useHostLocation();
  const navigation = useHostNavigation();
  const linkFor = useLinkFor();
  const [tab, setTab] = useState<TabId>(() => tabFromSearch(location.search));
  const [windowHours, setWindowHours] = useState(24);
  const data = useCockpitData(companyId, { windowHours });
  const dismissCard = useCockpitAction("outward-send.dismiss");
  const [memoryTick, setMemoryTick] = useState(0);
  const [profileTick, setProfileTick] = useState(0);
  const [maintenanceTick, setMaintenanceTick] = useState(0);
  const [policyTick, setPolicyTick] = useState(0);
  const [browserTick, setBrowserTick] = useState(0);
  const [paperTick, setPaperTick] = useState(0);
  const [decideTick, setDecideTick] = useState(0);
  const [decideCount, setDecideCount] = useState<number | null>(null);
  const hosted = useHostedUsage(companyId);
  const showHosted = hostedAllowed(hosted.state);
  const economics = useMemberEconomics(companyId);
  const showEconomics = economicsAllowed(economics.state);
  const growth = useGrowthPartners(companyId);
  const showGrowth = growthAllowed(growth.state);
  const [growthTick, setGrowthTick] = useState(0);
  const moved = movedTabTarget(location.search);

  // Follow the address (a `/cockpit?tab=memory` link while the page is open).
  useEffect(() => {
    setTab(tabFromSearch(location.search));
  }, [location.search]);

  // `?tab=team` (old links): the team lives in Setup → Team.
  useEffect(() => {
    if (moved) navigation.navigate(moved, { replace: true });
  }, [moved]);

  const selectTab = (id: TabId) => {
    // The address may carry an edition or a view of the paper: clicking the tab again goes back to the latest edition.
    setTab(id);
    navigation.navigate(id === "overview" ? "/cockpit" : `/cockpit?tab=${id}`, { replace: true });
  };

  if (!companyId) {
    return <Shell><PageHeader title="Cockpit" description="Open a company first." /><EmptyState title="No company selected" /></Shell>;
  }

  const view = data.view;
  const isScoped = Boolean(data.raw?.load?.scoped);
  const scopedTab: TabId = isScoped && !(["overview", "paper", "notifications"] as readonly string[]).includes(tab) ? "overview" : tab;
  // Not the owner: no nav tab, but a `?tab=economics` link shows a "Not available" card, not Overview (PAR-20254).
  // No Growth Partners route (CRM absent or refused): no tab, even from a `?tab=growth` link, once the answer is in.
  const growthGone = scopedTab === "growth" && growth.state.status === "absent";
  const effectiveTab: TabId = tabAfterGates(scopedTab, { growthGone });
  const memoryTab = effectiveTab === "memory";
  const profileTab = effectiveTab === "profile";
  const maintenanceTab = effectiveTab === "maintenance";
  const policyTab = effectiveTab === "policy";
  const hostedTab = effectiveTab === "hosted";
  const economicsTab = effectiveTab === "economics";
  const growthTab = effectiveTab === "growth";
  const browserTab = effectiveTab === "browser";
  const paperTab = effectiveTab === "paper";
  const decideTab = effectiveTab === "decide";
  const pageTab = decideTab || memoryTab || profileTab || maintenanceTab || policyTab || hostedTab || economicsTab || growthTab || browserTab || paperTab;
  const settingsHref = settingsPath(data.raw?.installed?.[PLUGIN_KEY]?.id ?? installationIdFromUiBase(uiBase()));
  return (
    <Shell>
      <PageHeader
        title="Cockpit"
        description={isScoped ? "Your tasks, your Daily Paper, and your notifications." : "What needs you, what the agents did, and how the company is doing."}
        actions={(
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            {/* Setup leaves the sidebar once it is finished; it stays one click away here (the team is staffed there). */}
            {!isScoped ? (
              <a
                {...linkFor("/setup")}
                style={{ display: "inline-flex", alignItems: "center", height: 34, padding: "0 12px", borderRadius: 8, border: `1px solid ${tokens.border}`, fontSize: 13, fontWeight: 600, color: tokens.fg, textDecoration: "none" }}
              >
                Setup
              </a>
            ) : null}
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                if (decideTab) setDecideTick((n) => n + 1);
                else if (paperTab) setPaperTick((n) => n + 1);
                else if (memoryTab) setMemoryTick((n) => n + 1);
                else if (profileTab) setProfileTick((n) => n + 1);
                else if (maintenanceTab) setMaintenanceTick((n) => n + 1);
                else if (policyTab) setPolicyTick((n) => n + 1);
                else if (browserTab) setBrowserTick((n) => n + 1);
                else if (hostedTab) void hosted.reload();
                else if (economicsTab) economics.reload();
                else if (growthTab) {
                  growth.reload();
                  setGrowthTick((n) => n + 1);
                }
                if (!pageTab || data.error) void data.reload();
              }}
              disabled={!pageTab && data.loading}
            >
              {!pageTab && data.loading ? "Loading…" : "Refresh"}
            </Button>
          </div>
        )}
      />
      <PageMessage message={data.error || undefined} tone={data.error ? "bad" : undefined} />
      {moved ? <Muted>The team moved to <a {...linkFor(moved)} style={{ color: tokens.primary, fontWeight: 600 }}>Setup → Team</a>.</Muted> : null}
      <Tabs
        tabs={isScoped ? [
          { id: "overview", label: "Overview", icon: Activity, count: view?.waiting.filter(needsAction).length || null, countTone: "warn" },
          { id: "paper", label: "Paper", icon: Newspaper },
          { id: "notifications", label: "Notifications", icon: Megaphone },
        ] : [
          { id: "overview", label: "Overview", icon: Activity, count: view?.waiting.filter(needsAction).length || null, countTone: view?.waiting.some((w) => w.kind === "money" || w.kind === "legal") ? "bad" : "warn" },
          { id: "decide", label: "Decide", icon: Scale, count: decideCount || null, countTone: "warn" },
          { id: "paper", label: "Paper", icon: Newspaper },
          { id: "flows", label: "Flows", icon: Workflow, count: view?.flows.stuck.length || null, countTone: "warn" },
          { id: "profile", label: "Profile", icon: Building2 },
          { id: "memory", label: "Memory", icon: Lightbulb },
          { id: "notifications", label: "Notifications", icon: Megaphone },
          { id: "maintenance", label: "Maintenance", icon: Wrench },
          { id: "policy", label: "Policy", icon: ShieldCheck },
          { id: "browser", label: "Browser", icon: KeyRound },
          // Owner company only: other companies get no tab (a `?tab=hosted` link there shows "not available").
          ...(showHosted ? [{ id: "hosted", label: "Hosted clients", icon: Building2 }] : []),
          // Owner only: the worker refuses everyone else first; a refusal means no tab (a `?tab=economics` link shows "not available").
          ...(showEconomics ? [{ id: "economics", label: "Member economics", icon: Banknote }] : []),
          // Only when the CRM's Growth Partners route answers.
          ...(showGrowth ? [{ id: "growth", label: "Growth Partners", icon: TrendingUp }] : []),
        ]}
        active={effectiveTab}
        onChange={(id) => selectTab(id as TabId)}
      />
      {decideTab ? (
        <DecidePanel key={companyId} refreshKey={decideTick} linkFor={linkFor} navigate={(href) => navigation.navigate(href)} onCount={setDecideCount} />
      ) : paperTab ? (
        <PaperPanel key={companyId} search={location.search} linkFor={linkFor} navigate={(href) => navigation.navigate(href)} refreshKey={paperTick} />
      ) : growthTab ? (
        <GrowthView key={companyId} state={growth.state} companyId={companyId} refreshKey={growthTick} />
      ) : economicsTab ? (
        <EconomicsView key={companyId} state={economics.state} onRetry={economics.reload} />
      ) : hostedTab ? (
        <HostedView key={companyId} state={hosted.state} now={new Date()} onRetry={() => void hosted.reload()} />
      ) : effectiveTab === "notifications" ? (
        <NotificationsPage key={companyId} />
      ) : browserTab ? (
        <BrowserPanel key={companyId} companyId={companyId} refreshKey={browserTick} identity={new URLSearchParams(location.search).get("identity")} />
      ) : policyTab ? (
        <PolicyPanel key={companyId} linkFor={linkFor} refreshKey={policyTick} />
      ) : maintenanceTab ? (
        <MaintenancePanel key={companyId} refreshKey={maintenanceTick} />
      ) : memoryTab ? (
        <MemoryPanel key={companyId} agents={data.raw?.agents ?? []} linkFor={linkFor} settingsHref={settingsHref} refreshKey={memoryTick} />
      ) : profileTab ? (
        <ProfilePanel
          key={companyId}
          refreshKey={profileTick}
          linkFor={linkFor}
          billingSettingsHref={settingsPath(data.raw?.installed?.[MODULES.billing.plugins[0]]?.id ?? null)}
          accountingSettingsHref={settingsPath(data.raw?.installed?.[MODULES.accounting.plugins[0]]?.id ?? null)}
        />
      ) : view && effectiveTab === "flows" ? (
        <FlowsPanel view={view.flows} linkFor={linkFor} focus={location.hash} />
      ) : view ? (
        <Overview view={view} updating={data.raw!.updating} load={data.raw!.load} runs={data.raw!.runs} scopedIssues={data.raw!.scopedIssues} linkFor={linkFor} windowHours={windowHours} onWindow={setWindowHours} onDismiss={(key) => void dismissCard({ id: key }).then(() => data.reload(), () => undefined)} />
      ) : emptyViewText(data) ? <Muted>{emptyViewText(data)}</Muted> : null}
    </Shell>
  );
}

const NUMBER_GROUPS = ["money", "pipeline", "marketing", "delivery"] as const;

export function Overview({ view, updating, load, runs, scopedIssues, linkFor, windowHours, onWindow, onDismiss, now = new Date() }: {
  /** Dismiss an info card (a Tier A client send) by its waiting key. */
  onDismiss?: (key: string) => void;
  view: CockpitView;
  /** Set while live answers are still coming in: the numbers shown may be the last saved ones. */
  updating?: { answered: number; total: number };
  load: LoadResult;
  /** Host heartbeat runs, for the runs-per-day chart and the Today card's run line. */
  runs?: RunLite[];
  /** Open issues across a scoped employee's accessible company projects. */
  scopedIssues?: IssueLite[];
  linkFor: LinkPropsFor;
  windowHours: number;
  onWindow: (hours: number) => void;
  now?: Date;
}) {
  const [showAllNumbers, setShowAllNumbers] = useState(false);
  const [showAllChecks, setShowAllChecks] = useState(false);
  const accent = tone("accent");
  const toggle = (
    <div role="group" aria-label="Period" style={{ display: "inline-flex", border: `1px solid ${tokens.border}`, borderRadius: 9, overflow: "hidden" }}>
      {[{ h: 24, label: "24 hours" }, { h: 168, label: "7 days" }].map(({ h, label }) => (
        <button
          key={h}
          type="button"
          aria-pressed={windowHours === h}
          onClick={() => onWindow(h)}
          style={{ appearance: "none", border: "none", minHeight: 32, padding: "6px 12px", fontSize: 12.5, fontWeight: 600, fontFamily: "inherit", cursor: "pointer", background: windowHours === h ? accent.soft : "transparent", color: windowHours === h ? accent.fg : tokens.muted }}
        >
          {label}
        </button>
      ))}
    </div>
  );
  // Agents, activity and runs arrive together; until then an empty list means "not in yet", not "none".
  const hostPending = Boolean(updating) && view.agents.length === 0 && !runs?.length;
  const agentAlerts = view.agents.filter((a) => a.alert).length;
  const activeAgents = view.agents.length ? view.agents.filter((a) => ["active", "running", "idle"].includes(a.status)).length : null;
  const failing = view.healthGroups.reduce((sum, g) => sum + g.checks.filter((c) => c.status !== "ok").length, 0);
  const warnings = view.healthGroups.reduce((sum, g) => sum + g.checks.filter((c) => c.status === "warn").length, 0);
  const totalChecks = view.healthGroups.reduce((sum, g) => sum + g.checks.length, 0);
  // Failing runs lead the Today card, over the same period as "What the agents did".
  const runLine = runs ? runAlert(runStats(runs, now, windowHours * 3_600_000), windowHours) : null;
  const numbers = NUMBER_GROUPS.map((group) => ({ group, all: dedupeKpis(view.kpis[group]), shown: visibleKpis(view.kpis[group], showAllNumbers) }));
  const totalNumbers = numbers.reduce((sum, g) => sum + g.all.length, 0);
  const shownNumbers = numbers.reduce((sum, g) => sum + g.shown.length, 0);
  const quietGroups = numbers.filter((g) => g.all.length > 0 && g.shown.length === 0).map((g) => KPI_GROUP_TITLES[g.group]);
  const smallToggle = { minHeight: 40 } as const;
  if (load.scoped) {
    const mine = view.waiting.filter(needsAction);
    const mineIds = mine.map((w) => w.issueId).filter((id): id is string => Boolean(id));
    const companyTasks = scopedCompanyIssuesToWaiting(scopedIssues ?? [], mineIds);
    return (
      <div style={{ display: "grid", gap: 16, minWidth: 0 }}>
        <Card
          id="waiting"
          title={`On your desk${mine.length ? ` (${mine.length})` : ""}`}
          icon={Inbox}
          tone={mine.length ? "warn" : "ok"}
          subtitle="Tasks assigned to you right now."
        >
          {mine.length > 0 ? (
            <WaitingList items={mine} linkFor={linkFor} now={now} />
          ) : (
            <Muted>Nothing waiting on you right now.</Muted>
          )}
        </Card>
        <Card
          id="company-tasks"
          title={`Your companies' open tasks${companyTasks.length ? ` (${companyTasks.length})` : ""}`}
          icon={Building2}
          tone={companyTasks.length ? "neutral" : "ok"}
          subtitle="Open tasks across the companies you manage."
        >
          {companyTasks.length > 0 ? (
            <WaitingList items={companyTasks} linkFor={linkFor} now={now} />
          ) : (
            <Muted>No other open tasks across your companies right now.</Muted>
          )}
        </Card>
      </div>
    );
  }
  return (
    <div style={{ display: "grid", gap: 16, minWidth: 0 }}>
      {updating ? <div role="status"><Muted>{updatingText(updating)}</Muted></div> : null}
      <TodayHero health={view.health} today={view.today} waiting={view.waiting} problems={view.problems} warnings={warnings} agentAlerts={agentAlerts} activeAgents={activeAgents} runAlert={runLine} linkFor={linkFor}>
        {!load.roles?.operatorAgentId ? (
          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", padding: "10px 12px", borderRadius: 12, background: accent.soft, border: `1px solid ${accent.border}` }}>
            <Bot size={16} color={accent.solid} aria-hidden="true" style={{ flexShrink: 0 }} />
            <span style={{ fontSize: 13, color: tokens.fg, lineHeight: 1.5, flex: "1 1 220px" }}>No Operator yet. The Operator checks all of this every morning and sends you one short brief.</span>
            <a {...linkFor(teamSetupPath("operator"))} style={setupLinkStyle}>Fix in Setup</a>
          </div>
        ) : null}
      </TodayHero>

      <Card
        id="waiting"
        title={`Waiting on you${view.waiting.filter(needsAction).length ? ` (${view.waiting.filter(needsAction).length})` : ""}`}
        icon={Inbox}
        tone={view.waiting.some((w) => w.kind === "money" || w.kind === "legal") ? "bad" : view.waiting.some(needsAction) ? "warn" : "ok"}
        subtitle={view.waiting.some((w) => w.ask) ? "Questions from agents first, then decisions only you can make." : "Decisions only you can make, most urgent first."}
        actions={<WaitingKinds items={view.waiting} />}
      >
        <WaitingList items={view.waiting} linkFor={linkFor} now={now} onDismiss={onDismiss} />
        <WaitingOthers items={view.waitingOthers ?? []} agents={view.agents} linkFor={linkFor} now={now} />
      </Card>

      <FlowsSummary view={view.flows} linkFor={linkFor} />

      <div style={{ display: "grid", gap: 10, minWidth: 0 }}>
        {shownNumbers > 0 || showAllNumbers ? (
          <div style={KPI_GROUPS_ROW}>
            {numbers.filter((g) => showAllNumbers || g.shown.length > 0).map((g) => (
              <KpiGroup key={g.group} group={g.group} kpis={g.shown} hidden={g.all.length - g.shown.length} linkFor={linkFor} now={now} />
            ))}
          </div>
        ) : null}
        {totalNumbers > shownNumbers || showAllNumbers ? (
          <div style={{ display: "flex", gap: 10, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", minWidth: 0 }}>
            <Muted>
              {showAllNumbers
                ? `All ${totalNumbers} numbers, zeros included.`
                : shownNumbers === 0
                  ? `No numbers need you: all ${totalNumbers} are at zero.`
                  : `${totalNumbers - shownNumbers} more ${totalNumbers - shownNumbers === 1 ? "number is" : "numbers are"} at zero${quietGroups.length ? ` (nothing to report in ${quietGroups.join(", ")})` : ""}.`}
            </Muted>
            <Button type="button" variant="secondary" style={smallToggle} onClick={() => setShowAllNumbers((v) => !v)} aria-expanded={showAllNumbers}>
              {showAllNumbers ? "Show fewer numbers" : "Show all numbers"}
            </Button>
          </div>
        ) : null}
      </div>

      <Card title="What the agents did" icon={Activity} subtitle={windowHours === 24 ? "The last 24 hours" : "The last 7 days"} actions={toggle}>
        {hostPending ? <Muted>Loading…</Muted> : <ActivityList groups={view.activity} linkFor={linkFor} now={now} runs={runs} />}
      </Card>

      <Card
        id="agents"
        title="Agents"
        icon={Bot}
        subtitle="Status, spend against budget, and quality this month."
        actions={<a {...linkFor("/costs")} style={{ display: "inline-flex", alignItems: "center", minHeight: 32, fontSize: 13, fontWeight: 600, color: tokens.primary, textDecoration: "none" }}>Costs →</a>}
      >
        {hostPending ? <Muted>Loading…</Muted> : <AgentsTable rows={view.agents} linkFor={linkFor} now={now} />}
      </Card>

      <Card
        id="health"
        title="System health"
        icon={HeartPulse}
        tone={view.health}
        strip={view.health !== "ok"}
        subtitle={failing ? `${view.problems} ${view.problems === 1 ? "problem" : "problems"} · ${warnings} ${warnings === 1 ? "warning" : "warnings"}. The checks that pass are hidden.` : "Every check passes."}
        actions={(
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <Light status={view.health} />
            {totalChecks > failing || showAllChecks ? (
              <Button type="button" variant="secondary" style={smallToggle} onClick={() => setShowAllChecks((v) => !v)} aria-expanded={showAllChecks}>
                {showAllChecks ? "Show problems only" : `Show all ${totalChecks} checks`}
              </Button>
            ) : null}
          </div>
        )}
      >
        <HealthSummary groups={view.healthGroups} />
        {load.healthIssueId ? (
          <a {...linkFor(`/issues/${load.healthIssueId}`)} style={{ fontSize: 13, fontWeight: 600, color: tokens.primary, textDecoration: "none" }}>Open the System health issue →</a>
        ) : null}
        <HealthList groups={view.healthGroups} linkFor={linkFor} now={now} backup={view.backup} showAll={showAllChecks} />
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Dashboard widget and sidebar
// ---------------------------------------------------------------------------

/** Nothing on the dashboard for a person without the Cockpit. */
/** The Watch live chip: behind the same gate as the widgets, so a person without the Cockpit sees and polls nothing. */
export function BrowserLiveChip(props: PluginWidgetProps) {
  const access = useAccess(useAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="widget">
      <BrowserLiveChipBody {...props} />
    </AccessGate>
  );
}

/**
 * The task side panel's "Live browser" tab (PAR-16238 T3). The host shows it only while the worker's
 * `browser.live.tab-visible` says so; the gate still keeps a person without the Cockpit from polling anything.
 */
export function BrowserLiveTab(props: PluginTaskSidePanelTabProps) {
  const access = useAccess(useAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="widget">
      <BrowserLiveTabBody {...props} />
    </AccessGate>
  );
}

export function CompanyTodayWidget(props: PluginWidgetProps) {
  const access = useAccess(useAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="widget">
      <CompanyTodayCard {...props} />
    </AccessGate>
  );
}

function CompanyTodayCard({ context }: PluginWidgetProps) {
  const data = useCockpitData(context.companyId, { light: true });
  const linkFor = useWidgetLinkFor(context);
  if (!context.companyId) return null;
  if (!data.view) {
    return <TodayCardStatus loading={data.loading} error={data.error} onRetry={() => void data.reload()} linkFor={linkFor} />;
  }
  return <TodayCard waiting={data.view.waiting.filter(needsAction).length} others={data.view.waitingOthers?.length ?? 0} health={data.view.health} today={data.view.today} headline={data.view.headline} linkFor={linkFor} />;
}

/**
 * Nothing while the access check loads, so the entry does not flash for a person without access. The Clients,
 * Marketing, Finance and Hosted groups (nav.tsx) stay: they lead to other modules, each of which gates its own page.
 */
export function CockpitSidebar(props: PluginSidebarProps) {
  const access = useAccess(useAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="sidebar">
      <CockpitSidebarEntry {...props} />
    </AccessGate>
  );
}

function CockpitSidebarEntry({ context }: PluginSidebarProps) {
  const hostNavigation = useHostNavigation();
  const location = useHostLocation();
  // Shared with the Clients / Marketing / Finance groups: one light load for the whole sidebar.
  const view = useSidebarView(context.companyId, location.pathname);
  const waiting = view?.waiting.filter(needsAction).length ?? 0;
  const urgent = view?.waiting.some((w) => w.kind === "money" || w.kind === "legal") ?? false;
  const health = view?.health ?? "ok";
  const href = hostNavigation.resolveHref("/cockpit");
  const isActive = typeof window !== "undefined" && window.location.pathname === href;
  return (
    <a
      {...hostNavigation.linkProps("/cockpit")}
      aria-current={isActive ? "page" : undefined}
      className={[
        "flex items-center gap-2.5 mx-2 rounded-lg px-2 py-1.5 text-(length:--text-compact) font-medium transition-colors",
        isActive ? "bg-sidebar-accent text-sidebar-accent-foreground" : "text-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
      ].join(" ")}
      style={{ textDecoration: "none" }}
    >
      <span aria-hidden="true" className="relative shrink-0">
        <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 12l4-4" />
          <path d="M12 7v1M7 12h1M16 12h1" />
        </svg>
        {health !== "ok" ? (
          <span style={{ position: "absolute", top: -2, right: -2, width: 7, height: 7, borderRadius: 999, background: tone(health).solid }} />
        ) : null}
      </span>
      <span className="flex-1 truncate">Cockpit</span>
      {waiting ? (
        <span
          aria-label={`${waiting} waiting on you${urgent ? " (money or legal)" : ""}`}
          style={{ minWidth: 18, height: 18, padding: "0 5px", borderRadius: 999, fontSize: 11, fontWeight: 650, display: "inline-grid", placeItems: "center", background: tone(urgent ? "bad" : "warn").soft, color: tone(urgent ? "bad" : "warn").fg }}
        >
          {waiting}
        </span>
      ) : null}
    </a>
  );
}
