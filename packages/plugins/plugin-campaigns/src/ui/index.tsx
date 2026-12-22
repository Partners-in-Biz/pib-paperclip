import { withHelp } from "./help-page.js";
import { snapshotPlaceholder } from "./placeholder.js";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  DataTable,
  useHostLocation,
  useHostNavigation,
  type PluginPageProps,
  type PluginSidebarProps,
} from "@paperclipai/plugin-sdk/ui";
import {
  BarChart,
  Button,
  CircleCheckBig,
  ClientWorkspaceBar,
  CompactRows,
  EmptyState,
  Field,
  Input,
  KpiCard,
  LayoutDashboard,
  LimitedClientPicker,
  Modal,
  Page,
  PageFrame,
  PageMessage,
  Pill,
  PreferencesPanel,
  type PreferencesLoadResult,
  type PreferencesSaveResult,
  Select,
  Send,
  Settings,
  Tabs,
  TextArea,
  Toolbar,
  TriangleAlert,
  errorText,
  fluidColumns,
  readLimitedTo,
  tokens,
  tone,
  useIsNarrow,
} from "@partnersinbiz/pib-plugin-ui";
import { AccessGate, GetStarted, useAccess, useGroupedNav, usePluginSetupStatus, useUrlTab } from "@partnersinbiz/pib-plugin-ui";
import { useAccessMe, useCampaignsAction } from "./actions.js";
import { clientScopeFromSearch, formatClientParam, parseClientParam, withClientParam, type ClientKind, type ClientScope } from "@partnersinbiz/pib-plugin-kit/client-ref";
import { resolvePluginUiBase } from "@partnersinbiz/pib-plugin-kit/oauth-client";
import { ModuleOffBanner, useModuleEnabled } from "./module-switch.js";
import type { CampaignSeries } from "../series.js";
import { clientSummaryModel, type ClientSummaryRow } from "../client-link.js";
import { approvalState, DELIVERY_LABEL, deliveryLabel, modeChoices, modeOf } from "../detail.js";
import { CampaignsOverview, STATUS_LABEL, StatusPill, awaitingApproval, percent } from "./overview.js";
import { WeeklyReview } from "./weekly-review.js";
import { OutreachRulesEditor, type RulesChangeResult } from "./outreach-rules.js";
import type { RulesView } from "../outreach-editor.js";
import { LeadSourcingPanel } from "./lead-sourcing.js";
import { runCrmAction, type AddPeopleApi, type ApplyResult, type ClientLeadsResult, type CrmCall, type ImportCounts, type ListMember, type PickResult, type PreviewResult } from "./add-people.js";
import { prospectingCall, type LeadsApi, type LeadsPageData, type PromoteOutcome } from "./leads.js";
import { CampaignDetail, ModePill, audienceText, type CampaignDetailData } from "./detail.js";
import type { CampaignChange } from "../db.js";
import type { ResultsPayload } from "./results.js";
import type { CampaignState } from "../attention.js";

const PLUGIN_ID = "partnersinbiz.campaigns";
const MAILBOX_ID = "partnersinbiz.mailbox";

type AudienceMode = "tags" | "client_contacts" | "client_contact";

interface Campaign {
  id: string;
  name: string;
  description: string;
  status: string;
  autopilotMode?: "off" | "safe" | "full";
  fromName: string;
  fromLocal: string;
  audienceTags: string[];
  audienceMode?: AudienceMode;
  client?: { kind: ClientKind; id: string; name: string | null } | null;
  steps: Array<{ position: number; delayDays: number; subject: string; body: string; variant?: "a" | "b"; channel?: "email" | "sms" | "whatsapp" }>;
  stats: { enrolled: number; running: number; done: number };
  approvalIssueId: string | null;
  approvalStatus: string | null;
  /** What its current approval approves (S5-07): the leads or the launch. Null for an ordinary campaign. */
  approvalKind?: "tranche" | "launch" | null;
  delivery?: "issue" | "email" | "auto";
  winnerVariant?: "a" | "b" | null;
  launchedAt?: string | null;
  /** Why the last launch on approval failed (the approval went back to the approver). */
  launchError?: string | null;
  /** Where it stands in plain words, and what needs a person. Absent from an older worker. */
  state?: CampaignState | null;
  /** Its client is one of our own brands: approved like an own campaign. */
  ownBrand?: boolean;
}

interface AbSuggestion {
  verdict: string;
  suggestion: "a" | "b" | null;
  sends: { a: number; b: number };
  replies: { a: number; b: number };
  replyRate: { a: number | null; b: number | null };
  reason: string;
  winnerVariant?: "a" | "b" | null;
}

interface WorkspaceClient {
  kind: ClientKind;
  id: string;
  name: string | null;
  detail: string | null;
  found: boolean;
  contactCount: number | null;
}

interface BrandGroup { client: { kind: ClientKind; id: string; name: string }; campaigns: Campaign[]; byCampaign?: Record<string, { sent: number; replies: number }> }
interface Snapshot {
  campaigns: Campaign[];
  settingsSaved?: boolean;
  client?: WorkspaceClient | null;
  series?: CampaignSeries;
  suppressed?: number;
  doNotContact?: { sms: number; whatsapp: number };
  /** On the own page: each of our own brands with its campaigns. */
  brands?: BrandGroup[];
  /** The list of our own brands could not be read: brand groups may be missing. */
  brandsUnread?: boolean;
  /** In a client workspace: this client is one of our own brands. */
  ownBrand?: boolean;
  /** Only for a limited person (access stage B2): the client shown and his clients, read with `readLimitedTo`. */
  limitedTo?: { client: string; clients: Array<{ client: string; name: string }> };
}
type TabId = "overview" | "campaigns" | "review" | "preferences";
type CreateKind = "campaign" | "step" | "ab" | null;

function defaultAudience(scope: ClientScope): AudienceMode {
  if (!scope) return "tags";
  return scope.kind === "company" ? "client_contacts" : "client_contact";
}

/** `search` with `key` set, or removed when `value` is null. Returns "" or "?…". */
function withParam(search: string, key: string, value: string | null): string {
  const params = new URLSearchParams(search);
  if (value) params.set(key, value);
  else params.delete(key);
  const text = params.toString();
  return text ? `?${text}` : "";
}

/** Page layout for a client workspace: the shared client bar replaces the page header. */
function WorkspacePage({ header, picker, message, children }: { header: ReactNode; picker?: ReactNode; message?: string; children: ReactNode }) {
  return (
    <PageFrame accent="campaigns">
      {header}
      {picker}
      <PageMessage message={message} />
      {children}
    </PageFrame>
  );
}

/** "Client campaigns: N running, M waiting for approval"; several clients are listed, each linking into its workspace. */
function ClientSummaryLine({ rows, linkProps }: { rows: ClientSummaryRow[]; linkProps: (href: string) => Record<string, unknown> }) {
  const model = clientSummaryModel(rows);
  if (!model) return null;
  const style = { margin: "0 0 12px", fontSize: 13, color: tokens.muted, overflowWrap: "anywhere" as const };
  const linkStyle = { color: tokens.primary, fontWeight: 600 };
  if (model.inline) {
    const only = model.items[0]!;
    return (
      <p data-testid="client-summary" style={style}>
        {model.text}{" ("}
        <a {...linkProps(only.href)} style={linkStyle}>{only.name}</a>{")"}
      </p>
    );
  }
  return (
    <div data-testid="client-summary" style={style}>
      <p style={{ margin: 0 }}>{model.text}</p>
      <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
        {model.items.map((item) => (
          <li key={item.href}>
            <a {...linkProps(item.href)} style={linkStyle}>{item.name}</a>: {item.text}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** One line above the tabs: what cannot work yet, and the link that fixes it. */
function Banner({ text, link, linkProps }: { text: string; link: { label: string; href: string }; linkProps: (href: string) => Record<string, unknown> }) {
  const colors = tone("warn");
  return (
    <div role="status" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 13, lineHeight: 1.4, padding: "8px 12px", borderRadius: 10, border: `1px solid ${colors.border}`, background: `linear-gradient(90deg, ${colors.soft}, transparent 80%), ${tokens.card}`, minWidth: 0 }}>
      <TriangleAlert size={15} aria-hidden="true" style={{ color: colors.solid, flexShrink: 0 }} />
      <span style={{ flex: "1 1 200px", minWidth: 0 }}>{text}</span>
      <a {...linkProps(link.href)} style={{ fontWeight: 600, color: tokens.primary, whiteSpace: "nowrap" }}>{link.label} →</a>
    </div>
  );
}

/** What needs a person, above everything else: one line per campaign, with the way in. Nothing when all is well. */
/** The name of a group in the list: our own campaigns, or one of our own brands with the way into its workspace. */
function GroupHeading({ name, count, note, link }: { name: string; count: number; note?: string; link?: { label: string; props: Record<string, unknown> } }) {
  return (
    <div style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap", minWidth: 0 }}>
      <h2 style={{ margin: 0, fontSize: 14, fontWeight: 650, overflowWrap: "anywhere" }}>{name}</h2>
      <span style={{ fontSize: 12.5, color: tokens.muted }}>{count} {count === 1 ? "campaign" : "campaigns"}{note ? ` · ${note}` : ""}</span>
      {link ? <a {...link.props} style={{ fontSize: 12.5, fontWeight: 600, color: tokens.primary, marginLeft: "auto", whiteSpace: "nowrap" }}>{link.label} →</a> : null}
    </div>
  );
}

function NeedsAttention({ campaigns, brandOf, onOpen }: { campaigns: Campaign[]; brandOf?: (id: string) => string | null; onOpen: (id: string) => void }) {
  const items = campaigns.filter((campaign) => campaign.state?.attention);
  if (items.length === 0) return null;
  return (
    <section aria-label="Needs attention" style={{ display: "grid", gap: 6, padding: "10px 12px", borderRadius: 10, border: `1px solid ${tone("warn").border}`, background: tokens.card, minWidth: 0 }}>
      <h2 style={{ margin: 0, fontSize: 12, fontWeight: 650, letterSpacing: "0.06em", textTransform: "uppercase", color: tokens.muted, display: "flex", gap: 6, alignItems: "center" }}>
        <TriangleAlert size={13} aria-hidden="true" style={{ color: tone("warn").solid }} /> Needs attention ({items.length})
      </h2>
      <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 6 }}>
        {items.map((campaign) => (
          <li key={campaign.id} style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", fontSize: 13, lineHeight: 1.45, minWidth: 0 }}>
            <span style={{ flex: "1 1 260px", minWidth: 0, overflowWrap: "anywhere" }}>
              <strong style={{ fontWeight: 600 }}>{brandOf?.(campaign.id) ? `${brandOf(campaign.id)}: ` : ""}{campaign.name}</strong>
              <span style={{ color: campaign.state!.tone === "bad" ? tone("bad").fg : tokens.muted }}> · {campaign.state!.attention}</span>
            </span>
            <Button type="button" variant="secondary" style={{ height: 28, fontSize: 12.5 }} onClick={() => onOpen(campaign.id)}>Open</Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export const CampaignsPage = withHelp(CampaignsPageMain);
export { CampaignCanvasCard } from "./canvas-card.js";

/** The page asks `access.me` first; closed shows the "no access" page (the guard still refuses every call). */
function CampaignsPageMain(props: PluginPageProps) {
  const access = useAccess(useAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="page" moduleName="Campaigns">
      <CampaignsPageBody {...props} />
    </AccessGate>
  );
}

function CampaignsPageBody({ context }: PluginPageProps) {
  const location = useHostLocation();
  const navigation = useHostNavigation();
  const narrow = useIsNarrow();
  const scope = useMemo(() => clientScopeFromSearch(location.search), [location.search]);
  const scopeKey = scope ? formatClientParam(scope) : "own";
  const load = useCampaignsAction("campaigns.load");
  const loadDetail = useCampaignsAction("campaigns.detail");
  const loadResults = useCampaignsAction("campaigns.results");
  const loadChanges = useCampaignsAction("campaigns.changes");
  const loadClientSummary = useCampaignsAction("campaigns.client-summary");
  const [clientRows, setClientRows] = useState<ClientSummaryRow[]>([]);
  const [clientError, setClientError] = useState<string | null>(null);
  const createCampaign = useCampaignsAction("campaigns.create-campaign");
  const loadPreferences = useCampaignsAction("campaigns.preferences-load");
  const savePreferences = useCampaignsAction("campaigns.preferences-save");
  const loadRules = useCampaignsAction("campaigns.outreach-rules");
  const changeRule = useCampaignsAction("campaigns.outreach-rules-change");
  const addStep = useCampaignsAction("campaigns.add-step");
  const launch = useCampaignsAction("campaigns.launch");
  const requestApproval = useCampaignsAction("campaigns.request-approval");
  const approveCampaign = useCampaignsAction("campaigns.approve");
  const sendBackCampaign = useCampaignsAction("campaigns.send-back");
  const pause = useCampaignsAction("campaigns.pause");
  const setMode = useCampaignsAction("campaigns.set-mode");
  const saveAssessment = useCampaignsAction("campaigns.set-li-assessment");
  const resume = useCampaignsAction("campaigns.resume");
  const complete = useCampaignsAction("campaigns.complete");
  const moveCampaign = useCampaignsAction("campaigns.move");
  const setOwnBrand = useCampaignsAction("campaigns.set-own-brand");
  const abSuggestion = useCampaignsAction("campaigns.ab-suggestion");
  const declareWinner = useCampaignsAction("campaigns.declare-winner");
  const approveChange = useCampaignsAction("campaigns.approve-change");
  const rejectChange = useCampaignsAction("campaigns.reject-change");
  const undoVariant = useCampaignsAction("campaigns.undo-variant");
  const clearWinner = useCampaignsAction("campaigns.clear-winner");
  const enrollPerson = useCampaignsAction("campaigns.enroll");
  const audiencePreview = useCampaignsAction("campaigns.audience-preview");
  const audienceImport = useCampaignsAction("campaigns.audience-import");
  const audienceAdd = useCampaignsAction("campaigns.audience-add");
  const audienceTick = useCampaignsAction("campaigns.audience-tick");
  const audienceMembers = useCampaignsAction("campaigns.audience-members");
  const audienceContacts = useCampaignsAction("campaigns.audience-contacts");
  const audienceLeads = useCampaignsAction("campaigns.audience-leads");
  const audiencePickLeads = useCampaignsAction("campaigns.audience-pick-leads");
  const promoteTranche = useCampaignsAction("campaigns.promote-tranche");
  const [ab, setAb] = useState<AbSuggestion | null>(null);
  const [delivery, setDelivery] = useState<"issue" | "email" | "auto">("issue");
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [detail, setDetail] = useState<CampaignDetailData | null>(null);
  const [message, setMessage] = useState("");
  const [loadError, setLoadError] = useState("");
  const [abError, setAbError] = useState("");
  const [busy, setBusy] = useState(false);
  // `?tab=` opens a tab and switching tabs updates the address, so links can point at a tab.
  const [tab, setTab] = useUrlTab<TabId>(scope ? ["overview", "campaigns", "review"] : ["overview", "campaigns", "review", "preferences"], "overview", { path: "/campaigns", search: location.search, navigate: navigation.navigate });
  // `?campaign=<id>` opens that campaign's detail, so an approval can link straight to what goes out.
  const openId = new URLSearchParams(location.search).get("campaign");
  // "Finish setting up Campaigns" on the overview until its required setup is done.
  const setupStatus = usePluginSetupStatus(PLUGIN_ID, context.companyId);
  // Emails go out through the Mailbox's Gmail; its own checklist says whether Gmail is connected.
  const mailboxStatus = usePluginSetupStatus(MAILBOX_ID, context.companyId);
  const [search, setSearch] = useState("");
  const [create, setCreate] = useState<CreateKind>(null);
  const [selectedCampaignId, setSelectedCampaignId] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [audienceTags, setAudienceTags] = useState("");
  const [audienceMode, setAudienceMode] = useState<AudienceMode>(defaultAudience(scope));
  const [stepSubject, setStepSubject] = useState("");
  const [stepChannel, setStepChannel] = useState<"email" | "sms" | "whatsapp">("email");
  const [stepTemplate, setStepTemplate] = useState("");
  const [stepBody, setStepBody] = useState("");
  const [stepDelay, setStepDelay] = useState("0");

  // The lead sourcing panel's Prospecting calls (W2-19), stable so the panel loads once.
  const prospectingRun = useCallback(
    (action: string, params: Record<string, unknown>) => runCrmAction(context.companyId!, prospectingCall(action, params)),
    [context.companyId],
  );

  async function refresh() {
    setSnapshot((await load({ client: scope, uiBase: await resolvePluginUiBase(PLUGIN_ID, import.meta.url) })) as Snapshot);
  }
  // A limited person (access stage B2) works in one of his clients' workspaces at a time: the load opens his first
  // when the page names none, and the address follows it, so the header, tabs and new campaigns are that client's.
  const limitedTo = useMemo(() => readLimitedTo(snapshot?.limitedTo), [snapshot]);
  const openClient = (client: string) => navigation.navigate(withClientParam("/campaigns", parseClientParam(client)), { replace: !scope });
  useEffect(() => {
    if (limitedTo && !scope && !openId) openClient(limitedTo.client);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [limitedTo, scopeKey, openId]);

  async function refreshDetail(id: string | null = openId) {
    setDetail(id ? ((await loadDetail({ campaignId: id })) as CampaignDetailData) : null);
  }

  useEffect(() => {
    if (!context.companyId) return;
    setSnapshot(null);
    setMessage("");
    setLoadError("");
    refresh().catch((error: unknown) => {
      setLoadError(errorText(error));
      setMessage(errorText(error));
    });
  }, [context.companyId, scopeKey]);

  // Own page only: how the client campaigns are doing, one line.
  useEffect(() => {
    if (!context.companyId || scope) {
      setClientRows([]);
      setClientError(null);
      return;
    }
    setClientError(null);
    loadClientSummary({})
      .then((result) => setClientRows(((result as { clients?: ClientSummaryRow[] }).clients ?? [])))
      .catch((err: unknown) => {
        setClientRows([]);
        setClientError(err instanceof Error && err.message ? err.message : "Could not load the client campaigns summary.");
      });
  }, [context.companyId, scopeKey]);

  useEffect(() => {
    if (!context.companyId || !openId) {
      setDetail(null);
      return;
    }
    let live = true;
    setDetail(null);
    loadDetail({ campaignId: openId })
      .then((result) => {
        if (live) setDetail(result as CampaignDetailData);
      })
      .catch((error: unknown) => {
        if (live) {
          setLoadError(errorText(error));
          setMessage(errorText(error));
        }
      });
    return () => {
      live = false;
    };
  }, [context.companyId, openId]);

  async function run(work: () => Promise<unknown>, success: string | ((result: unknown) => string)) {
    setMessage("");
    setBusy(true);
    try {
      const result = await work();
      await refresh();
      if (openId) await refreshDetail(openId);
      setMessage(typeof success === "function" ? success(result) : success);
      setCreate(null);
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  function approvedMessage(result: unknown): string {
    const outcome = (result ?? {}) as { launched?: boolean; alreadyLaunched?: boolean; enrolled?: number; error?: string };
    if (outcome.error) return `Approved, but it could not launch: ${outcome.error}`;
    if (outcome.alreadyLaunched) return "Approved. It had already launched.";
    return `Approved and launched: ${outcome.enrolled ?? 0} enrolled.`;
  }
  function openCampaign(id: string) {
    setMessage("");
    const brand = (snapshot?.brands ?? []).find((group) => group.campaigns.some((campaign) => campaign.id === id));
    const base = brand ? withParam(location.search, "client", formatClientParam(brand.client)) : location.search;
    navigation.navigate(`/campaigns${withParam(base, "campaign", id)}`);
  }
  function closeCampaign() {
    setMessage("");
    navigation.navigate(`/campaigns${withParam(location.search, "campaign", null)}`, { replace: true });
  }

  function openNewCampaign() {
    setAudienceMode(defaultAudience(scope));
    setDelivery("issue");
    setCreate("campaign");
  }

  function openAddStep(campaignId: string) {
    setSelectedCampaignId(campaignId);
    setCreate("step");
  }

  function openAb(campaignId: string) {
    setSelectedCampaignId(campaignId);
    setAb(null);
    setAbError("");
    setCreate("ab");
    abSuggestion({ campaignId })
      .then((result) => setAb(result as AbSuggestion))
      .catch((error: unknown) => {
        setAbError(errorText(error));
        setMessage(errorText(error));
      });
  }

  const approvalRequested = "Approval requested. It launches by itself once a person approves it.";
  const client = scope ? snapshot?.client ?? null : null;
  const clientName = client?.name ?? "this client";
  const barName = client?.name ?? (snapshot ? "Unknown client" : snapshotPlaceholder(loadError, "Loading…"));
  const q = search.trim().toLowerCase();
  const all = snapshot?.campaigns ?? [];
  const campaigns = useMemo(() => all.filter((c) => !q || c.name.toLowerCase().includes(q) || (c.state?.label ?? STATUS_LABEL[c.status] ?? c.status).toLowerCase().includes(q)), [snapshot, q]);
  const brandGroups = scope ? [] : snapshot?.brands ?? [];
  const everything = [...all, ...brandGroups.flatMap((group) => group.campaigns)];
  const waitingCount = everything.filter(awaitingApproval).length;
  const byCampaign: Record<string, { sent: number; replies: number } | undefined> = { ...Object.assign({}, ...brandGroups.map((group) => group.byCampaign ?? {})), ...(snapshot?.series?.byCampaign ?? {}) };
  const matches = (c: Campaign) => !q || c.name.toLowerCase().includes(q) || (c.state?.label ?? STATUS_LABEL[c.status] ?? c.status).toLowerCase().includes(q);
  const newCampaignButton = <Button type="button" onClick={openNewCampaign}>+ New campaign</Button>;
  // One "+ New campaign": in the header once there are campaigns, else in the empty state.
  const headerAction = snapshot && all.length > 0 ? newCampaignButton : undefined;
  const pageMessage = message
    || (scope && client && !client.found
      ? `${client.name ?? "This client"} is not in the Campaigns client list yet. Run the CRM "resync" action, then reload this page.`
      : undefined);
  const gmail = mailboxStatus?.items.find((item) => item.key === "gmail") ?? null;
  const settingsItem = setupStatus?.items.find((item) => item.key === "settings") ?? null;
  const linkProps = (href: string) => navigation.linkProps(href) as unknown as Record<string, unknown>;
  const showTags = audienceMode !== "client_contact";

  /** The one next step for a campaign in the list; everything else is in its detail. */
  function rowAction(campaign: Campaign): ReactNode {
    const small = { height: 30, fontSize: 12.5 };
    if (campaign.status !== "draft") {
      return campaign.state?.key === "stuck" ? <Button type="button" variant="secondary" style={small} onClick={() => openCampaign(campaign.id)}>See what is stuck</Button> : null;
    }
    const state = approvalState(campaign);
    // Sent back: the agent is fixing it and asks again itself.
    if (campaign.state?.key === "sent-back") return null;
    if (campaign.steps.length === 0) return <Button type="button" variant="secondary" style={small} onClick={() => openAddStep(campaign.id)}>Add the first email</Button>;
    if (state.key === "not-requested") return <Button type="button" style={small} disabled={busy} onClick={() => void run(() => requestApproval({ campaignId: campaign.id }), approvalRequested)}>Request approval</Button>;
    if (state.key === "leads-approved") return <Button type="button" variant="secondary" style={small} onClick={() => openCampaign(campaign.id)}>Open the leads</Button>;
    if (state.key === "approved") return <Button type="button" style={small} disabled={busy} onClick={() => void run(() => launch({ campaignId: campaign.id }), "Campaign launched")}>Launch now</Button>;
    if (state.key === "could-not-launch") return <Button type="button" variant="secondary" style={small} onClick={() => openCampaign(campaign.id)}>See why</Button>;
    if (campaign.state?.key === "with-reviewer") return null;
    return <Button type="button" style={small} onClick={() => openCampaign(campaign.id)}>Review and approve</Button>;
  }

  const modeLabel = (c: Campaign) => modeChoices().find((m) => m.mode === modeOf(c))!.label;

  /** A needs-you marker for a phone row. */
  function rowFlag(campaign: Campaign): ReactNode {
    if (campaign.state) return <Pill tone={campaign.state.tone} dot>{campaign.state.label}</Pill>;
    const state = approvalState(campaign);
    if (campaign.status !== "draft") return null;
    if (state.key === "could-not-launch") return <Pill tone="bad" dot>Could not launch</Pill>;
    if (state.key === "waiting") return <Pill tone="warn" dot>Awaiting approval</Pill>;
    if (state.key === "not-requested") return <Pill tone="info" dot>Draft</Pill>;
    return null;
  }

  /** The campaigns of one group (our own, or one brand) as a table, or as rows on a phone. */
  function campaignList(rows: Campaign[]): ReactNode {
    return (
      narrow ? (
            <CompactRows
              label="Campaigns"
              rows={rows}
              title={(c) => c.name}
              meta={(c) => `${c.state?.detail ?? `${STATUS_LABEL[c.status] ?? c.status} · ${c.stats.enrolled} enrolled`} · Mode: ${modeLabel(c)}`}
              trailing={rowFlag}
              onOpen={(c) => openCampaign(c.id)}
              empty="No campaigns match."
            />
          ) : (
            <DataTable
              columns={[
                { key: "name", header: "Campaign", render: (value, row) => {
                  const campaign = row as unknown as Campaign;
                  return (
                    <div style={{ display: "grid", gap: 2, minWidth: 0 }}>
                      <button
                        type="button"
                        onClick={() => openCampaign(campaign.id)}
                        title="See every email, who gets it and when"
                        style={{ appearance: "none", border: "none", background: "transparent", padding: 0, textAlign: "left", font: "inherit", fontWeight: 600, color: tokens.fg, cursor: "pointer", textDecoration: "underline", textUnderlineOffset: 3, textDecorationColor: tokens.border, overflowWrap: "anywhere" }}
                      >
                        {String(value)}
                      </button>
                      <span style={{ fontSize: 12.5, color: tokens.muted, overflowWrap: "anywhere" }}>{audienceText(campaign)}</span>
                      <span><ModePill campaign={campaign} /></span>
                    </div>
                  );
                } },
                { key: "status", header: "Where it stands", render: (value, row) => {
                  const campaign = row as unknown as Campaign;
                  if (!campaign.state) return <StatusPill status={String(value)} />;
                  return (
                    <div style={{ display: "grid", gap: 3, minWidth: 0, justifyItems: "start" }}>
                      <Pill tone={campaign.state.tone} dot>{campaign.state.label}</Pill>
                      {campaign.state.detail ? <span style={{ fontSize: 12.5, color: tokens.muted, lineHeight: 1.4, overflowWrap: "anywhere" }}>{campaign.state.detail}</span> : null}
                    </div>
                  );
                } },
                { key: "stepCount", header: "Emails", width: "70px" },
                { key: "enrolled", header: "People", width: "70px", render: (value, row) => (row.status === "draft" ? <span style={{ color: tokens.muted }} title="Nobody is enrolled until it launches. Open it to see who would get it.">—</span> : String(value)) },
                { key: "replyRate", header: "Replies", width: "110px", render: (_value, row) => {
                  const counts = byCampaign[String(row.id)];
                  return counts?.sent ? <span style={{ fontVariantNumeric: "tabular-nums" }}>{percent(counts.replies / counts.sent)} <span style={{ color: tokens.muted }}>of {counts.sent}</span></span> : <span style={{ color: tokens.muted }}>—</span>;
                } },
                { key: "id", header: "Next step", width: "180px", render: (_value, row) => rowAction(row as unknown as Campaign) },
              ]}
              rows={rows.map((c) => ({ ...c, enrolled: c.stats.enrolled, stepCount: new Set(c.steps.map((s) => s.position)).size }))}
              emptyMessage="No campaigns match."
            />
          )
    );
  }

  const openCampaignId = openId;
  const addPeopleApi = useMemo<AddPeopleApi | undefined>(() => {
    if (!openCampaignId || !context.companyId) return undefined;
    const companyId = context.companyId;
    const campaignId = openCampaignId;
    return {
      preview: (input) => audiencePreview({ campaignId, ...input }) as Promise<PreviewResult>,
      importFile: (input) => audienceImport({ campaignId, ...input }) as Promise<ApplyResult>,
      addOne: (input) => audienceAdd({ campaignId, ...input }) as Promise<ApplyResult>,
      contacts: (input) => audienceContacts({ campaignId, ...input }) as Promise<PickResult>,
      tick: (contactIds) => audienceTick({ campaignId, contactIds }) as Promise<{ tag: string; count: number; crm: CrmCall }>,
      members: () => audienceMembers({ campaignId }) as Promise<{ members: ListMember[] }>,
      leads: ({ cursor }) => audienceLeads({ campaignId, cursor }) as Promise<ClientLeadsResult>,
      pickLeads: (leadIds) => audiencePickLeads({ campaignId, leadIds }) as Promise<{ added: number; counts: ImportCounts; listName: string }>,
      runCrm: (call) => runCrmAction(companyId, call),
    };
  }, [openCampaignId, context.companyId, audiencePreview, audienceImport, audienceAdd, audienceContacts, audienceTick, audienceMembers, audienceLeads, audiencePickLeads]);

  const leadsApi = useMemo<LeadsApi | undefined>(() => {
    const icpId = detail?.campaign.icpId;
    const campaignId = detail?.campaign.id;
    const trancheApproved = Boolean(detail?.campaign.trancheApprovedAt);
    if (!icpId || !context.companyId) return undefined;
    const companyId = context.companyId;
    const call = (action: string, params: Record<string, unknown>) => runCrmAction(companyId, prospectingCall(action, { icpId, ...params }));
    return {
      list: ({ status, cursor }) => call("prospecting.leads-list", { status, cursor }) as Promise<LeadsPageData>,
      reject: (candidateIds) => call("prospecting.leads-reject", { candidateIds }) as Promise<{ ok?: boolean; error?: string; rejected: number }>,
      accept: (candidateIds) => call("prospecting.leads-accept", { candidateIds }) as Promise<{ ok?: boolean; error?: string; accepted: number; held: Array<{ id: string; reason: string }> }>,
      // W1-22: once the tranche is approved, Add to the CRM (the CRM import runs in this person's session).
      promotion: campaignId && trancheApproved ? { promote: () => promoteTranche({ campaignId }) as Promise<PromoteOutcome>, runCrm: (c: CrmCall) => runCrmAction(companyId, c) } : undefined,
    };
  }, [detail?.campaign.icpId, detail?.campaign.id, detail?.campaign.trancheApprovedAt, context.companyId, promoteTranche]);

  const body = (
    <>
      <ModuleOffBanner companyId={context.companyId} pluginKey={PLUGIN_ID} />
      {gmail && gmail.status !== "done" ? (
        <Banner text="Emails can't go out: Gmail isn't connected in the Mailbox." link={{ label: "Connect Gmail", href: "/mailbox?tab=mailboxes&connect=gmail" }} linkProps={linkProps} />
      ) : null}
      {snapshot && snapshot.settingsSaved === false ? (
        <Banner text="Due emails won't go out until the Campaigns settings are saved once." link={{ label: "Open settings", href: settingsItem?.href ?? "/company/settings/instance/plugins" }} linkProps={linkProps} />
      ) : null}
      {openId ? (
        <div style={{ display: "grid", gap: 14, minWidth: 0 }}>
          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", minWidth: 0 }}>
            <Button type="button" variant="secondary" style={{ height: 30, fontSize: 12.5 }} onClick={closeCampaign}>← All campaigns</Button>
            <h2 style={{ margin: 0, fontSize: 18, fontWeight: 650, minWidth: 0, overflowWrap: "anywhere" }}>{detail?.campaign.name ?? "Campaign"}</h2>
          </div>
          {detail ? (
          <CampaignDetail
            key={detail.campaign.id}
            data={detail}
            initialTab={detail.state?.key === "stuck" ? "people" : "summary"}
            linkFor={linkProps}
            actions={{
              busy,
              onRequestApproval: () => void run(() => requestApproval({ campaignId: detail.campaign.id }), approvalRequested),
              onLaunch: () => void run(() => launch({ campaignId: detail.campaign.id }), "Campaign launched"),
              onAddStep: () => openAddStep(detail.campaign.id),
              onPause: () => void run(() => pause({ campaignId: detail.campaign.id }), "Campaign paused"),
              onSaveAssessment: (text) => void run(() => saveAssessment({ campaignId: detail.campaign.id, text }), (result) => ((result as { approvalReset?: boolean }).approvalReset ? "Assessment saved. The open approval request was cancelled; ask again." : "Assessment saved")),
              onSetMode: (mode) => void run(() => setMode({ campaignId: detail.campaign.id, mode }), `Agent mode set to ${mode === "off" ? "Off" : mode === "full" ? "Auto" : "Safe"}`),
              onResume: () => void run(() => resume({ campaignId: detail.campaign.id }), "Campaign resumed"),
              onEnrollNew: () => void run(() => launch({ campaignId: detail.campaign.id }), "New audience contacts enrolled and the campaign is running"),
              onComplete: () => {
                if (window.confirm(`Complete ${detail.campaign.name}? Nobody gets its later emails after this.`)) void run(() => complete({ campaignId: detail.campaign.id }), "Campaign completed");
              },
              onAb: () => openAb(detail.campaign.id),
              onApproveChange: (changeId, input) => void run(() => approveChange({ campaignId: detail.campaign.id, changeId, ...input }), "Approved. The new version is live for people enrolled from now."),
              onRejectChange: (changeId, note) => void run(() => rejectChange({ campaignId: detail.campaign.id, changeId, note }), "Rejected. The agent sees your note."),
              onUndoVariant: (position) => {
                if (window.confirm("Undo this B version? New people get A again; people already on B finish on B.")) void run(() => undoVariant({ campaignId: detail.campaign.id, position }), "Undone. New people get A again.");
              },
              onClearWinner: () => {
                if (window.confirm("Clear the declared winner? New people are split between A and B again.")) void run(() => clearWinner({ campaignId: detail.campaign.id }), "Winner cleared. New people are split between A and B again.");
              },
              addPeople: addPeopleApi,
              leads: leadsApi,
              onPeopleAdded: (text) => void run(async () => undefined, text),
              onEnrollPerson: (contactId) => void run(() => enrollPerson({ campaignId: detail.campaign.id, contactId }), "Enrolled. Their first email follows the campaign's timing."),
              onChanges: () => loadChanges({ campaignId: detail.campaign.id }) as Promise<{ changes: CampaignChange[] }>,
              onResults: (range) => loadResults({ campaignId: detail.campaign.id, ...range }) as Promise<ResultsPayload>,
              onApprove: (input) => void run(() => approveCampaign({ campaignId: detail.campaign.id, ...input }), approvedMessage),
              onSendBack: (note) => void run(() => sendBackCampaign({ campaignId: detail.campaign.id, note }), "Sent back. The campaign's agent has a task to fix it."),
              onMove: (client) => {
                if (!window.confirm("Move this draft? It will go out as the new sender and use that sender's do-not-email list: someone who opted out of the old sender's emails is not on the new list. If approval was asked for, it is cancelled.")) return;
                void run(async () => {
                const moved = (await moveCampaign({ campaignId: detail.campaign.id, client: client ?? "own" })) as { client?: { kind: ClientKind; id: string } | null };
                // It lives in another workspace now: follow it there.
                navigation.navigate(`/campaigns${withParam(withParam(location.search, "client", moved.client ? formatClientParam(moved.client) : null), "campaign", detail.campaign.id)}`, { replace: true });
                }, "Moved. If approval was asked for, ask again: the sender changed.");
              },
            }}
          />
          ) : <p style={{ margin: 0, fontSize: 13, color: tokens.muted }}>{snapshotPlaceholder(loadError, "Loading the campaign…")}</p>}
        </div>
      ) : (
        <>
          {scope?.kind === "company" && snapshot ? (
            <p style={{ margin: 0, fontSize: 13, color: tokens.muted, lineHeight: 1.5, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <span style={{ flex: "1 1 320px", minWidth: 0 }}>
                {snapshot.ownBrand
                  ? `${clientName} is one of our own brands. Its campaigns go out as ${clientName}, keep their own do-not-email list, and are approved like our own campaigns.`
                  : `${clientName} is a client: its campaigns need the client's written yes and your approval.`}
              </span>
              {/* Closed to a limited person (own brands are company-wide): the worker refuses it, so the page leaves it out. */}
              {limitedTo ? null : <Button
                type="button"
                variant="secondary"
                style={{ height: 28, fontSize: 12.5 }}
                disabled={busy}
                title="Only a company owner or admin can change this."
                onClick={() => {
                  const own = !snapshot.ownBrand;
                  const question = own
                    ? `Mark ${clientName} as one of our own brands? Its campaigns will be approved like our own: no client's written yes.`
                    : `${clientName} is a client after all? Its campaigns will need the client's written yes again.`;
                  if (window.confirm(question)) void run(() => setOwnBrand({ client: formatClientParam(scope), own }), own ? `${clientName} is now one of our own brands.` : `${clientName} is a client again.`);
                }}
              >
                {snapshot.ownBrand ? "Not one of ours" : "Mark as one of our own brands"}
              </Button>}
            </p>
          ) : null}
          <NeedsAttention campaigns={everything} brandOf={(id) => brandGroups.find((group) => group.campaigns.some((campaign) => campaign.id === id))?.client.name ?? null} onOpen={openCampaign} />
      <Tabs
        tabs={[
          { id: "overview", label: "Overview", icon: LayoutDashboard },
          { id: "campaigns", label: "Campaigns", icon: Send, count: waitingCount || null, countTone: "warn" },
          { id: "review", label: "Weekly review", icon: CircleCheckBig },
          ...(scope ? [] : [{ id: "preferences", label: "Preferences", icon: Settings }]),
        ]}
        active={tab}
        onChange={(id) => { setTab(id as TabId); setSearch(""); setMessage(""); }}
      />

      {tab === "overview" ? <GetStarted status={setupStatus} hasData={all.length > 0} moduleName="Campaigns" linkFor={linkProps} /> : null}
      {tab === "overview" ? (
        snapshot ? (
          <CampaignsOverview
            campaigns={snapshot.campaigns}
            series={snapshot.series}
            suppressed={snapshot.suppressed ?? 0}
            doNotContact={snapshot.doNotContact}
            onNew={newCampaignButton}
            onList={() => { setTab("campaigns"); setSearch(""); }}
            onAb={openAb}
            onOpen={openCampaign}
          />
        ) : <p style={{ margin: 0, fontSize: 13, color: tokens.muted }}>{snapshotPlaceholder(loadError)}</p>
      ) : null}

      {tab === "review" ? <WeeklyReview client={scope ? formatClientParam(scope) : null} /> : null}

      {tab === "preferences" ? (
        <PreferencesPanel
          load={() => loadPreferences({}) as Promise<PreferencesLoadResult>}
          save={(patch) => savePreferences({ patch }) as Promise<PreferencesSaveResult>}
        />
      ) : null}
      {tab === "preferences" ? (
        <OutreachRulesEditor load={() => loadRules({}) as Promise<RulesView>} change={(input) => changeRule(input) as Promise<RulesChangeResult>} />
      ) : null}
      {tab === "preferences" && context.companyId ? <LeadSourcingPanel key={context.companyId} run={prospectingRun} /> : null}

      {tab === "campaigns" ? (
        <div style={{ display: "grid", gap: 12 }}>
          {everything.length > 5 ? <Toolbar search={search} onSearchChange={setSearch} searchPlaceholder="Search campaigns…" /> : null}
          {!snapshot ? <p style={{ margin: 0, fontSize: 13, color: tokens.muted }}>{snapshotPlaceholder(loadError)}</p> : everything.length === 0 && brandGroups.length === 0 ? (
            <EmptyState
              title={scope ? `No campaigns for ${clientName} yet` : "No campaigns yet"}
              icon={Send}
              description={scope
                ? "Create a campaign for this client and add its emails, then request approval. It launches by itself once a person approves."
                : "Create a campaign and add its emails, then request approval. It launches by itself once a person approves."}
              action={newCampaignButton}
            />
          ) : (
            <>
              {!scope && snapshot?.brandsUnread ? <p style={{ margin: 0, fontSize: 13, color: tokens.muted }}>Our own brands could not be read just now, so their campaigns are not listed here. Reload the page.</p> : null}
              {brandGroups.length > 0 ? <GroupHeading name="Our own campaigns" count={campaigns.length} /> : null}
              {campaigns.length > 0 || brandGroups.length === 0 ? campaignList(campaigns) : <p style={{ margin: 0, fontSize: 13, color: tokens.muted }}>{q ? "No campaigns match." : "None yet."}</p>}
              {brandGroups.map((group) => {
                const rows = group.campaigns.filter(matches);
                return (
                  <div key={group.client.id} style={{ display: "grid", gap: 8, marginTop: 10, minWidth: 0 }}>
                    <GroupHeading name={group.client.name} count={rows.length} note="One of our own brands" link={{ label: `Open ${group.client.name}`, props: linkProps(`/campaigns?client=${encodeURIComponent(formatClientParam(group.client))}&tab=campaigns`) }} />
                    {rows.length > 0 ? campaignList(rows) : <p style={{ margin: 0, fontSize: 13, color: tokens.muted }}>{q ? "No campaigns match." : `No campaigns for ${group.client.name} yet. Open ${group.client.name} to create one, or move a draft there from its Summary.`}</p>}
                  </div>
                );
              })}
            </>
          )}
        </div>
      ) : null}

        </>
      )}


      <Modal
        open={create === "campaign"}
        title={scope ? `New campaign for ${clientName}` : "New campaign"}
        description="Next you add its emails, then request approval."
        onClose={() => setCreate(null)}
        footer={(
          <>
            <Button type="button" variant="secondary" onClick={() => setCreate(null)}>Cancel</Button>
            <Button type="button" disabled={busy} onClick={() => void run(async () => {
              const created = (await createCampaign({
                name,
                description,
                audienceTags: showTags ? audienceTags.split(",").map((tag) => tag.trim()).filter(Boolean) : [],
                delivery,
                ...(scope ? { client: scope, audienceMode } : {}),
              })) as { id?: string };
              setName("");
              setDescription("");
              setAudienceTags("");
              if (created?.id) openCampaign(created.id);
            }, "Campaign created. Add its first email.")}>Create</Button>
          </>
        )}
      >
        <Field label="Name"><Input value={name} onChange={(event) => setName(event.target.value)} required /></Field>
        <Field label="Description"><TextArea value={description} onChange={(event) => setDescription(event.target.value)} /></Field>
        <Field label="Delivery">
          <Select value={delivery} onChange={(event) => setDelivery(event.target.value === "email" ? "email" : event.target.value === "auto" ? "auto" : "issue")}>
            <option value="issue">{DELIVERY_LABEL.issue}: the agent sends each email</option>
            <option value="email">{DELIVERY_LABEL.email}: sent automatically</option>
            <option value="auto">{DELIVERY_LABEL.auto}: needed for SMS and WhatsApp steps</option>
          </Select>
        </Field>
        {scope ? (
          <Field label="Audience">
            <Select value={audienceMode} onChange={(event) => setAudienceMode(event.target.value as AudienceMode)}>
              {scope.kind === "company" ? (
                <option value="client_contacts">
                  Contacts at this company{client?.contactCount != null ? ` (${client.contactCount})` : ""}
                </option>
              ) : (
                <option value="client_contact">{client?.name ? `${client.name} only` : "This contact only"}</option>
              )}
              <option value="tags">Tagged contacts (whole CRM)</option>
            </Select>
          </Field>
        ) : null}
        {showTags ? (
          <Field label={audienceMode === "client_contacts" ? "Only contacts with these tags (optional, comma separated)" : "Audience tags (comma separated)"}>
            <Input value={audienceTags} onChange={(event) => setAudienceTags(event.target.value)} placeholder="hot, prospect" />
          </Field>
        ) : null}
        {showTags && audienceMode === "tags" && !audienceTags.trim() ? (
          <p style={{ margin: 0, fontSize: 12.5, color: tokens.muted, lineHeight: 1.45 }}>
            No tags means all CRM contacts. The approval will say "All contacts" with the count, and unsubscribed or bounced addresses are always left out.
          </p>
        ) : null}
      </Modal>

      <Modal open={create === "step"} title="Add a step" description="It goes out after the campaign's last step. Adding one to a campaign waiting for approval cancels that request." onClose={() => setCreate(null)} footer={(
        <>
          <Button type="button" variant="secondary" onClick={() => setCreate(null)}>Cancel</Button>
          <Button type="button" disabled={busy} onClick={() => void run(async () => {
            await addStep({
              campaignId: selectedCampaignId,
              channel: stepChannel,
              ...(stepChannel === "email" ? { subject: stepSubject } : {}),
              ...(stepChannel === "whatsapp" && stepTemplate.trim() ? { templateRef: stepTemplate.trim() } : {}),
              body: stepBody,
              delayDays: Number(stepDelay || 0),
            });
            setStepSubject("");
            setStepBody("");
            setStepTemplate("");
            setStepDelay("0");
          }, "Step added")}>Add step</Button>
        </>
      )}>
        <Field label="Channel">
          <Select value={stepChannel} onChange={(event) => setStepChannel(event.target.value === "sms" ? "sms" : event.target.value === "whatsapp" ? "whatsapp" : "email")}>
            <option value="email">Email</option>
            <option value="sms">SMS (needs automatic delivery, Twilio set up and each person's opt-in)</option>
            <option value="whatsapp">WhatsApp (needs automatic delivery, Twilio set up and each person's opt-in)</option>
          </Select>
        </Field>
        {stepChannel === "email" ? <Field label="Subject"><Input value={stepSubject} onChange={(event) => setStepSubject(event.target.value)} required /></Field> : null}
        <Field label={stepChannel === "email" ? "Email text" : "Message text"}><TextArea value={stepBody} onChange={(event) => setStepBody(event.target.value)} rows={6} placeholder={stepChannel === "email" ? "Hi {{first_name|there}},\n\n…\n\nWe add who sent this and how to unsubscribe for you." : "Hi {{first_name|there}}, …  (We add 'Reply STOP to opt out.' for you.)"} /></Field>
        {stepChannel === "whatsapp" ? <Field label="WhatsApp template (optional, HX…)"><Input value={stepTemplate} onChange={(event) => setStepTemplate(event.target.value)} placeholder="HXxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" /></Field> : null}
        <Field label="Days to wait after the previous email (or after launch for the first)"><Input type="number" min={0} value={stepDelay} onChange={(event) => setStepDelay(event.target.value)} /></Field>
      </Modal>

      <Modal open={create === "ab"} title="A/B results" onClose={() => setCreate(null)} footer={(
        <>
          <Button type="button" variant="secondary" onClick={() => setCreate(null)}>Close</Button>
          <Button type="button" variant={ab?.suggestion === "a" ? "primary" : "secondary"} disabled={!ab || busy} onClick={() => void run(() => declareWinner({ campaignId: selectedCampaignId, winner: "a" }), "A declared the winner")}>Declare A</Button>
          <Button type="button" variant={ab?.suggestion === "b" ? "primary" : "secondary"} disabled={!ab || busy} onClick={() => void run(() => declareWinner({ campaignId: selectedCampaignId, winner: "b" }), "B declared the winner")}>Declare B</Button>
        </>
      )}>
        {ab ? (
          <div style={{ display: "grid", gap: 10, fontSize: 13 }}>
            <div style={{ display: "grid", gridTemplateColumns: fluidColumns(130), gap: 10 }}>
              {(["a", "b"] as const).map((variant) => (
                <KpiCard
                  key={variant}
                  size="sm"
                  label={`Version ${variant.toUpperCase()}`}
                  value={percent(ab.replyRate[variant])}
                  tone={(ab.winnerVariant ?? ab.suggestion) === variant ? "ok" : "neutral"}
                  hint={`${ab.replies[variant]} of ${ab.sends[variant]} replied`}
                  icon={(ab.winnerVariant ?? ab.suggestion) === variant ? CircleCheckBig : undefined}
                />
              ))}
            </div>
            <BarChart
              bare
              title="Reply rate"
              items={(["a", "b"] as const).map((variant) => ({ label: `Version ${variant.toUpperCase()}`, value: (ab.replyRate[variant] ?? 0) * 100, tone: (ab.winnerVariant ?? ab.suggestion) === variant ? "ok" as const : "neutral" as const }))}
              formatValue={(v) => `${v.toFixed(1).replace(/\.0$/, "")}%`}
            />
            <p style={{ margin: 0 }}>{ab.reason}</p>
            <p style={{ margin: 0, color: tokens.muted }}>
              {ab.suggestion ? `Suggested winner: ${ab.suggestion.toUpperCase()}. You decide.` : "No winner suggested yet."}
              {ab.winnerVariant ? ` Current winner: ${ab.winnerVariant.toUpperCase()}.` : ""}
            </p>
          </div>
        ) : (
          <p style={{ margin: 0, fontSize: 13, color: tokens.muted }}>{snapshotPlaceholder(abError, "Loading…")}</p>
        )}
      </Modal>
    </>
  );

  if (scope) {
    return (
      <WorkspacePage
        header={(
          <ClientWorkspaceBar
            client={{ kind: scope.kind, id: scope.id, name: barName, detail: client?.detail ?? null }}
            active="campaigns"
            linkProps={navigation.linkProps}
            ownPath={limitedTo ? null : "/campaigns"}
            actions={headerAction}
          />
        )}
        picker={limitedTo ? <LimitedClientPicker limitedTo={limitedTo} disabled={busy} onPick={openClient} /> : null}
        message={pageMessage}
      >
        {body}
      </WorkspacePage>
    );
  }

  return (
    <Page
      title="Campaigns"
      accent="campaigns"
      description="Our own campaigns, and those of our own brands. A client's campaigns live in that client's workspace, opened from the CRM."
      message={pageMessage}
      actions={headerAction}
    >
      {clientError ? <p role="alert" data-testid="client-summary-error" style={{ margin: "0 0 12px", fontSize: 13, color: tokens.fg, overflowWrap: "anywhere" }}>Client campaigns summary unavailable: {clientError}</p> : null}
      {clientRows.length > 0 ? <ClientSummaryLine rows={clientRows} linkProps={linkProps} /> : null}
      {body}
    </Page>
  );
}

export function CampaignsSidebar(props: PluginSidebarProps) {
  // Nothing while the access check loads, so the entry does not flash for a person without access.
  const access = useAccess(useAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="sidebar">
      <CampaignsSidebarEntry {...props} />
    </AccessGate>
  );
}

function CampaignsSidebarEntry({ context }: PluginSidebarProps) {
  // Hidden when the company switched Campaigns off in Setup; shown while loading.
  const enabled = useModuleEnabled(context.companyId, PLUGIN_ID);
  // The Cockpit's Clients / Marketing / Finance group shows this page instead (pib-plugin-ui NAV_GROUPS).
  const grouped = useGroupedNav("partnersinbiz.campaigns", context.companyId);
  if (enabled === false || grouped !== false) return null;
  return (
    <SidebarNavLink to="/campaigns" label="Campaigns" icon={(
      <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2Z" />
        <path d="M18 9h2a2 2 0 0 1 2 2v8l-4-4h-4a2 2 0 0 1-2-2" />
      </svg>
    )} />
  );
}

function SidebarNavLink({ to, label, icon }: { to: string; label: string; icon: ReactNode }) {
  const hostNavigation = useHostNavigation();
  const href = hostNavigation.resolveHref(to);
  const isActive = typeof window !== "undefined" && window.location.pathname === href;
  return (
    <a
      {...hostNavigation.linkProps(to)}
      aria-current={isActive ? "page" : undefined}
      className={[
        "flex items-center gap-2.5 mx-2 rounded-lg px-2 py-1.5 text-(length:--text-compact) font-medium transition-colors",
        isActive ? "bg-sidebar-accent text-sidebar-accent-foreground" : "text-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
      ].join(" ")}
      style={{ textDecoration: "none" }}
    >
      <span aria-hidden="true" className="relative shrink-0">{icon}</span>
      <span className="flex-1 truncate">{label}</span>
    </a>
  );
}
