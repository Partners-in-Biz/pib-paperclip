import { withHelp } from "./help-page.js";
export { MailCanvasCard } from "./canvas-card.js";
import { useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { useHostLocation,
  DataTable,
  useHostNewIssue,
  useHostNavigation,
  type PluginPageProps,
  type PluginSidebarProps,
} from "@paperclipai/plugin-sdk/ui";
import { rememberOAuthStart, resolvePluginUiBase } from "@partnersinbiz/pib-plugin-kit/oauth-client";
import { ColdLanePanel } from "./cold-lane-panel.js";
import { DraftEditor } from "./draft-editor.js";
import { MailContext, TaskChip, type TaskLink } from "./mail-context.js";
import { ModuleOffBanner, useModuleEnabled } from "./module-switch.js";
import { useAccessMe, useMailboxAction } from "./actions.js";
import {
  BarChart,
  BarList,
  Bot,
  Button,
  ChartColumn,
  ChartPie,
  CircleAlert,
  CompactRows,
  DonutChart,
  EmptyState,
  Field,
  FileText,
  GiveToAgentButton,
  IconBadge,
  Inbox,
  Input,
  KpiCard,
  LayoutDashboard,
  ListChecks,
  Mail,
  MailCheck,
  Modal,
  Page,
  Pill,
  RefreshCw,
  Select,
  SectionCard,
  Send,
  Settings as SettingsIcon,
  Sparkles,
  PreferencesPanel,
  StatusDot,
  Tabs,
  TextArea,
  Toolbar,
  breakAnywhere,
  errorText,
  fluidColumns,
  formatDateTime,
  formatShortDate,
  seriesColor,
  tokens,
  tone,
  useIsNarrow,
  type Segment,
} from "@partnersinbiz/pib-plugin-ui";
import { AccessGate, GetStarted, useAccess, useGroupedNav, usePluginSetupStatus, useUrlTab } from "@partnersinbiz/pib-plugin-ui";
import type { DailySeries } from "../daily.js";
import { CATEGORY_NAMES, SEND_SERIES, accountTone, categoryColor, categorySegments, categoryTone, draftTone, isSyncing, receivedColumns, sendColumns, sendTone } from "./series.js";
import { taskLinkLine } from "./view.js";
import { MAP_TYPE_NAMES, canSendFrom, connectReadiness, dnsRecordLine, domainFacts, domainStatusLabel, domainTone, draftRecipients, espCapLine, espReputationLine, espStatusLabel, espStatusTone, holdLiftedLine, missingTechnical, recentTime, sendBlock, sentBy, suggestMapping, trackingLine, trackingOn } from "./view.js";

const PLUGIN_KEY = "partnersinbiz.mailbox";

interface Settings {
  /** The Mailbox settings page (worker 0.3.0+). */
  href?: string;
  saved: boolean;
  publicBaseUrl: string | null;
  redirectUri: string | null;
  encryptionKey: boolean;
  googleClientId: boolean;
  googleClientSecret: boolean;
  /** Connecting asks for the address first: its domain picks the Google sign-in (worker 0.14.0+). */
  googleRouting?: boolean;
  jev: boolean;
  labelPrefix: string;
  sendRatePerMinute: number;
  triageIssues: boolean;
  /** Private R2 storage for get-attachment links. */
  r2?: boolean;
  /** Who gets mailbox access without asking (0.5.0). */
  autoDelegate?: string;
  domainChecks?: boolean;
  unsubscribeSecret?: boolean;
}
interface Suppression { email: string; scope: "marketing" | "all"; reason: string; source: string; at: string }
interface Account {
  id: string;
  address: string;
  provider: string;
  owner_user_id?: string | null;
  status: "manual" | "connected" | "needs_reconnect" | "disconnected";
  is_default: boolean;
  has_credential: boolean;
  cold_lane?: boolean;
  last_sync_at: string | null;
  last_error: string | null;
  sync_stats: { stored?: number; triaged?: number; mode?: string } | null;
  visibility?: "private" | "shared";
  shared_with_user_ids?: string[];
  auto_tasks_mode?: "company_default" | "owner" | "off";
  can_manage?: boolean;
  is_owner?: boolean;
  /** The client this mailbox belongs to (0.5.0): it sends only that client's mail. */
  client_kind?: string | null;
  client_ref?: string | null;
  from_name?: string | null;
  /** `email-provider`: a send-only account of the email provider (worker 0.6.0+); everything else is Gmail. */
  kind?: string;
  reply_to?: string | null;
}
interface DnsInstruction { type: string; host: string; hostInZone: string; value: string; priority: number | null; purpose: string; status: string }
interface EspDomainView {
  domain: string;
  status: string;
  ready: boolean;
  account: { id: string; address: string; fromName: string | null; replyTo: string | null; status: string } | null;
  client: { kind: string; ref: string; name: string | null } | null;
  region: string | null;
  verifiedAt: string | null;
  checkedAt: string | null;
  cap: { cap: number; day: number | null; warming: boolean; source: string; sentToday: number; remaining: number };
  reputation: { sent: number; hardBounces: number; complaints: number; bounceRate: number | null; complaintRate: number | null; problems: Array<{ message: string }>; clearedDay?: string | null } | null;
  /** What the provider last said about tracking for this domain (worker 0.6.1+); a client message is refused through a domain with either on. */
  tracking?: { open: boolean | null; click: boolean | null } | null;
  /** A person lifted the reputation hold (worker 0.6.1+). */
  holdLifted?: { at: string; by: string | null; day: string | null } | null;
  dns: { zone: string; records: DnsInstruction[]; dmarc: DnsInstruction | null; steps: string[]; whoAddsIt: string; afterwards: string } | null;
}
/** The email provider's state and sending domains (worker 0.6.0+). */
interface EspOverview {
  enabled: boolean;
  ready: { domains: boolean; sending: boolean };
  blockers: string[];
  webhookUrl: string | null;
  providerState: { code: string | null; detail: string | null; at: string } | null;
  domains: EspDomainView[];
}
interface Delegation { id: string; account_id: string; agent_id: string; can_read?: boolean; can_draft?: boolean; can_send: boolean; source?: string }
interface DomainProblem { severity: string; message: string; fix: string }
interface DomainRow {
  domain: string;
  status: string;
  sendReady: boolean;
  checkedAt: string;
  statusSince: string;
  source: string;
  mx: string | null;
  spf: string | null;
  dkim: string | null;
  dmarc: string | null;
  problems: DomainProblem[];
}
interface ClientMapView { id: string; matchType: string; pattern: string; clientKind: string; clientRef: string; clientName: string | null; note: string | null }
interface ClientMapOverview {
  maps: ClientMapView[];
  unmapped: Array<{ domain: string; messages: number; lastReceivedAt: string | null; sampleMessageId: string | null }>;
}
interface DomainCheckResult {
  domain: string;
  applicable?: boolean;
  note?: string;
  status: string;
  healthy?: boolean;
  sendReady?: boolean;
  problems?: DomainProblem[];
  manual?: string[];
  onboarding?: { steps: string[]; dig: string[]; alreadyDone: string[] };
}
interface Draft {
  id: string;
  account_id: string;
  subject: string;
  body?: string;
  status: string;
  direction: string;
  send_error: string | null;
  to_addrs: Array<{ email: string; name?: string | null }> | null;
  cc_addrs?: Array<{ email: string }> | null;
  bcc_addrs?: Array<{ email: string }> | null;
  created_at?: string | null;
  drafted_by?: { kind: "agent" | "user"; id: string } | null;
  is_reply?: boolean;
  has_html?: boolean;
  use_signature?: boolean;
  files?: Array<{ id: string; name: string; mime: string; bytes: number }>;
  rewrite_requested?: { note: string; requested_at: string } | null;
  linked?: boolean;
}
interface Snapshot {
  viewer?: { userId: string | null; isAdmin: boolean; scoped: boolean };
  settings: Settings;
  accounts: Account[];
  delegations: Delegation[];
  messages: Draft[];
  unreadCount: number;
  sendCounts: Record<string, number>;
  categoryCounts: Record<string, number>;
  categories: string[];
  /** Per-day counts for the charts (worker 0.2.3+). */
  daily?: DailySeries;
  /** The do-not-email list, newest first (worker 0.3.0+). */
  suppressions?: Suppression[];
  /** Last SPF, DKIM, DMARC and MX check of each sending domain (worker 0.5.0+). */
  domains?: DomainRow[];
  /** Client mail mappings and the sender domains of mail waiting for one (worker 0.5.0+). */
  clientMaps?: ClientMapOverview | null;
  /** The email provider and its sending domains (worker 0.6.0+). */
  esp?: EspOverview | null;
}
interface InboxMessage {
  id: string;
  account_id: string;
  subject: string;
  snippet: string | null;
  from: { email: string; name?: string | null } | null;
  received_at: string | null;
  created_at: string;
  is_read: boolean;
  category: string | null;
  urgency: number | null;
  needs_reply: number | null;
  phishing: number | null;
  client_kind: string | null;
  client_ref: string | null;
  client_name: string | null;
  attachments: Array<{ filename: string }>;
  gmail_thread_id?: string | null;
  reply_to: { plugin: string; kind: string } | null;
  /** `needs_mapping`: it looks like a client's mail but no mapping says so (worker 0.5.0+). */
  map_state?: string | null;
  visitor?: { email: string; name?: string | null } | null;
}
interface ClientOption { ref: string; name: string; kind: string }
interface SendRequest {
  key: string;
  status: "sending" | "sent" | "failed" | "retrying";
  /** Campaign or sequence mail: suppressed addresses are left out and it carries List-Unsubscribe. */
  marketing?: boolean;
  /** Recipients left out because they are on the do-not-email list. */
  skipped?: Array<{ email: string; scope: string; reason: string }>;
  permanent: boolean;
  attempts: number;
  error: string | null;
  sourcePlugin: string;
  context: { plugin: string; kind: string; id: string } | null;
  from: string | null;
  to: string[];
  subject: string;
  sentAt: string | null;
  createdAt: string;
}
interface TriageStats {
  days: number;
  questions: Array<{ question: string; total: number; corrected: number; accuracy: number | null; avgConfidence: number }>;
  categories: Record<string, number>;
}
interface NamedAgent { id: string; name: string; status: string }

const TAB_IDS = ["overview", "inbox", "sent", "drafts", "mailboxes", "triage", "preferences"] as const;
type TabId = (typeof TAB_IDS)[number];
type CreateKind = "mailbox" | "delegation" | "copy-delegations" | "draft" | "domain" | "client-map" | "account-client" | "account-sharing" | "esp-domain" | "esp-limits" | "esp-hold" | null;
type Preview = { kind: "draft"; id: string } | { kind: "mail"; id: string } | { kind: "send"; key: string } | null;

const URGENCY_NAMES = ["Can wait", "Normal", "Soon", "Urgent"];
const REASON_NAMES: Record<string, string> = { unsubscribed: "Unsubscribed", bounced: "Hard bounce", complained: "Complained", manual: "Added by a person" };
const SOURCE_NAMES: Record<string, string> = { "partnersinbiz.mailbox": "Mailbox", "partnersinbiz.crm": "CRM", "partnersinbiz.campaigns": "Campaigns" };
const QUESTION_NAMES: Record<string, string> = { category: "Category", urgency: "Urgency", needs_reply: "Needs a reply", phishing: "Suspicious mail", client: "Which client" };
const DRAFT_STATUS: Record<string, string> = { draft: "Draft", queued: "Queued" };
const TECH_ANCHOR = "technical-setup";

/** Where a delegation came from, for the table: the defaults and answered asks are not a person's click. */
function sourceNote(row: { source?: string }): string {
  return row.source === "default" ? " · given automatically" : row.source === "ask" ? " · you approved" : "";
}

/** "5 min ago" for the last day, then "28 Sep" (the year only when it is not this year). */
function whenText(value: string | null | undefined, now: Date = new Date()): string {
  return recentTime(value, now) ?? formatShortDate(value ?? null, now);
}

function Chip({ children, tone: t = "neutral" }: { children: ReactNode; tone?: "neutral" | "warn" | "danger" | "bad" | "ok" | "info" | "accent" }) {
  return <Pill size="sm" tone={t === "danger" ? "bad" : t}>{children}</Pill>;
}

/** Colour for a category in charts (stable per category). */
function categoryFill(category: string): Pick<Segment, "color" | "tone"> {
  const c = categoryColor(category);
  return c === "neutral" ? { tone: "neutral" } : { color: seriesColor(c) };
}

function SortingChips({ row }: { row: InboxMessage }) {
  const urgency = row.urgency == null ? null : Math.max(0, Math.min(3, Math.round(row.urgency)));
  return (
    <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
      {row.category ? <Chip tone={categoryTone(row.category)}>{CATEGORY_NAMES[row.category] ?? row.category}</Chip> : <Chip>Not sorted yet</Chip>}
      {urgency != null && urgency >= 2 ? <Chip tone={urgency === 3 ? "danger" : "warn"}>{URGENCY_NAMES[urgency]}</Chip> : null}
      {row.needs_reply != null && row.needs_reply >= 0.7 ? <Chip tone="warn">Needs reply</Chip> : null}
      {row.phishing != null && row.phishing >= 0.9 ? <Chip tone="danger">Suspicious</Chip> : null}
      {row.client_ref ? <Chip tone="info">{row.client_name || (row.client_kind === "contact" ? "Client (person)" : "Client")}</Chip> : null}
      {row.reply_to ? <Chip>Reply to {row.reply_to.kind}</Chip> : null}
    </div>
  );
}

/** The one flag a phone row shows for a message. */
function mailFlag(row: InboxMessage): ReactNode {
  if (row.phishing != null && row.phishing >= 0.9) return <Chip tone="danger">Suspicious</Chip>;
  const urgency = row.urgency == null ? 0 : Math.round(row.urgency);
  if (urgency >= 3) return <Chip tone="danger">Urgent</Chip>;
  if (row.needs_reply != null && row.needs_reply >= 0.7) return <Chip tone="warn">Needs reply</Chip>;
  return null;
}

function accountBadge(account: Account) {
  const label = account.status === "connected" ? "connected" : account.status === "needs_reconnect" ? "needs reconnect" : account.status === "disconnected" ? "disconnected" : "not connected";
  return <Pill tone={accountTone(account.status)} dot>{label}</Pill>;
}

function sendBadge(status: SendRequest["status"], permanent: boolean) {
  const label = status === "sent" ? "sent" : status === "failed" ? (permanent ? "failed" : "failed, can retry") : status === "retrying" ? "waiting to retry" : "sending";
  return <Pill tone={sendTone(status)} dot>{label}</Pill>;
}

/** Agent names for the company (host `GET /api/companies/:id/agents`), and people names (`/user-directory`). */
function useNames(companyId: string | null | undefined): { agents: NamedAgent[]; people: Map<string, string> } {
  const [agents, setAgents] = useState<NamedAgent[]>([]);
  const [people, setPeople] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    if (!companyId) return;
    let live = true;
    const enc = encodeURIComponent(companyId);
    const list = (body: unknown, key?: string): Array<Record<string, unknown>> => {
      const value = Array.isArray(body) ? body : key && body && typeof body === "object" ? (body as Record<string, unknown>)[key] : (body as { data?: unknown } | null)?.data;
      return Array.isArray(value) ? value.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object") : [];
    };
    fetch(`/api/companies/${enc}/agents`, { credentials: "include" })
      .then(async (res) => (res.ok ? res.json() : []))
      .then((body: unknown) => {
        if (!live) return;
        setAgents(list(body).filter((row) => typeof row.id === "string").map((row) => ({ id: String(row.id), name: typeof row.name === "string" && row.name ? row.name : "An agent", status: typeof row.status === "string" ? row.status : "" })));
      })
      .catch(() => undefined);
    fetch(`/api/companies/${enc}/user-directory`, { credentials: "include" })
      .then(async (res) => (res.ok ? res.json() : {}))
      .then((body: unknown) => {
        if (!live) return;
        const map = new Map<string, string>();
        for (const row of list(body, "users")) {
          const user = (row.user && typeof row.user === "object" ? row.user : row) as Record<string, unknown>;
          const id = typeof user.id === "string" ? user.id : typeof row.principalId === "string" ? row.principalId : null;
          const name = typeof user.name === "string" && user.name ? user.name : typeof user.email === "string" ? user.email : null;
          if (id && name) map.set(id, name);
        }
        setPeople(map);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [companyId]);
  return { agents, people };
}

/** `search` without `key`. Returns "" or "?…". */
function withoutParam(search: string, key: string): string {
  const params = new URLSearchParams(search);
  params.delete(key);
  const text = params.toString();
  return text ? `?${text}` : "";
}

/** A small ⋯ menu for secondary and destructive actions. */
function MoreMenu({ label, items }: { label: string; items: Array<{ label: string; onSelect: () => void; danger?: boolean; disabled?: boolean }> }) {
  const shown = items.filter(Boolean);
  if (shown.length === 0) return null;
  return (
    <details style={{ position: "relative" }}>
      <summary
        aria-label={label}
        title={label}
        style={{ listStyle: "none", cursor: "pointer", height: 36, minWidth: 40, padding: "0 10px", borderRadius: 9, border: `1px solid ${tokens.border}`, background: tokens.secondary, color: tokens.secondaryFg, display: "inline-grid", placeItems: "center", fontSize: 16, fontWeight: 700, userSelect: "none" }}
      >
        ⋯
      </summary>
      <div role="menu" style={{ position: "absolute", right: 0, top: 42, zIndex: 30, minWidth: 190, display: "grid", padding: 4, borderRadius: 10, border: `1px solid ${tokens.border}`, background: tokens.card, boxShadow: "0 12px 30px color-mix(in oklab, black 25%, transparent)" }}>
        {shown.map((item) => (
          <button
            key={item.label}
            type="button"
            role="menuitem"
            disabled={item.disabled}
            onClick={(event) => {
              const details = (event.currentTarget as HTMLElement).closest("details");
              if (details) details.open = false;
              item.onSelect();
            }}
            style={{ appearance: "none", border: "none", background: "transparent", textAlign: "left", padding: "9px 10px", minHeight: 40, borderRadius: 7, fontSize: 13, fontFamily: "inherit", cursor: item.disabled ? "not-allowed" : "pointer", color: item.danger ? tone("bad").fg : tokens.fg, opacity: item.disabled ? 0.55 : 1 }}
          >
            {item.label}
          </button>
        ))}
      </div>
    </details>
  );
}

/** "Connect Gmail", disabled with the reason until the one-time technical setup is done. */
function ConnectGmail({ ready, reason, onConnect, onDetails, busy, label = "Connect Gmail", center = false, askAddress = false, variant }: {
  ready: boolean;
  reason: string | null;
  onConnect: (address?: string) => void;
  onDetails: () => void;
  busy?: boolean;
  label?: string;
  center?: boolean;
  /** Ask for the address before the Google sign-in (its domain picks the sign-in). */
  askAddress?: boolean;
  variant?: "secondary";
}) {
  const [address, setAddress] = useState("");
  if (ready && askAddress) {
    const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address.trim());
    return (
      <form
        style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", justifyContent: center ? "center" : "flex-start" }}
        onSubmit={(event) => {
          event.preventDefault();
          if (valid) onConnect(address.trim());
        }}
      >
        <Input type="email" aria-label="Gmail address to connect" value={address} onChange={(event) => setAddress(event.target.value)} placeholder="name@example.com" required />
        <Button type="submit" variant={variant} disabled={busy || !valid}>{label}</Button>
      </form>
    );
  }
  if (ready) return <Button type="button" variant={variant} disabled={busy} onClick={() => onConnect()}>{label}</Button>;
  return (
    <div style={{ display: "grid", gap: 6, justifyItems: center ? "center" : "start", minWidth: 0 }}>
      <Button type="button" disabled title={reason ?? undefined}>{label}</Button>
      <span style={{ fontSize: 12.5, color: tokens.muted, lineHeight: 1.45, textAlign: center ? "center" : "left" }}>
        {reason}{" "}
        <button type="button" onClick={onDetails} style={{ appearance: "none", border: "none", background: "transparent", padding: 0, font: "inherit", color: tokens.primary, fontWeight: 600, cursor: "pointer", textDecoration: "underline", textUnderlineOffset: 2 }}>What is needed</button>
      </span>
    </div>
  );
}

function Facts({ rows }: { rows: Array<[string, ReactNode] | null | false> }) {
  return (
    <dl style={{ margin: 0, display: "grid", gridTemplateColumns: "minmax(84px, auto) minmax(0, 1fr)", gap: "8px 14px", fontSize: 13, lineHeight: 1.45 }}>
      {rows.filter((row): row is [string, ReactNode] => Boolean(row)).map(([term, value]) => (
        <div key={term} style={{ display: "contents" }}>
          <dt style={{ color: tokens.muted }}>{term}</dt>
          <dd style={{ margin: 0, minWidth: 0, overflowWrap: "anywhere" }}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Muted({ children }: { children: ReactNode }) {
  return <p style={{ margin: 0, fontSize: 12.5, color: tokens.muted, lineHeight: 1.45 }}>{children}</p>;
}

/** A subject cell that opens the row's preview. */
function OpenButton({ children, onClick, strong = true }: { children: ReactNode; onClick: () => void; strong?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{ appearance: "none", border: "none", background: "transparent", padding: 0, textAlign: "left", font: "inherit", fontWeight: strong ? 600 : 400, color: tokens.fg, cursor: "pointer", textDecoration: "underline", textUnderlineOffset: 3, textDecorationColor: tokens.border, overflowWrap: "anywhere" }}
    >
      {children}
    </button>
  );
}

/** Refresh; just the icon on a phone so the filters beside it keep their room. */
function RefreshButton({ narrow, onClick }: { narrow: boolean; onClick: () => void }) {
  return narrow
    ? <Button type="button" variant="secondary" aria-label="Refresh" title="Refresh" onClick={onClick} style={{ width: 40, padding: 0, display: "inline-grid", placeItems: "center", flexShrink: 0 }}><RefreshCw size={15} aria-hidden="true" /></Button>
    : <Button type="button" variant="secondary" onClick={onClick}>Refresh</Button>;
}

/** Keeps a dropdown, a checkbox and Refresh on one row, even on a phone. */
function OneRow({ children }: { children: ReactNode }) {
  return <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "nowrap", minWidth: 0 }}>{children}</div>;
}

export const MailboxPage = withHelp(MailboxPageMain);

/** The page asks `access.me` first; closed shows the "no access" page (the guard still refuses every call). */
function MailboxPageMain(props: PluginPageProps) {
  const access = useAccess(useAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="page" moduleName="Mailbox">
      <MailboxPageBody {...props} />
    </AccessGate>
  );
}

function MailboxPageBody({ context }: PluginPageProps) {
  const load = useMailboxAction("mailbox.load");
  const connectStart = useMailboxAction("mailbox.connect-start");
  const disconnect = useMailboxAction("mailbox.disconnect");
  const deleteAccount = useMailboxAction("mailbox.delete-account");
  const setDefault = useMailboxAction("mailbox.set-default");
  const syncNow = useMailboxAction("mailbox.sync-now");
  const loadInbox = useMailboxAction("mailbox.inbox");
  const loadSent = useMailboxAction("mailbox.sent");
  const retrySend = useMailboxAction("mailbox.retry-send");
  const correctTriage = useMailboxAction("mailbox.correct-triage");
  const loadStats = useMailboxAction("mailbox.triage-stats");
  const sendDraft = useMailboxAction("mailbox.send-draft");
  const getMessage = useMailboxAction("mailbox.get-message");
  const startReply = useMailboxAction("mailbox.start-reply");
  const deleteMail = useMailboxAction("mailbox.delete-mail");
  const createAccount = useMailboxAction("mailbox.create-account");
  const createDelegation = useMailboxAction("mailbox.create-delegation");
  const copyDelegations = useMailboxAction("mailbox.copy-delegations");
  const createDraft = useMailboxAction("mailbox.create-draft");
  const removeDelegation = useMailboxAction("mailbox.remove-delegation");
  const checkDomain = useMailboxAction("mailbox.check-domain");
  const setAccountClient = useMailboxAction("mailbox.set-account-client");
  const setAccountSharing = useMailboxAction("mailbox.set-account-sharing");
  const addClientMap = useMailboxAction("mailbox.add-client-map");
  const removeClientMap = useMailboxAction("mailbox.remove-client-map");
  const loadCrmClients = useMailboxAction("mailbox.crm-clients");
  const addSendingDomain = useMailboxAction("mailbox.add-sending-domain");
  const refreshSendingDomain = useMailboxAction("mailbox.refresh-sending-domain");
  const setSendingDomain = useMailboxAction("mailbox.set-sending-domain");
  const clearHold = useMailboxAction("mailbox.clear-reputation-hold");
  const loadPreferences = useMailboxAction("mailbox.preferences-load");
  const savePreferences = useMailboxAction("mailbox.preferences-save");
  const handoffPrepare = useMailboxAction("mailbox.handoff-prepare");
  const handoffRecord = useMailboxAction("mailbox.handoff-record");
  const loadTaskLinks = useMailboxAction("mailbox.task-links");
  const newIssue = useHostNewIssue();

  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loadError, setLoadError] = useState("");
  const [inbox, setInbox] = useState<{ messages: InboxMessage[]; clients: ClientOption[] } | null>(null);
  const [sent, setSent] = useState<SendRequest[] | null>(null);
  const [stats, setStats] = useState<TriageStats | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const hostLocation = useHostLocation();
  const hostNavigation = useHostNavigation();
  const narrow = useIsNarrow();
  // `?tab=` opens a tab and switching tabs updates the address, so links can point at a tab.
  const [tab, setTab] = useUrlTab<TabId>(TAB_IDS, "overview", { path: "/mailbox", search: hostLocation.search, navigate: hostNavigation.navigate });
  // "Finish setting up Mailbox" on the overview until its required setup is done.
  const setupStatus = usePluginSetupStatus(PLUGIN_KEY, context.companyId);
  const { agents, people } = useNames(context.companyId);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("");
  const [needsReplyOnly, setNeedsReplyOnly] = useState(false);
  const [sentStatus, setSentStatus] = useState("");
  const [create, setCreate] = useState<CreateKind>(null);
  const [preview, setPreview] = useState<Preview>(null);
  const [mailBody, setMailBody] = useState<{ id: string; text: string | null; truncated?: boolean; note?: string | null } | null>(null);
  const [chosenMail, setChosenMail] = useState<string[]>([]);
  const [address, setAddress] = useState("");
  const [provider, setProvider] = useState("gmail");
  const [accountId, setAccountId] = useState("");
  const [agentId, setAgentId] = useState("");
  const [canSend, setCanSend] = useState(false);
  const [subject, setSubject] = useState("");
  const [draftTo, setDraftTo] = useState("");
  const [draftBody, setDraftBody] = useState("");
  const [correcting, setCorrecting] = useState<InboxMessage | null>(null);
  const [fix, setFix] = useState({ category: "", urgency: "", needsReply: "", client: "" });
  const [domainInput, setDomainInput] = useState("");
  const [domainResult, setDomainResult] = useState<DomainCheckResult | null>(null);
  const [sharingAccount, setSharingAccount] = useState<Account | null>(null);
  const [sharingVisibility, setSharingVisibility] = useState<"private" | "shared">("private");
  const [sharingAll, setSharingAll] = useState(true);
  const [sharingUsers, setSharingUsers] = useState<string[]>([]);
  const [sharingAutoTasks, setSharingAutoTasks] = useState<"company_default" | "owner" | "off">("off");
  const isAdmin = snapshot?.viewer?.isAdmin !== false;

  function openSharing(account: Account) {
    setSharingAccount(account);
    const vis = account.visibility === "shared" ? "shared" : "private";
    const list = account.shared_with_user_ids ?? [];
    setSharingVisibility(vis);
    setSharingAll(list.length === 0);
    setSharingUsers(list);
    setSharingAutoTasks(account.auto_tasks_mode ?? "company_default");
    setCreate("account-sharing");
  }
  const [crmClients, setCrmClients] = useState<ClientOption[]>([]);
  const [mapForm, setMapForm] = useState({ matchType: "sender_domain", pattern: "", client: "", note: "" });
  const [bindTarget, setBindTarget] = useState<Account | null>(null);
  const [bindClient, setBindClient] = useState("");
  const [bindCopyFrom, setBindCopyFrom] = useState("");
  const [copyFromAccountId, setCopyFromAccountId] = useState("");
  const [copyToAccountId, setCopyToAccountId] = useState("");
  const [espForm, setEspForm] = useState({ domain: "", fromAddress: "", fromName: "", replyTo: "", client: "", region: "" });
  const [espAdded, setEspAdded] = useState<EspDomainView | null>(null);
  const [limitsFor, setLimitsFor] = useState<EspDomainView | null>(null);
  const [limits, setLimits] = useState({ exempt: false, cap: "" });
  const [holdFor, setHoldFor] = useState<EspDomainView | null>(null);
  const [holdReason, setHoldReason] = useState("");

  async function refresh() {
    const uiBase = await resolvePluginUiBase(PLUGIN_KEY, import.meta.url);
    setLoadError("");
    try {
      setSnapshot((await load({ uiBase })) as Snapshot);
    } catch (error) {
      setLoadError(errorText(error));
      throw error;
    }
  }
  async function refreshInbox() {
    setInbox((await loadInbox({ category: category || undefined, needsReply: needsReplyOnly, limit: 150 })) as { messages: InboxMessage[]; clients: ClientOption[] });
  }
  async function refreshSent() {
    setSent(((await loadSent({ status: sentStatus || undefined, limit: 150 })) as { requests: SendRequest[] }).requests);
  }
  async function refreshStats() {
    setStats((await loadStats({ days: 30 })) as TriageStats);
  }

  useEffect(() => {
    if (!context.companyId) return;
    if (new URLSearchParams(window.location.search).get("connected") === "gmail") {
      setMessage("Gmail connected. The first sync runs within two minutes, or click Sync.");
    }
    refresh().catch((error: unknown) => setMessage(errorText(error)));
  }, [context.companyId]);

  useEffect(() => {
    if (!context.companyId) return;
    const work = tab === "inbox" ? refreshInbox : tab === "sent" ? refreshSent : tab === "triage" ? refreshStats : null;
    work?.().catch((error: unknown) => setMessage(errorText(error)));
  }, [context.companyId, tab, category, needsReplyOnly, sentStatus]);

  async function run(work: () => Promise<unknown>, success: string) {
    setMessage("");
    setBusy(true);
    try {
      await work();
      await refresh();
      if (tab === "inbox") await refreshInbox();
      if (tab === "sent") await refreshSent();
      setMessage(success);
      setCreate(null);
      setPreview(null);
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  /** Moves mail to the Bin in Gmail and takes it off this page. */
  async function removeMail(ids: string[]) {
    const many = ids.length > 1;
    if (!window.confirm(`Delete ${many ? `${ids.length} emails` : "this email"}? ${many ? "They move" : "It moves"} to the Bin in Gmail, where Google keeps ${many ? "them" : "it"} for 30 days.`)) return;
    setMessage("");
    setBusy(true);
    try {
      const out = (await deleteMail({ messageIds: ids })) as { deleted: number; failed: Array<{ subject: string; error: string }> };
      await refreshInbox();
      await refresh();
      setChosenMail([]);
      if (!out.failed.length) setPreview(null);
      setMessage(out.failed.length ? `${out.deleted} deleted. Not deleted: ${out.failed.map((row) => `${row.subject || "(no subject)"} (${row.error})`).join("; ")}` : `${out.deleted === 1 ? "Email" : `${out.deleted} emails`} moved to the Bin in Gmail`);
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  /** Saves a draft for the reply, reply all or forward and opens it in the editor, where recipients and files can be changed. */
  async function replyTo(id: string, mode: "reply" | "reply_all" | "forward") {
    setMessage("");
    setBusy(true);
    try {
      const out = (await startReply({ messageId: id, mode })) as { id: string; skippedFiles: string[] };
      await refresh();
      setPreview({ kind: "draft", id: out.id });
      if (out.skippedFiles.length) setMessage(`These files are too large to forward from here: ${out.skippedFiles.join(", ")}`);
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  function removeAccess(row: Delegation) {
    const who = agentName(row.agent_id);
    if (!window.confirm(`Remove ${who}'s access to ${addressOf(row.account_id)}? It will not be given back automatically; only you can give it again.`)) return;
    void run(() => removeDelegation({ accountId: row.account_id, agentId: row.agent_id }), `${who}'s access was removed`);
  }
  async function ensureClients() {
    if (crmClients.length > 0) return;
    try {
      setCrmClients(((await loadCrmClients({})) as { clients: ClientOption[] }).clients);
    } catch (error) {
      setMessage(errorText(error));
    }
  }
  async function openBind(account: Account) {
    setBindTarget(account);
    setBindClient("");
    const source = accountsWithDelegations.find((a) => a.is_default && a.id !== account.id)
      ?? accountsWithDelegations.find((a) => a.id !== account.id)
      ?? null;
    setBindCopyFrom(source?.id ?? "");
    setCreate("account-client");
    await ensureClients();
  }
  function openCopyDelegations(targetId?: string) {
    const source = accountsWithDelegations.find((a) => a.is_default && a.id !== targetId)
      ?? accountsWithDelegations.find((a) => a.id !== targetId)
      ?? accountsWithDelegations[0]
      ?? null;
    const fromId = source?.id ?? "";
    const toId = targetId && targetId !== fromId
      ? targetId
      : (manageableDelegatableAccounts.find((a) => a.id !== fromId && (delegationCountByAccount.get(a.id) ?? 0) === 0)?.id
        ?? manageableDelegatableAccounts.find((a) => a.id !== fromId)?.id
        ?? "");
    setCopyFromAccountId(fromId);
    setCopyToAccountId(toId);
    setCreate("copy-delegations");
  }
  async function openMapping(prefill?: { matchType: string; pattern: string }) {
    setMapForm({ matchType: prefill?.matchType ?? "sender_domain", pattern: prefill?.pattern ?? "", client: "", note: "" });
    setPreview(null);
    setCreate("client-map");
    await ensureClients();
  }
  async function runDomainCheck(domain: string) {
    setMessage("");
    setBusy(true);
    try {
      setDomainResult((await checkDomain({ domain })) as DomainCheckResult);
      await refresh();
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function openEspDomain() {
    setEspForm({ domain: "", fromAddress: "", fromName: "", replyTo: "", client: "", region: "" });
    setEspAdded(null);
    setCreate("esp-domain");
    await ensureClients();
  }
  async function addEspDomain() {
    setMessage("");
    setBusy(true);
    try {
      const [clientKind, clientRef] = espForm.client ? espForm.client.split(":") : [undefined, undefined];
      const result = (await addSendingDomain({
        domain: espForm.domain.trim(),
        fromAddress: espForm.fromAddress.trim() || undefined,
        fromName: espForm.fromName.trim() || undefined,
        replyTo: espForm.replyTo.trim() || undefined,
        clientKind,
        clientRef,
        region: espForm.region || undefined,
      })) as EspDomainView;
      setEspAdded(result);
      await refresh();
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  }
  async function checkEspDomain(domain: string) {
    setMessage("");
    setBusy(true);
    try {
      await refreshSendingDomain({ domain });
      await refresh();
      setMessage(`Asked the email provider to look at the DNS of ${domain} again.`);
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  }
  function openLimits(row: EspDomainView) {
    setLimitsFor(row);
    setLimits({ exempt: row.cap.source === "established", cap: row.cap.source === "override" ? String(row.cap.cap) : "" });
    setCreate("esp-limits");
  }

  function openHold(row: EspDomainView) {
    setHoldFor(row);
    setHoldReason("");
    setCreate("esp-hold");
  }

  const settings = snapshot?.settings;
  const readiness = connectReadiness(settings, loadError);
  const missing = missingTechnical(settings);

  /** Shows the one-time technical setup (Mailboxes tab). */
  function showTechnical() {
    setTab("mailboxes");
    window.setTimeout(() => document.getElementById(TECH_ANCHOR)?.scrollIntoView({ behavior: "smooth", block: "start" }), 120);
  }

  async function connect(loginHint?: string) {
    if (!readiness.ready) {
      setMessage(`Gmail can't be connected yet. ${readiness.reason ?? ""}`.trim());
      showTechnical();
      return;
    }
    if (settings?.googleRouting && !loginHint) {
      // The address picks the Google sign-in: the Mailboxes tab asks for it.
      setTab("mailboxes");
      setMessage("Type the Gmail address you want to connect, then click Connect.");
      return;
    }
    setMessage("");
    try {
      const params = new URLSearchParams(window.location.search);
      params.delete("connect");
      params.set("connected", "gmail");
      const returnTo = `${window.location.pathname}?${params.toString()}`;
      const result = (await connectStart({ returnTo, loginHint })) as { authorizeUrl: string; state: string };
      rememberOAuthStart(result.state, {
        companyId: context.companyId ?? "",
        completeUrl: `/api/plugins/${PLUGIN_KEY}/api/oauth/complete`,
        returnTo,
        label: "Gmail",
      });
      window.location.assign(result.authorizeUrl);
    } catch (error) {
      setMessage(errorText(error));
    }
  }

  // `?connect=gmail` (the setup step and other modules link here) starts the Google sign-in once the settings are known.
  const wantsConnect = new URLSearchParams(hostLocation.search).get("connect") === "gmail";
  useEffect(() => {
    if (!wantsConnect || !snapshot) return;
    // One navigation takes the ask off the address (so a reload or the way back from Google does not
    // start it again) and, when Gmail cannot be connected yet, opens the tab with the technical setup.
    const params = new URLSearchParams(withoutParam(hostLocation.search, "connect"));
    if (!readiness.ready) params.set("tab", "mailboxes");
    const text = params.toString();
    hostNavigation.navigate(`/mailbox${text ? `?${text}` : ""}`, { replace: true });
    if (readiness.ready) {
      void connect();
      return;
    }
    setMessage(`Gmail can't be connected yet. ${readiness.reason ?? ""}`.trim());
    window.setTimeout(() => document.getElementById(TECH_ANCHOR)?.scrollIntoView({ behavior: "smooth", block: "start" }), 150);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantsConnect, snapshot]);

  /** Setup links: "Connect Gmail" does the step here instead of reopening this page. */
  const linkFor = (href: string): Record<string, unknown> => {
    if (href.startsWith("/mailbox") && href.includes("connect=gmail")) {
      return {
        href: hostNavigation.resolveHref(href),
        onClick: (event: ReactMouseEvent<HTMLAnchorElement>) => {
          event.preventDefault();
          void connect();
        },
      };
    }
    return hostNavigation.linkProps(href) as unknown as Record<string, unknown>;
  };

  const accounts = snapshot?.accounts ?? [];
  // A send-only account of the email provider has no inbox, no sync and no sign-in: it is shown with its domain, not with Gmail.
  // A lane mailbox on its own mail server is handled in the cold lane panel.
  const gmailAccounts = accounts.filter((a) => a.kind !== "email-provider" && a.kind !== "lane" && (a.status !== "manual" || a.has_credential));
  // A lane mailbox takes no delegation (PAR-22269); rows that exist still find their address in `accounts`.
  const delegatableAccounts = accounts.filter((a) => a.kind !== "email-provider" && !a.cold_lane);
  const manageableDelegatableAccounts = delegatableAccounts.filter((a) => a.can_manage !== false);
  const canManageAccountById = useMemo(() => new Map(accounts.map((a) => [a.id, a.can_manage !== false])), [accounts]);
  const delegationCountByAccount = useMemo(() => {
    const counts = new Map<string, number>();
    for (const d of snapshot?.delegations ?? []) counts.set(d.account_id, (counts.get(d.account_id) ?? 0) + 1);
    return counts;
  }, [snapshot?.delegations]);
  const accountsWithDelegations = delegatableAccounts.filter((a) => (delegationCountByAccount.get(a.id) ?? 0) > 0);
  const esp = snapshot?.esp ?? null;
  const otherMailboxes = accounts.filter((a) => a.status === "manual" && !a.has_credential);
  const connectedCount = gmailAccounts.filter((a) => a.status === "connected").length;
  const gmailProblem = gmailAccounts.length === 0 || gmailAccounts.some((a) => a.status !== "connected" || Boolean(a.last_error));
  const q = search.trim().toLowerCase();
  const inboxRows = useMemo(
    () =>
      (inbox?.messages ?? []).filter(
        (row) => !q || row.subject.toLowerCase().includes(q) || (row.from?.email ?? "").includes(q) || (row.from?.name ?? "").toLowerCase().includes(q),
      ),
    [inbox, q],
  );
  const allDrafts = useMemo(() => (snapshot?.messages ?? []).filter((row) => row.direction === "outbound"), [snapshot]);
  const drafts = useMemo(() => allDrafts.filter((row) => !q || row.subject.toLowerCase().includes(q) || draftRecipients(row).join(" ").toLowerCase().includes(q)), [allDrafts, q]);
  const failedSends = (snapshot?.sendCounts.failed ?? 0) + (snapshot?.sendCounts.retrying ?? 0);
  const reconnects = accounts.filter((a) => a.status === "needs_reconnect").length;
  const hasData = Boolean(snapshot && (accounts.length || allDrafts.length || snapshot.unreadCount || Object.keys(snapshot.sendCounts).length || Object.keys(snapshot.categoryCounts).length));
  const pluginDrafterLabel = (id: string): string | null => {
    const known: Record<string, string> = {
      "partnersinbiz.crm": "CRM",
      "partnersinbiz.seo": "SEO",
      "partnersinbiz.billing": "Billing",
      "partnersinbiz.campaigns": "Campaigns",
      "partnersinbiz.social": "Social",
      "partnersinbiz.accounting": "Accounting",
      "partnersinbiz.ads": "Ads",
      "partnersinbiz.mailbox": "Mailbox",
      "partnersinbiz.cockpit": "Cockpit",
      "partnersinbiz.studio": "Studio",
    };
    if (known[id]) return known[id]!;
    if (id.startsWith("partnersinbiz.")) {
      const slug = id.slice("partnersinbiz.".length);
      return slug ? slug.charAt(0).toUpperCase() + slug.slice(1) : null;
    }
    return null;
  };
  const agentName = (id: string) => agents.find((agent) => agent.id === id)?.name ?? pluginDrafterLabel(id) ?? "An agent that was removed";
  const drafterName = (by: Draft["drafted_by"]) => !by ? "Not recorded" : by.kind === "agent" ? agentName(by.id) : by.id === context.userId ? "You" : people.get(by.id) ?? "A person";
  const addressOf = (id: string) => accounts.find((account) => account.id === id)?.address ?? "A removed mailbox";

  const now = new Date();
  const received = receivedColumns(snapshot?.daily, now, 14);
  const sends = sendColumns(snapshot?.daily, now, 14);
  const categories = categorySegments(snapshot?.categoryCounts).map((c) => ({ ...c, ...(c.key === "rest" ? {} : categoryFill(c.key ?? "")) }));

  const connectButton = (center = false, label?: string) => (
    <ConnectGmail ready={readiness.ready} reason={readiness.reason} busy={busy} onConnect={(address) => void connect(address)} onDetails={showTechnical} center={center} label={label} askAddress={Boolean(settings?.googleRouting)} />
  );

  const gmailSection = (
    <SectionCard
      title="Gmail"
      subtitle={gmailAccounts.length ? `${connectedCount} of ${gmailAccounts.length} connected · synced every 2 minutes` : "Not connected yet: mail can't sync or send."}
      icon={Mail}
      tone={gmailAccounts.some((a) => a.status === "needs_reconnect") ? "bad" : gmailAccounts.length === 0 ? "warn" : undefined}
      strip={gmailAccounts.length === 0 || gmailAccounts.some((a) => a.status === "needs_reconnect")}
    >
      {loadError && !snapshot ? (
        <EmptyState compact icon={Mail} title="Mailboxes could not load" description={loadError} />
      ) : gmailAccounts.length === 0 ? (
        <EmptyState
          compact
          icon={Mail}
          title="No Gmail account connected"
          description="Connect the Gmail account that sends invoices and receives client mail. You sign in with that Google account."
          action={connectButton(true)}
        />
      ) : (
        <div style={{ display: "grid", gap: 10 }}>
          {gmailAccounts.map((account) => {
            const bad = accountTone(account.status) === "bad";
            return (
              <div
                key={account.id}
                style={{ display: "flex", gap: 12, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", padding: "10px 12px", border: `1px solid ${bad ? tone("bad").border : tokens.border}`, background: bad ? tone("bad").soft : "transparent", borderRadius: 10, minWidth: 0 }}
              >
                <div style={{ display: "flex", gap: 10, alignItems: "center", minWidth: 0, flex: "1 1 240px" }}>
                  <IconBadge icon={Mail} accent={tone(account.status === "connected" ? "accent" : accountTone(account.status))} size="sm" />
                  <div style={{ display: "grid", gap: 4, minWidth: 0 }}>
                    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", minWidth: 0 }}>
                      <StatusDot tone={accountTone(account.status, account.last_error)} pulse={account.status === "connected" && isSyncing(account.last_sync_at, now)} halo label={account.status === "connected" ? (isSyncing(account.last_sync_at, now) ? "Syncing" : "Connected") : account.status.replace(/_/g, " ")} />
                      <strong style={{ fontSize: 14, minWidth: 0, ...breakAnywhere }}>{account.address}</strong>
                      {accountBadge(account)}
                      {account.is_default ? <Chip tone="info">Sends for all modules</Chip> : null}
                      {account.client_ref
                        ? <Chip tone="accent">Client mailbox: {account.from_name || account.client_ref}</Chip>
                        : account.visibility === "shared"
                          ? <Chip tone="info">{(account.shared_with_user_ids ?? []).length === 0 ? "Shared (everyone)" : `Shared (${account.shared_with_user_ids!.length})`}</Chip>
                          : <Chip>Private</Chip>}
                      {account.auto_tasks_mode === "off"
                        ? <Chip>Auto-tasks: Off</Chip>
                        : account.auto_tasks_mode === "owner"
                          ? <Chip tone="accent">Auto-tasks: Owner</Chip>
                          : <Chip tone="ok">Auto-tasks: Triage</Chip>}
                    </div>
                    <span style={{ fontSize: 12, color: tokens.muted }}>
                      Last sync {whenText(account.last_sync_at, now)}
                      {account.sync_stats?.stored ? ` · ${account.sync_stats.stored} new` : ""}
                    </span>
                    {account.last_error ? <span style={{ fontSize: 12, color: tone("bad").fg, overflowWrap: "anywhere" }}>{account.last_error}</span> : null}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  {account.status !== "connected"
                    ? (account.can_manage !== false ? <Button type="button" disabled={busy || !readiness.ready} title={readiness.reason ?? undefined} onClick={() => void connect(account.address)}>Reconnect</Button> : null)
                    : <Button type="button" variant="secondary" disabled={busy} onClick={() => void run(() => syncNow({ accountId: account.id }), "Sync finished")}>Sync</Button>}
                  {account.can_manage !== false || isAdmin ? (
                  <MoreMenu
                    label={`More for ${account.address}`}
                    items={[
                      ...(account.can_manage !== false
                        ? [{ label: "Sharing & auto-tasks…", onSelect: () => openSharing(account) }]
                        : []),
                      ...(isAdmin && account.status === "connected" && !account.is_default && !account.client_ref && !account.cold_lane
                        ? [{ label: "Send all module mail from here", onSelect: () => void run(() => setDefault({ accountId: account.id }), `${account.address} now sends for all modules`) }]
                        : []),
                      ...(isAdmin && account.client_ref
                        ? [{ label: "Make it the company's mailbox again", onSelect: () => void run(() => setAccountClient({ accountId: account.id }), `${account.address} is the company's again`) }]
                        : isAdmin && account.has_credential && !account.cold_lane
                          ? [{ label: "Give it to a client…", onSelect: () => void openBind(account) }]
                          : []),
                      ...(account.can_manage !== false && !account.cold_lane && accountsWithDelegations.some((a) => a.id !== account.id)
                        ? [{ label: "Copy agent access from another mailbox…", onSelect: () => openCopyDelegations(account.id) }]
                        : []),
                      ...(account.can_manage !== false && account.status !== "disconnected" && account.has_credential
                        ? [{
                          label: "Disconnect",
                          danger: true,
                          onSelect: () => {
                            if (window.confirm(`Disconnect ${account.address}? Plugins will not be able to send from it until it is connected again.`)) {
                              void run(() => disconnect({ accountId: account.id }), `${account.address} disconnected`);
                            }
                          },
                        }]
                        : []),
                      ...(account.can_manage !== false && (account.status === "disconnected" || account.status === "manual")
                        ? [{
                          label: "Delete",
                          danger: true,
                          onSelect: () => {
                            if (window.confirm(`Delete ${account.address} from the Mailbox? Its synced mail, drafts and agent access are removed from Paperclip. Gmail itself is not touched. This cannot be undone.`)) {
                              void run(() => deleteAccount({ accountId: account.id }), `${account.address} deleted`);
                            }
                          },
                        }]
                        : []),
                    ]}
                  />
                  ) : null}
                </div>
              </div>
            );
          })}
          {connectedCount > 0 ? (
            <div>
              <ConnectGmail ready={readiness.ready} reason={readiness.reason} busy={busy} onConnect={(address) => void connect(address)} onDetails={showTechnical} label="Connect another Gmail account" askAddress={Boolean(settings?.googleRouting)} variant="secondary" />
            </div>
          ) : null}
        </div>
      )}
    </SectionCard>
  );

  const technicalRows: Array<{ name: string; field?: string; done: boolean; optional?: boolean; text: ReactNode }> = [
    { name: "Settings saved for this company", done: Boolean(settings?.saved), text: "Saving once lets the Gmail sync run for this company." },
    { name: "Web address of Paperclip", field: "Public base URL", done: Boolean(settings?.publicBaseUrl), text: "The address people use to open Paperclip. Google sends people back there after they sign in." },
    { name: "Key that locks stored Gmail sign-ins", field: "Token encryption key", done: Boolean(settings?.encryptionKey), text: "A Paperclip secret of 16 or more random characters. Changing it later means connecting Gmail again." },
    { name: "Google app secret", field: "Google OAuth client → Client secret", done: Boolean(settings?.googleClientSecret), text: "The secret of the Google Cloud web app that asks for Gmail access." },
    { name: "Smart sorting", done: Boolean(settings?.jev), optional: true, text: "Sorts new mail more accurately and matches it to clients, using an API key from the smart sorting service. Without it, built-in rules sort the mail." },
    { name: "Private file storage", field: "Private attachment storage (Cloudflare R2)", done: Boolean(settings?.r2), optional: true, text: "Lets agents open PDF and image attachments, such as bank statements. Text files work without it." },
  ];
  const technicalSection = (
    <SectionCard
      id={TECH_ANCHOR}
      title="One-time technical setup (admin)"
      subtitle={missing.length || !settings?.saved
        ? "Needed once before Gmail can be connected. An admin does this in the Mailbox settings; nobody else needs to."
        : "Done. An admin only comes back here to change the Google app or the optional extras."}
      icon={SettingsIcon}
      tone={missing.length || !settings?.saved ? "warn" : undefined}
      actions={settings?.href ? <a {...hostNavigation.linkProps(settings.href)} style={{ fontSize: 13, fontWeight: 600, color: tokens.primary, whiteSpace: "nowrap" }}>Open settings →</a> : undefined}
    >
      <details open={Boolean(missing.length || (settings && !settings.saved))}>
        <summary style={{ cursor: "pointer", fontSize: 13, fontWeight: 600 }}>{missing.length ? `Still needed: ${missing.length} of 3 required settings` : "What was set up"}</summary>
        <ul style={{ listStyle: "none", margin: "10px 0 0", padding: 0, display: "grid", gap: 10 }}>
          {technicalRows.map((row) => (
            <li key={row.name} style={{ display: "grid", gap: 3, paddingBottom: 10, borderBottom: `1px solid ${tokens.border}`, minWidth: 0 }}>
              <div style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
                <strong style={{ fontSize: 13, fontWeight: 600 }}>{row.name}{row.optional ? <span style={{ color: tokens.muted, fontWeight: 500 }}> (optional)</span> : null}</strong>
                <Pill size="sm" tone={row.done ? "ok" : row.optional ? "neutral" : "warn"} dot>{row.done ? "Set" : row.optional ? "Off" : "Missing"}</Pill>
              </div>
              <span style={{ fontSize: 12.5, color: tokens.muted, lineHeight: 1.45 }}>{row.text}</span>
              {row.field ? <span style={{ fontSize: 12, color: tokens.muted }}>In the settings: <code style={{ fontSize: "0.95em" }}>{row.field}</code></span> : null}
            </li>
          ))}
          <li style={{ display: "grid", gap: 4, minWidth: 0 }}>
            <strong style={{ fontSize: 13, fontWeight: 600 }}>Google redirect address</strong>
            {settings?.redirectUri ? (
              <>
                <span style={{ fontSize: 12.5, color: tokens.muted, lineHeight: 1.45 }}>In Google Cloud → APIs &amp; Services → Credentials → the web app, add this under Authorised redirect URIs:</span>
                <code style={{ fontSize: 12, padding: "6px 8px", borderRadius: 6, background: tokens.secondary, ...breakAnywhere }}>{settings.redirectUri}</code>
              </>
            ) : <span style={{ fontSize: 12.5, color: tokens.muted }}>Shown here once the web address of Paperclip is set.</span>}
          </li>
        </ul>
      </details>
    </SectionCard>
  );

  function openCorrection(row: InboxMessage) {
    setPreview(null);
    setCorrecting(row);
    setFix({ category: row.category ?? "", urgency: "", needsReply: "", client: "" });
  }

  // The task chips on the Inbox and Drafts rows load after the list, so a slow task lookup never holds up the mail.
  const [taskLinkMap, setTaskLinkMap] = useState<Record<string, TaskLink>>({});
  const linkSource = tab === "inbox" ? inbox?.messages : tab === "drafts" ? allDrafts : null;
  useEffect(() => {
    const messageIds = (linkSource ?? []).map((row) => row.id);
    if (messageIds.length === 0) return;
    let live = true;
    (loadTaskLinks({ messageIds }) as Promise<{ links: Record<string, TaskLink> }>)
      .then((out) => {
        if (live) setTaskLinkMap((current) => ({ ...current, ...out.links }));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [linkSource]); // eslint-disable-line react-hooks/exhaustive-deps

  const previewDraft = preview?.kind === "draft" ? allDrafts.find((row) => row.id === preview.id) ?? null : null;
  const previewMail = preview?.kind === "mail" ? (inbox?.messages ?? []).find((row) => row.id === preview.id) ?? null : null;
  const openMailId = previewMail?.id ?? null;
  // `?compose=1&to=<address>[&subject=]` (the CRM's Email button, 0.9.8) opens a new draft to that address once the
  // mailboxes are known, then takes the ask off the address so a reload does not open it twice.
  const composeAsk = new URLSearchParams(hostLocation.search);
  const wantsCompose = composeAsk.get("compose") === "1";
  useEffect(() => {
    if (!wantsCompose || !snapshot) return;
    const to = (composeAsk.get("to") ?? "").trim();
    const subjectAsk = (composeAsk.get("subject") ?? "").trim();
    const first = (snapshot.accounts ?? []).filter((account) => account.kind !== "email-provider" && !account.cold_lane && canSendFrom(account))[0];
    if (first && !accountId) setAccountId(first.id);
    setDraftTo(to);
    if (subjectAsk) setSubject(subjectAsk);
    setCreate("draft");
    const rest = new URLSearchParams(withoutParam(withoutParam(withoutParam(hostLocation.search, "compose"), "to"), "subject")).toString();
    hostNavigation.navigate(`/mailbox${rest ? `?${rest}` : ""}`, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantsCompose, snapshot]);
  // `?mail=<id>` (the link a Give to agent task carries) opens that mail once the inbox is loaded.
  const linkedMail = new URLSearchParams(hostLocation.search).get("mail");
  useEffect(() => {
    if (!linkedMail || !inbox) return;
    if (inbox.messages.some((row) => row.id === linkedMail)) setPreview({ kind: "mail", id: linkedMail });
    else setMessage("That mail is not in the inbox list here any more. Search Gmail for it, or ask the agent for its subject.");
    const rest = new URLSearchParams(withoutParam(hostLocation.search, "mail")).toString();
    hostNavigation.navigate(`/mailbox${rest ? `?${rest}` : ""}`, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkedMail, inbox]);
  /** Give to agent: the worker builds the prefill and, once the task exists, re-checks the client and links it. */
  const giveButton = (row: InboxMessage, scope: "message" | "thread", compact = false) => (
    <GiveToAgentButton
      key={scope}
      style={compact ? { height: 30, fontSize: 12.5 } : undefined}
      label={scope === "thread" ? "Give thread to agent" : "Give to agent"}
      disabled={busy}
      newIssue={newIssue}
      prepare={async () => {
        const link = `${window.location.origin}${hostNavigation.resolveHref(`/mailbox?tab=inbox&mail=${encodeURIComponent(row.id)}`)}`;
        const out = (await handoffPrepare({ messageId: row.id, scope, link })) as { title: string; description: string; projectId?: string };
        return { title: out.title, description: out.description, projectId: out.projectId };
      }}
      record={async (issue) => (await handoffRecord({ messageId: row.id, scope, issueId: issue.id })) as { message: string; warning: string | null }}
      onDone={(out) => setMessage(out.warning ? `${out.message} Warning: ${out.warning}` : out.message)}
      onError={setMessage}
    />
  );
  useEffect(() => {
    if (!openMailId) {
      setMailBody(null);
      return;
    }
    let live = true;
    setMailBody(null);
    (getMessage({ messageId: openMailId, maxChars: 40000 }) as Promise<{ text?: string; truncated?: boolean; note?: string }>)
      .then((out) => {
        if (live) setMailBody({ id: openMailId, text: out.text ?? "", truncated: out.truncated, note: out.note ?? null });
      })
      .catch((error: unknown) => {
        if (live) setMailBody({ id: openMailId, text: null, note: `The whole message could not be read: ${errorText(error)}` });
      });
    return () => {
      live = false;
    };
  }, [openMailId]); // eslint-disable-line react-hooks/exhaustive-deps
  const previewSend = preview?.kind === "send" ? (sent ?? []).find((row) => row.key === preview.key) ?? null : null;
  const draftBlock = previewDraft ? sendBlock(previewDraft, accounts) : null;
  const newDraftButton = <Button type="button" onClick={() => setCreate("draft")}>+ New draft</Button>;
  // Header actions follow the open tab; most tabs keep their one action in their own content.
  const headerAction = tab === "drafts" && allDrafts.length > 0 ? newDraftButton : undefined;

  function sendCell(draft: Draft): ReactNode {
    if (draft.status !== "draft") return null;
    const block = sendBlock(draft, accounts);
    return (
      <div style={{ display: "grid", gap: 3, justifyItems: "start" }}>
        <Button type="button" disabled={busy || Boolean(block)} title={block ?? undefined} style={{ height: 30, fontSize: 12.5 }} onClick={() => void run(() => sendDraft({ messageId: draft.id }), "Draft sent")}>Send</Button>
        {block ? <span style={{ fontSize: 11.5, color: tokens.muted, lineHeight: 1.35 }}>{block}</span> : null}
      </div>
    );
  }

  return (
    <Page
      accent="mailbox"
      title="Mailbox"
      description="The company's Gmail. Invoices, reminders and payslips go out through it, and new mail is sorted and labelled."
      message={message}
      actions={headerAction}
    >
      <ModuleOffBanner companyId={context.companyId} pluginKey={PLUGIN_KEY} />

      <Tabs
        tabs={[
          { id: "overview", label: "Overview", icon: LayoutDashboard },
          { id: "inbox", label: "Inbox", icon: Inbox, count: snapshot?.unreadCount || null, countTone: snapshot?.unreadCount ? "warn" : undefined },
          { id: "sent", label: "Sent", icon: Send, count: failedSends || null, countTone: failedSends ? "bad" : undefined },
          { id: "drafts", label: "Drafts", icon: FileText, count: allDrafts.filter((row) => row.status === "draft").length || null, countTone: "warn" },
          { id: "mailboxes", label: "Mailboxes", icon: Mail, count: reconnects || null, countTone: reconnects ? "bad" : undefined },
          ...(isAdmin ? [{ id: "triage", label: "Sorting", icon: Sparkles }, { id: "preferences", label: "Preferences", icon: SettingsIcon }] : []),
        ]}
        active={tab}
        onChange={(id) => { setTab(id as TabId); setSearch(""); }}
      />

      {tab === "overview" ? <GetStarted status={setupStatus} hasData={hasData} moduleName="Mailbox" linkFor={linkFor} /> : null}
      {tab === "overview" ? (
        <div style={{ display: "grid", gap: 16, minWidth: 0 }}>
          {snapshot && gmailProblem ? gmailSection : null}
          <div style={{ display: "grid", gap: 10, gridTemplateColumns: fluidColumns(150), minWidth: 0 }}>
            <KpiCard label="Unread" value={snapshot?.unreadCount ?? 0} icon={Inbox} tone={(snapshot?.unreadCount ?? 0) > 0 ? "warn" : undefined} hint={(snapshot?.unreadCount ?? 0) > 0 ? "Open the inbox" : "All read"} link={(snapshot?.unreadCount ?? 0) > 0 ? (hostNavigation.linkProps("/mailbox?tab=inbox") as never) : null} />
            <KpiCard label="Received (14 days)" value={received.total} icon={Mail} sparkline={received.total ? received.totals : undefined} hint={received.total ? undefined : "No mail yet"} />
            <KpiCard label="Sent (30 days)" value={snapshot?.sendCounts.sent ?? 0} icon={MailCheck} sparkline={sends.sent ? sends.sentPerDay : undefined} hint="Invoices, reminders, payslips…" />
            <KpiCard label="Failed or waiting" value={failedSends} icon={CircleAlert} tone={failedSends ? "bad" : undefined} hint={failedSends ? "Retry them on the Sent tab" : "Nothing stuck"} link={failedSends ? (hostNavigation.linkProps("/mailbox?tab=sent") as never) : null} />
            <KpiCard label="Leads (30 days)" value={snapshot?.categoryCounts.lead ?? 0} icon={Sparkles} hint="Sorted as a lead" />
          </div>
          <div style={{ display: "grid", gap: 16, gridTemplateColumns: fluidColumns(360), minWidth: 0 }}>
            <SectionCard style={{ alignContent: "start" }} title="Mail received per day" subtitle="New mail by category, last 14 days" icon={ChartColumn}>
              {received.total ? (
                <BarChart
                  data={received.data}
                  series={received.series.map((sr) => ({ key: sr.key, label: sr.label, ...(sr.colorIndex === "neutral" ? { tone: "neutral" as const } : { color: seriesColor(sr.colorIndex) }) }))}
                  unit="emails"
                  title="Mail received per day"
                  height={120}
                />
              ) : <EmptyState compact icon={Inbox} title="No mail in 14 days" description={gmailAccounts.length ? "New mail shows up after the next sync." : "Mail shows up here once Gmail is connected."} />}
            </SectionCard>
            <SectionCard style={{ alignContent: "start" }} title="Categories" subtitle="How new mail was sorted, last 30 days" icon={ChartPie}>
              {categories.length ? (
                <DonutChart title="Mail by category, 30 days" segments={categories} centerValue={categories.reduce((n, c) => n + c.value, 0)} centerLabel="emails" />
              ) : <EmptyState compact icon={Sparkles} title="Nothing sorted yet" description="Each new email gets a category, urgency and client." />}
            </SectionCard>
          </div>
          <SectionCard title="Sent vs failed per day" subtitle={`Mail the modules sent, last 14 days${sends.failed ? ` · ${sends.failed} failed or waiting` : ""}`} icon={Send} tone={sends.failed ? "bad" : undefined}>
            {sends.totals.some((n) => n > 0) ? (
              <BarChart data={sends.data} series={SEND_SERIES} unit="emails" title="Send requests per day" height={96} />
            ) : <EmptyState compact icon={Send} title="Nothing sent in 14 days" description="Invoices, reminders, payslips and campaigns go out through this mailbox." />}
          </SectionCard>
          {snapshot && !gmailProblem ? gmailSection : null}
        </div>
      ) : null}

      {tab === "inbox" ? (
        <div style={{ display: "grid", gap: 12 }}>
          <Toolbar search={search} onSearchChange={setSearch} searchPlaceholder="Search subject or sender…">
            <OneRow>
              <Select value={category} onChange={(event) => setCategory(event.target.value)} aria-label="Category" style={{ maxWidth: narrow ? 160 : undefined }}>
                <option value="">All categories</option>
                {(snapshot?.categories ?? Object.keys(CATEGORY_NAMES)).map((c) => <option key={c} value={c}>{CATEGORY_NAMES[c] ?? c}</option>)}
              </Select>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, whiteSpace: "nowrap" }}>
                <input type="checkbox" checked={needsReplyOnly} onChange={(event) => setNeedsReplyOnly(event.target.checked)} />
                Needs reply
              </label>
              <RefreshButton narrow={narrow} onClick={() => void refreshInbox().catch((error: unknown) => setMessage(errorText(error)))} />
            </OneRow>
          </Toolbar>
          {inboxRows.length > 0 && !narrow ? (
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 8 }}>
              <Button type="button" variant="secondary" style={{ height: 30, fontSize: 12.5 }} onClick={() => setChosenMail(chosenMail.length === inboxRows.length ? [] : inboxRows.map((row) => row.id))}>{chosenMail.length === inboxRows.length ? "Clear selection" : "Select all shown"}</Button>
              {chosenMail.length > 0 ? <Button type="button" style={{ height: 30, fontSize: 12.5 }} disabled={busy} onClick={() => void removeMail(chosenMail)}>Delete {chosenMail.length} selected</Button> : null}
            </div>
          ) : null}
          {loadError && !snapshot ? (
            <EmptyState icon={Inbox} title="Mail could not load" description={loadError} />
          ) : inboxRows.length === 0 ? (
            <EmptyState
              icon={Inbox}
              title="No mail here"
              description={gmailAccounts.length === 0 ? "Connect Gmail to see new mail here." : q || category || needsReplyOnly ? "Nothing matches these filters." : "New mail shows up after the next sync."}
              action={gmailAccounts.length === 0 ? connectButton(true) : undefined}
            />
          ) : narrow ? (
            <CompactRows
              label="Inbox"
              rows={inboxRows}
              title={(row) => `${row.is_read ? "" : "● "}${row.subject || "(no subject)"}`}
              meta={(row) => [row.from ? row.from.name || row.from.email : null, row.category ? CATEGORY_NAMES[row.category] ?? row.category : "Not sorted yet", whenText(row.received_at ?? row.created_at, now), taskLinkMap[row.id] ? taskLinkLine(taskLinkMap[row.id]!) : null].filter(Boolean).join(" · ")}
              trailing={mailFlag}
              onOpen={(row) => setPreview({ kind: "mail", id: row.id })}
              empty="No mail matches."
            />
          ) : (
            <DataTable
              columns={[
                {
                  key: "choose",
                  header: "",
                  width: "34px",
                  render: (_value, row) => {
                    const id = (row as unknown as InboxMessage).id;
                    return <input type="checkbox" aria-label="Choose this email" checked={chosenMail.includes(id)} onChange={(event) => setChosenMail((current) => (event.target.checked ? [...current, id] : current.filter((other) => other !== id)))} />;
                  },
                },
                { key: "received", header: "Received", width: "96px" },
                { key: "sender", header: "From", width: "20%" },
                {
                  key: "subject",
                  header: "Subject",
                  render: (_value, row) => {
                    const m = row as unknown as InboxMessage;
                    return (
                      <div style={{ display: "grid", gap: 2, minWidth: 0 }}>
                        <OpenButton strong={!m.is_read} onClick={() => setPreview({ kind: "mail", id: m.id })}>{m.subject || "(no subject)"}{m.attachments.length ? ` · ${m.attachments.length} file${m.attachments.length === 1 ? "" : "s"}` : ""}</OpenButton>
                        <span style={{ fontSize: 12, color: tokens.muted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "min(420px, 100%)" }}>{m.snippet}</span>
                      </div>
                    );
                  },
                },
                { key: "sorting", header: "Sorted as", render: (_value, row) => <SortingChips row={row as unknown as InboxMessage} /> },
                { key: "tasks", header: "Tasks", render: (_value, row) => {
                  const link = taskLinkMap[(row as unknown as InboxMessage).id];
                  return link ? <TaskChip link={link} /> : null;
                } },
                {
                  key: "fix",
                  header: "",
                  width: "300px",
                  render: (_value, row) => (
                    <div style={{ display: "flex", gap: 6, justifyContent: "flex-end", flexWrap: "wrap" }}>
                      {giveButton(row as unknown as InboxMessage, "message", true)}
                      <Button type="button" variant="secondary" style={{ height: 30, fontSize: 12.5 }} onClick={() => openCorrection(row as unknown as InboxMessage)}>Fix sorting</Button>
                      <Button type="button" variant="secondary" style={{ height: 30, fontSize: 12.5 }} disabled={busy} onClick={() => void removeMail([(row as unknown as InboxMessage).id])}>Delete</Button>
                    </div>
                  ),
                },
              ]}
              rows={inboxRows.map((row) => ({
                ...row,
                received: whenText(row.received_at ?? row.created_at, now),
                sender: row.from ? row.from.name || row.from.email : "–",
              })) as unknown as Record<string, unknown>[]}
              emptyMessage="No mail matches."
            />
          )}
        </div>
      ) : null}

      {tab === "sent" ? (
        <div style={{ display: "grid", gap: 12 }}>
          <Toolbar>
            <OneRow>
              <Select value={sentStatus} onChange={(event) => setSentStatus(event.target.value)} aria-label="Status">
                <option value="">All</option>
                <option value="sent">Sent</option>
                <option value="failed">Failed</option>
                <option value="retrying">Waiting to retry</option>
                <option value="sending">Sending</option>
              </Select>
              <RefreshButton narrow={narrow} onClick={() => void refreshSent().catch((error: unknown) => setMessage(errorText(error)))} />
            </OneRow>
          </Toolbar>
          {loadError && !snapshot ? (
            <EmptyState icon={Send} title="Sent mail could not load" description={loadError} />
          ) : (sent ?? []).length === 0 ? (
            <EmptyState
              icon={Send}
              title={sentStatus ? "Nothing with this status" : "Nothing sent yet"}
              description={gmailAccounts.length === 0 ? "Mail the modules send (invoices, reminders, payslips, campaigns) shows up here once Gmail is connected." : "Mail the modules send (invoices, reminders, payslips, campaigns) is listed here."}
              action={gmailAccounts.length === 0 && !sentStatus ? connectButton(true) : undefined}
            />
          ) : narrow ? (
            <CompactRows
              label="Sent mail"
              rows={sent ?? []}
              rowKey={(row) => row.key}
              title={(row) => row.subject || "(no subject)"}
              meta={(row) => [row.to.join(", ") || "No recipient", sentBy(row), whenText(row.sentAt ?? row.createdAt, now)].join(" · ")}
              trailing={(row) => sendBadge(row.status, row.permanent)}
              onOpen={(row) => setPreview({ kind: "send", key: row.key })}
              empty="Nothing matches."
            />
          ) : (
            <DataTable
              columns={[
                { key: "when", header: "When", width: "96px" },
                { key: "toText", header: "To", width: "20%", render: (value) => <span style={{ overflowWrap: "anywhere" }}>{String(value)}</span> },
                { key: "subject", header: "Subject", render: (value, row) => <OpenButton strong={false} onClick={() => setPreview({ kind: "send", key: String(row.id) })}>{String(value) || "(no subject)"}</OpenButton> },
                { key: "source", header: "Sent by", width: "160px" },
                {
                  key: "status",
                  header: "Status",
                  render: (_value, row) => {
                    const r = row as unknown as SendRequest;
                    return (
                      <div style={{ display: "grid", gap: 3 }}>
                        <span style={{ display: "inline-flex", gap: 4, flexWrap: "wrap" }}>
                          {sendBadge(r.status, r.permanent)}
                          {r.marketing ? <Chip tone="info">Marketing</Chip> : null}
                        </span>
                        {r.error && r.status !== "sent" ? <span style={{ fontSize: 11, color: tokens.muted, overflowWrap: "anywhere" }}>{r.error}</span> : null}
                        {r.status === "sent" && r.skipped?.length ? (
                          <span style={{ fontSize: 11, color: tokens.muted, overflowWrap: "anywhere" }}>Left out (do not email): {r.skipped.map((entry) => entry.email).join(", ")}</span>
                        ) : null}
                      </div>
                    );
                  },
                },
                {
                  key: "retry",
                  header: "",
                  width: "80px",
                  render: (_value, row) => {
                    const r = row as unknown as SendRequest;
                    return r.status === "failed" || r.status === "retrying" ? (
                      <Button type="button" variant="secondary" disabled={busy} style={{ height: 30, fontSize: 12.5 }} onClick={() => void run(() => retrySend({ key: r.key }), "Sent again")}>Retry</Button>
                    ) : null;
                  },
                },
              ]}
              rows={(sent ?? []).map((row) => ({
                ...row,
                id: row.key,
                when: whenText(row.sentAt ?? row.createdAt, now),
                toText: row.to.join(", ") || "–",
                source: sentBy(row),
              })) as unknown as Record<string, unknown>[]}
              emptyMessage="Nothing matches."
            />
          )}
          <SectionCard
            title="Do not email"
            subtitle={(snapshot?.suppressions ?? []).length
              ? "Unsubscribes skip campaigns and sequences; hard bounces skip every email. Shared with the CRM and Campaigns."
              : "Nobody yet. A reply of STOP or unsubscribe, or a hard bounce, adds the address here."}
            icon={CircleAlert}
          >
            {(snapshot?.suppressions ?? []).length === 0 ? null : narrow ? (
              <CompactRows
                label="Do not email"
                rows={snapshot?.suppressions ?? []}
                rowKey={(row) => row.email}
                title={(row) => row.email}
                meta={(row) => `${REASON_NAMES[row.reason] ?? row.reason} · stops ${row.scope === "all" ? "all email" : "marketing email"} · ${whenText(row.at, now)}`}
              />
            ) : (
              <DataTable
                columns={[
                  { key: "email", header: "Address", render: (value) => <span style={{ overflowWrap: "anywhere" }}>{String(value)}</span> },
                  { key: "reasonText", header: "Why", render: (value, row) => <Chip tone={(row as unknown as Suppression).scope === "all" ? "bad" : "warn"}>{String(value)}</Chip> },
                  { key: "scopeText", header: "Stops" },
                  { key: "sourceText", header: "Found by", width: "110px" },
                  { key: "when", header: "When", width: "96px" },
                ]}
                rows={(snapshot?.suppressions ?? []).map((row) => ({
                  ...row,
                  id: row.email,
                  reasonText: REASON_NAMES[row.reason] ?? row.reason,
                  scopeText: row.scope === "all" ? "All email" : "Marketing email",
                  sourceText: SOURCE_NAMES[row.source] ?? row.source.replace(/^partnersinbiz\./, ""),
                  when: whenText(row.at, now),
                })) as unknown as Record<string, unknown>[]}
                emptyMessage="Nobody on the list."
              />
            )}
          </SectionCard>
        </div>
      ) : null}

      {tab === "drafts" ? (
        <div style={{ display: "grid", gap: 12 }}>
          {allDrafts.length > 3 ? <Toolbar search={search} onSearchChange={setSearch} searchPlaceholder="Search drafts…" /> : null}
          {allDrafts.length === 0 ? (
            <EmptyState icon={FileText} title="No drafts yet" description="Agents save drafts on the mailboxes they may use; a person reviews and sends them here. You can also write one." action={newDraftButton} />
          ) : narrow ? (
            <CompactRows
              label="Drafts"
              rows={drafts}
              title={(row) => row.subject || "(no subject)"}
              meta={(row) => [taskLinkMap[row.id] ? taskLinkLine(taskLinkMap[row.id]!) : null, draftRecipients(row).length ? `To ${draftRecipients(row).join(", ")}` : null, row.drafted_by ? `By ${drafterName(row.drafted_by)}` : null, row.created_at ? `Saved ${whenText(row.created_at, now)}` : null].filter(Boolean).join(" · ")}
              trailing={(row) => draftRecipients(row).length === 0 ? <Chip tone="warn">No recipient</Chip> : <Pill size="sm" tone={draftTone(row.status)} dot>{DRAFT_STATUS[row.status] ?? row.status}</Pill>}
              onOpen={(row) => setPreview({ kind: "draft", id: row.id })}
              empty="No drafts match."
            />
          ) : (
            <DataTable
              columns={[
                { key: "subject", header: "Subject", render: (value, row) => {
                  const d = row as unknown as Draft;
                  return (
                    <div style={{ display: "grid", gap: 2, minWidth: 0 }}>
                      <OpenButton onClick={() => setPreview({ kind: "draft", id: d.id })}>{String(value) || "(no subject)"}</OpenButton>
                      {d.is_reply ? <span style={{ fontSize: 12, color: tokens.muted }}>Reply in a thread</span> : null}
                      {taskLinkMap[d.id] ? <span><TaskChip link={taskLinkMap[d.id]!} /></span> : null}
                    </div>
                  );
                } },
                { key: "toText", header: "To", render: (value) => value ? <span style={{ overflowWrap: "anywhere" }}>{String(value)}</span> : <Chip tone="warn">No recipient</Chip> },
                { key: "by", header: "Drafted by", width: "150px" },
                { key: "saved", header: "Saved", width: "90px" },
                { key: "status", header: "Status", width: "140px", render: (value, row) => (
                  <div style={{ display: "grid", gap: 3 }}>
                    <Pill tone={draftTone(String(value))} dot>{DRAFT_STATUS[String(value)] ?? String(value)}</Pill>
                    {(row as unknown as Draft).send_error ? <span style={{ fontSize: 11, color: tokens.muted, overflowWrap: "anywhere" }}>{(row as unknown as Draft).send_error}</span> : null}
                  </div>
                ) },
                { key: "send", header: "", width: "170px", render: (_value, row) => sendCell(row as unknown as Draft) },
              ]}
              rows={drafts.map((row) => ({
                ...row,
                toText: draftRecipients(row).join(", "),
                by: drafterName(row.drafted_by),
                saved: row.created_at ? whenText(row.created_at, now) : "–",
              })) as unknown as Record<string, unknown>[]}
              emptyMessage="No drafts match."
            />
          )}
        </div>
      ) : null}

      {tab === "mailboxes" ? (
        <div style={{ display: "grid", gap: 16, minWidth: 0 }}>
          {gmailSection}
          <ColdLanePanel companyId={context.companyId} isAdmin={isAdmin} />
          {isAdmin || manageableDelegatableAccounts.length > 0 || (snapshot?.delegations ?? []).length > 0 ? (
          <SectionCard
            title="Agents with access"
            subtitle="Agents read and draft mail on the mailboxes you give them. Sending stays with a person unless you allow it."
            icon={Bot}
            actions={manageableDelegatableAccounts.length > 0 ? (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {accountsWithDelegations.some((src) => manageableDelegatableAccounts.some((dst) => dst.id !== src.id)) ? (
                  <Button type="button" variant="secondary" onClick={() => openCopyDelegations()}>Copy access from mailbox</Button>
                ) : null}
                <Button
                  type="button"
                  variant={connectedCount && !(snapshot?.delegations ?? []).length ? "primary" : "secondary"}
                  onClick={() => {
                    if (manageableDelegatableAccounts.length === 1) {
                      setAccountId(manageableDelegatableAccounts[0]!.id);
                    } else if (accountId && !manageableDelegatableAccounts.some((a) => a.id === accountId)) {
                      setAccountId("");
                    }
                    setCreate("delegation");
                  }}
                >
                  Give an agent access
                </Button>
              </div>
            ) : undefined}
          >
            {(snapshot?.delegations ?? []).length === 0 ? (
              <Muted>
                {manageableDelegatableAccounts.length > 0
                  ? (isAdmin
                    ? "No agent has access yet. The Operator gets read and draft access on the company's own mailboxes by itself; an agent that asks and is answered yes gets it too."
                    : "No agent has access to your mailboxes yet. Click Give an agent access to let an agent read and draft mail on a mailbox you manage.")
                  : "Connect Gmail first, then give agents access."}
              </Muted>
            ) : narrow ? (
              <CompactRows
                label="Agents with access"
                rows={snapshot?.delegations ?? []}
                title={(row) => agentName(row.agent_id)}
                meta={(row) => `${addressOf(row.account_id)}${sourceNote(row)}`}
                trailing={(row) => (
                  <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                    <Pill size="sm" tone={row.can_send ? "ok" : "neutral"} dot>{row.can_send ? "Can send" : row.can_draft === false ? "Read only" : "Read and draft"}</Pill>
                    {canManageAccountById.get(row.account_id) ? (
                      <Button type="button" variant="secondary" disabled={busy} style={{ height: 28, fontSize: 12 }} onClick={() => void removeAccess(row)}>Remove</Button>
                    ) : null}
                  </span>
                )}
              />
            ) : (
              <DataTable
                columns={[
                  { key: "agent", header: "Agent" },
                  { key: "account", header: "Mailbox", render: (value) => <span style={{ overflowWrap: "anywhere" }}>{String(value)}</span> },
                  { key: "send", header: "May", render: (value, row) => <Pill tone={(row as unknown as Delegation).can_send ? "ok" : "neutral"} dot>{String(value)}</Pill> },
                  {
                    key: "id",
                    header: "",
                    render: (_value, row) => {
                      const d = row as unknown as Delegation;
                      return canManageAccountById.get(d.account_id) ? (
                        <Button type="button" variant="secondary" disabled={busy} style={{ height: 28, fontSize: 12 }} onClick={() => void removeAccess(d)}>Remove</Button>
                      ) : null;
                    },
                  },
                ]}
                rows={(snapshot?.delegations ?? []).map((delegation) => ({
                  ...delegation,
                  agent: agentName(delegation.agent_id),
                  account: addressOf(delegation.account_id),
                  send: `${delegation.can_send ? "Read, draft and send" : delegation.can_draft === false ? "Read only" : "Read and draft"}${sourceNote(delegation)}`,
                }))}
                emptyMessage="No agent has access yet."
              />
            )}
          </SectionCard>
          ) : null}
          {isAdmin ? (
          <>
          <SectionCard
            id="email-provider"
            title="Email provider (Resend)"
            subtitle="A second, send-only way to send: mail goes out as a client's own verified domain, with bounce and complaint handling and a daily cap that ramps up for a new domain. Gmail stays the default and the only inbox."
            icon={Send}
            tone={esp?.providerState ? "bad" : (esp?.domains ?? []).some((row) => row.status === "failed") ? "warn" : undefined}
            actions={esp?.ready.domains ? <Button type="button" variant="secondary" onClick={() => void openEspDomain()}>Add a sending domain</Button> : undefined}
          >
            {!esp || (!esp.enabled && esp.domains.length === 0) ? (
              <Muted>Off. Switching it on is a one-time owner job with three steps (a Resend account and API key, the webhook for bounces and complaints, then a domain): the Setup checklist has each one with its link and steps.</Muted>
            ) : (
              <div style={{ display: "grid", gap: 10 }}>
                {esp.providerState ? <div style={{ fontSize: 13, color: tone("bad").fg, overflowWrap: "anywhere" }}>{esp.providerState.code === "quota" ? "Resend says the sending quota is used up" : "Resend refused the Mailbox's API key"}{esp.providerState.detail ? `: ${esp.providerState.detail}` : ""}. Mail through the provider waits and is tried again.</div> : null}
                {!esp.ready.sending ? <div style={{ fontSize: 13, color: tokens.muted, overflowWrap: "anywhere" }}>{esp.blockers.join(" ")} Nothing is sent through the provider until this is done.</div> : null}
                {esp.webhookUrl && esp.ready.domains && !esp.ready.sending ? <div style={{ fontSize: 12.5, color: tokens.muted, overflowWrap: "anywhere" }}>Webhook address for Resend: {esp.webhookUrl}</div> : null}
                {esp.domains.length === 0 ? <Muted>No sending domain yet. An agent adds one for a client with add-sending-domain, or add it here.</Muted> : esp.domains.map((row) => (
                  <div key={row.domain} style={{ display: "grid", gap: 6, padding: "10px 12px", border: `1px solid ${row.status === "failed" ? tone("bad").border : tokens.border}`, borderRadius: 10, minWidth: 0 }}>
                    <div style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
                      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", minWidth: 0 }}>
                        <strong style={{ fontSize: 14, ...breakAnywhere }}>{row.domain}</strong>
                        <Pill size="sm" tone={espStatusTone(row)} dot>{espStatusLabel(row)}</Pill>
                        {row.client ? <Chip>{`For ${row.client.name ?? row.client.ref}`}</Chip> : <Chip>The company's own</Chip>}
                      </div>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <Button type="button" variant="secondary" disabled={busy} onClick={() => void checkEspDomain(row.domain)}>Check now</Button>
                        <Button type="button" variant="secondary" disabled={busy} onClick={() => openLimits(row)}>Limits</Button>
                      </div>
                    </div>
                    <span style={{ fontSize: 12, color: tokens.muted, overflowWrap: "anywhere" }}>
                      {row.account ? `Sends as ${row.account.fromName ? `${row.account.fromName} ` : ""}<${row.account.address}>` : "No account yet"}
                      {row.account?.replyTo ? ` · replies go to ${row.account.replyTo}` : " · no reply-to: replies are lost"}
                    </span>
                    {row.ready ? <span style={{ fontSize: 12, color: tokens.muted }}>{espCapLine(row)} · {espReputationLine(row)}</span> : null}
                    {(row.reputation?.problems ?? []).map((problem) => <div key={problem.message} style={{ fontSize: 12.5, color: tone("bad").fg, overflowWrap: "anywhere" }}>{problem.message}</div>)}
                    {(row.reputation?.problems ?? []).length > 0 ? (
                      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                        <Button type="button" variant="secondary" disabled={busy} onClick={() => openHold(row)}>Lift the hold</Button>
                        <span style={{ fontSize: 12, color: tokens.muted }}>Marketing from this domain is held back. Only a person can lift it, after the cause is fixed.</span>
                      </div>
                    ) : null}
                    {holdLiftedLine(row) ? <span style={{ fontSize: 12, color: tokens.muted, overflowWrap: "anywhere" }}>{holdLiftedLine(row)}</span> : null}
                    {trackingLine(row) ? <span style={{ fontSize: 12, color: trackingOn(row) ? tone("warn").fg : tokens.muted, overflowWrap: "anywhere" }}>{trackingLine(row)}</span> : null}
                    {row.dns ? (
                      <div style={{ display: "grid", gap: 4 }}>
                        <span style={{ fontSize: 12.5, overflowWrap: "anywhere" }}>{row.dns.whoAddsIt}</span>
                        {[...row.dns.records, ...(row.dns.dmarc ? [row.dns.dmarc] : [])].map((record) => (
                          <code key={`${record.type}-${record.host}-${record.value}`} style={{ fontSize: 12, padding: "4px 6px", borderRadius: 6, background: tokens.secondary, overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{dnsRecordLine(record)}</code>
                        ))}
                        <span style={{ fontSize: 12, color: tokens.muted }}>{row.dns.afterwards}</span>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </SectionCard>
          <SectionCard
            id="sender-domains"
            title="Sender domains"
            subtitle="SPF, DKIM and DMARC of each domain mail is sent from, checked every day. Nothing is blocked; a domain should be healthy before a campaign goes out from it."
            icon={MailCheck}
            tone={(snapshot?.domains ?? []).some((row) => row.status === "bad") ? "bad" : (snapshot?.domains ?? []).some((row) => row.status === "warn") ? "warn" : undefined}
            actions={<Button type="button" variant="secondary" onClick={() => { setDomainResult(null); setDomainInput(""); setCreate("domain"); }}>Check a domain</Button>}
          >
            {(snapshot?.domains ?? []).length === 0 ? (
              <Muted>Nothing checked yet. A domain is added when a mailbox on it is connected, or when you check one. For a new client's domain, check it here to see exactly which DNS records to add.</Muted>
            ) : (
              <div style={{ display: "grid", gap: 10 }}>
                {(snapshot?.domains ?? []).map((row) => (
                  <div key={row.domain} style={{ display: "grid", gap: 6, padding: "10px 12px", border: `1px solid ${row.status === "bad" ? tone("bad").border : tokens.border}`, borderRadius: 10, minWidth: 0 }}>
                    <div style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
                      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", minWidth: 0 }}>
                        <strong style={{ fontSize: 14, ...breakAnywhere }}>{row.domain}</strong>
                        <Pill size="sm" tone={domainTone(row.status)} dot>{domainStatusLabel(row.status)}</Pill>
                        {row.sendReady ? <Chip tone="ok">Ready for campaigns</Chip> : null}
                      </div>
                      <Button type="button" variant="secondary" disabled={busy} onClick={() => void runDomainCheck(row.domain)}>Check now</Button>
                    </div>
                    <span style={{ fontSize: 12, color: tokens.muted }}>{domainFacts(row)} · checked {whenText(row.checkedAt, now)}</span>
                    {row.problems.filter((problem) => problem.severity !== "info").slice(0, 3).map((problem) => (
                      <div key={problem.message} style={{ fontSize: 12.5, lineHeight: 1.45, overflowWrap: "anywhere" }}>
                        <span style={{ color: problem.severity === "bad" ? tone("bad").fg : tokens.fg }}>{problem.message}</span>
                        <span style={{ color: tokens.muted }}> {problem.fix}</span>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </SectionCard>
          <SectionCard
            title="Client mail"
            subtitle="Mail from a client's website form, or BCC'd or forwarded to a company mailbox, is filed as that client's, not the company's own lead."
            icon={ListChecks}
            tone={(snapshot?.clientMaps?.unmapped ?? []).length ? "warn" : undefined}
            actions={<Button type="button" variant="secondary" onClick={() => void openMapping()}>Add a mapping</Button>}
          >
            {(snapshot?.clientMaps?.unmapped ?? []).length ? (
              <div style={{ display: "grid", gap: 6, marginBottom: 10 }}>
                <strong style={{ fontSize: 13 }}>Looks like client mail, not mapped yet</strong>
                {(snapshot?.clientMaps?.unmapped ?? []).map((row) => (
                  <div key={row.domain} style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", fontSize: 13 }}>
                    <span style={breakAnywhere}>{row.domain} · {row.messages} message{row.messages === 1 ? "" : "s"}{row.lastReceivedAt ? ` · last ${whenText(row.lastReceivedAt, now)}` : ""}</span>
                    <Button type="button" variant="secondary" style={{ height: 28, fontSize: 12 }} onClick={() => void openMapping({ matchType: "sender_domain", pattern: row.domain })}>Map it</Button>
                  </div>
                ))}
              </div>
            ) : null}
            {(snapshot?.clientMaps?.maps ?? []).length === 0 ? (
              <Muted>No mappings yet. Without one, mail like this stays the company's own and is flagged here so it can be mapped once.</Muted>
            ) : (
              <div style={{ display: "grid", gap: 8 }}>
                {(snapshot?.clientMaps?.maps ?? []).map((map) => (
                  <div key={map.id} style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", fontSize: 13, minWidth: 0 }}>
                    <span style={breakAnywhere}>{MAP_TYPE_NAMES[map.matchType] ?? map.matchType} <strong>{map.pattern}</strong> → {map.clientName ?? map.clientRef}</span>
                    <Button type="button" variant="secondary" disabled={busy} style={{ height: 28, fontSize: 12 }} onClick={() => void run(() => removeClientMap({ mapId: map.id }), "Mapping removed")}>Remove</Button>
                  </div>
                ))}
              </div>
            )}
          </SectionCard>
          {otherMailboxes.length ? (
            <SectionCard title="Mailboxes without Gmail" subtitle="Drafts saved here can't be sent from Paperclip; a person sends them from their own mail." icon={Mail}>
              {otherMailboxes.map((account) => (
                <div key={account.id} style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", fontSize: 13, minWidth: 0 }}>
                  <strong style={{ fontWeight: 600, ...breakAnywhere }}>{account.address}</strong>
                  <Pill size="sm" dot>Not connected to Gmail</Pill>
                </div>
              ))}
            </SectionCard>
          ) : null}
          {technicalSection}
          <Muted>
            Using a mailbox that isn't Gmail?{" "}
            <button type="button" onClick={() => setCreate("mailbox")} style={{ appearance: "none", border: "none", background: "transparent", padding: 0, font: "inherit", color: tokens.primary, fontWeight: 600, cursor: "pointer", textDecoration: "underline", textUnderlineOffset: 2 }}>Add it here</button>
          </Muted>
          </>
          ) : null}
        </div>
      ) : null}

      {tab === "preferences" ? (
        <PreferencesPanel
          load={() => loadPreferences({}) as never}
          save={(patch) => savePreferences({ patch }) as never}
        />
      ) : null}

      {tab === "triage" ? (
        <div style={{ display: "grid", gap: 16 }}>
          <SectionCard title="Mail by category" subtitle="How new mail was sorted, last 30 days" icon={ChartColumn}>
            {Object.keys(stats?.categories ?? snapshot?.categoryCounts ?? {}).length ? (
              <BarList
                bare
                title="Mail by category (30 days)"
                items={Object.entries(stats?.categories ?? snapshot?.categoryCounts ?? {})
                  .sort((a, b) => b[1] - a[1])
                  .map(([key, value]) => ({ label: CATEGORY_NAMES[key] ?? key, value, ...categoryFill(key) }))}
              />
            ) : <Muted>{gmailAccounts.length ? "Nothing sorted yet. New mail gets a category after the next sync." : "Mail is sorted once Gmail is connected."}</Muted>}
          </SectionCard>
          {!settings?.jev ? (
            <SectionCard
              title="Smart sorting (optional)"
              subtitle="Off. New mail is sorted with built-in rules."
              icon={Sparkles}
              actions={settings?.href ? <a {...hostNavigation.linkProps(settings.href)} style={{ fontSize: 13, fontWeight: 600, color: tokens.primary, whiteSpace: "nowrap" }}>Open settings →</a> : undefined}
            >
              <Muted>Smart sorting picks categories, urgency and the client more accurately, and learns from the fixes you make in the Inbox. An admin turns it on once in the Mailbox settings.</Muted>
            </SectionCard>
          ) : (stats?.questions ?? []).length === 0 ? (
            <SectionCard title="Smart sorting" subtitle="On" icon={Sparkles}>
              <Muted>Its results show up here after the first sorted mail.</Muted>
            </SectionCard>
          ) : (
            <SectionCard title="How well smart sorting does" subtitle="Its decisions and your fixes, last 30 days" icon={ListChecks}>
              {narrow ? (
                <CompactRows
                  label="Smart sorting results"
                  rows={stats?.questions ?? []}
                  rowKey={(row) => row.question}
                  title={(row) => QUESTION_NAMES[row.question] ?? row.question}
                  meta={(row) => `${row.total} sorted · ${row.corrected} fixed by you`}
                  trailing={(row) => (row.accuracy == null ? "–" : `${Math.round(row.accuracy * 100)}% right`)}
                />
              ) : (
                <DataTable
                  columns={[
                    { key: "questionName", header: "What it decides" },
                    { key: "total", header: "Sorted" },
                    { key: "corrected", header: "Fixed by you", render: (value) => (Number(value) > 0 ? <Pill size="sm" tone="warn">{String(value)}</Pill> : "0") },
                    {
                      key: "accuracyText",
                      header: "Right",
                      render: (value, row) => {
                        const a = (row as { accuracy: number | null }).accuracy;
                        return a == null ? "–" : <Pill size="sm" tone={a >= 0.9 ? "ok" : a >= 0.75 ? "warn" : "bad"}>{String(value)}</Pill>;
                      },
                    },
                    { key: "confidenceText", header: "How sure, on average" },
                  ]}
                  rows={(stats?.questions ?? []).map((row) => ({
                    ...row,
                    id: row.question,
                    questionName: QUESTION_NAMES[row.question] ?? row.question,
                    accuracyText: row.accuracy == null ? "–" : `${Math.round(row.accuracy * 100)}%`,
                    confidenceText: `${Math.round(row.avgConfidence * 100)}%`,
                  })) as unknown as Record<string, unknown>[]}
                  emptyMessage="No decisions yet."
                />
              )}
            </SectionCard>
          )}
        </div>
      ) : null}

      {previewDraft ? (
        <DraftEditor
          key={previewDraft.id}
          draft={previewDraft}
          from={addressOf(previewDraft.account_id)}
          drafter={drafterName(previewDraft.drafted_by)}
          agentDrafted={previewDraft.drafted_by?.kind === "agent"}
          linked={previewDraft.linked === true || Boolean(taskLinkMap[previewDraft.id])}
          canSend={canSendFrom(accounts.find((row) => row.id === previewDraft.account_id) ?? null)}
          coldLane={accounts.some((row) => row.id === previewDraft.account_id && row.cold_lane)}
          onClose={() => setPreview(null)}
          onChanged={async (text, close) => {
            await refresh();
            setMessage(text);
            if (close) setPreview(null);
          }}
        />
      ) : null}

      <Modal
        open={Boolean(previewMail)}
        title={previewMail ? previewMail.subject || "(no subject)" : "Mail"}
        width={760}
        onClose={() => setPreview(null)}
        footer={previewMail ? (
          <>
            <Button type="button" variant="secondary" disabled={busy} onClick={() => setPreview(null)}>Close</Button>
            <Button type="button" variant="secondary" disabled={busy} onClick={() => openCorrection(previewMail)}>Fix sorting</Button>
            {giveButton(previewMail, "message")}
            {previewMail.gmail_thread_id ? giveButton(previewMail, "thread") : null}
            <Button type="button" variant="secondary" disabled={busy} onClick={() => void removeMail([previewMail.id])}>Delete</Button>
            {accounts.some((row) => row.id === previewMail.account_id && row.cold_lane) ? (
              <Muted>Cold lane mail: it cannot be answered or forwarded here.</Muted>
            ) : (
              <>
                <Button type="button" variant="secondary" disabled={busy} onClick={() => void replyTo(previewMail.id, "forward")}>Forward</Button>
                <Button type="button" variant="secondary" disabled={busy} onClick={() => void replyTo(previewMail.id, "reply_all")}>Reply all</Button>
                <Button type="button" disabled={busy} onClick={() => void replyTo(previewMail.id, "reply")}>Reply</Button>
              </>
            )}
          </>
        ) : undefined}
      >
        {previewMail ? (
          <>
            <Facts
              rows={[
                ["From", previewMail.from ? `${previewMail.from.name ? `${previewMail.from.name} · ` : ""}${previewMail.from.email}` : "–"],
                ["Received", formatDateTime(previewMail.received_at ?? previewMail.created_at)],
                ["Sorted as", <SortingChips key="c" row={previewMail} />],
                previewMail.attachments.length ? ["Files", previewMail.attachments.map((a) => a.filename).join(", ")] : null,
              ]}
            />
            {previewMail.map_state === "needs_mapping" ? (
              <div style={{ display: "grid", gap: 6, justifyItems: "start" }}>
                <Muted>This looks like a client's mail (for example a website form), but nothing says whose. It is filed as the company's own until it is mapped.</Muted>
                {suggestMapping(previewMail) ? <Button type="button" variant="secondary" onClick={() => void openMapping(suggestMapping(previewMail)!)}>Map {suggestMapping(previewMail)!.pattern} to a client</Button> : null}
              </div>
            ) : null}
            {previewMail.visitor ? <Muted>Reply-To (the visitor, for a relayed form): {previewMail.visitor.name ? `${previewMail.visitor.name} · ` : ""}{previewMail.visitor.email}</Muted> : null}
            {mailBody?.id === previewMail.id && mailBody.text ? (
              <div style={{ fontSize: 13.5, lineHeight: 1.5, whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "45vh", overflowY: "auto", padding: "10px 12px", border: `1px solid ${tokens.border}`, borderRadius: 10 }}>{mailBody.text}</div>
            ) : previewMail.snippet ? (
              <p style={{ margin: 0, fontSize: 13, color: tokens.muted, lineHeight: 1.5, overflowWrap: "anywhere" }}>{previewMail.snippet}…</p>
            ) : null}
            {mailBody?.id !== previewMail.id ? <Muted>Loading the whole message…</Muted> : null}
            {mailBody?.id === previewMail.id && mailBody.note ? <Muted>{mailBody.note}</Muted> : null}
            {mailBody?.id === previewMail.id && mailBody.truncated ? <Muted>This is long, so only the start is shown. Open Gmail for the rest.</Muted> : null}
            <MailContext messageId={previewMail.id} />
          </>
        ) : null}
      </Modal>

      <Modal
        open={Boolean(previewSend)}
        title={previewSend ? previewSend.subject || "(no subject)" : "Sent mail"}
        onClose={() => setPreview(null)}
        footer={previewSend ? (
          <>
            <Button type="button" variant="secondary" onClick={() => setPreview(null)}>Close</Button>
            {previewSend.status === "failed" || previewSend.status === "retrying" ? <Button type="button" disabled={busy} onClick={() => void run(() => retrySend({ key: previewSend.key }), "Sent again")}>Retry</Button> : null}
          </>
        ) : undefined}
      >
        {previewSend ? (
          <Facts
            rows={[
              ["Status", <span key="s" style={{ display: "inline-flex", gap: 4, flexWrap: "wrap" }}>{sendBadge(previewSend.status, previewSend.permanent)}{previewSend.marketing ? <Chip tone="info">Marketing</Chip> : null}</span>],
              ["To", previewSend.to.join(", ") || "–"],
              ["From", previewSend.from ?? "–"],
              ["Sent by", sentBy(previewSend)],
              ["When", formatDateTime(previewSend.sentAt ?? previewSend.createdAt)],
              previewSend.error && previewSend.status !== "sent" ? ["Problem", previewSend.error] : null,
              previewSend.skipped?.length ? ["Left out", `${previewSend.skipped.map((entry) => entry.email).join(", ")} (do not email)`] : null,
            ]}
          />
        ) : null}
      </Modal>

      <Modal
        open={Boolean(correcting)}
        title="Fix sorting"
        description={correcting ? correcting.subject : undefined}
        onClose={() => setCorrecting(null)}
        footer={(
          <>
            <Button type="button" variant="secondary" onClick={() => setCorrecting(null)}>Cancel</Button>
            <Button
              type="button"
              disabled={busy}
              onClick={() => {
                const target = correcting;
                if (!target) return;
                void run(async () => {
                  await correctTriage({
                    messageId: target.id,
                    category: fix.category && fix.category !== target.category ? fix.category : undefined,
                    urgency: fix.urgency === "" ? undefined : Number(fix.urgency),
                    needsReply: fix.needsReply === "" ? undefined : fix.needsReply === "yes",
                    client: fix.client || undefined,
                  });
                  setCorrecting(null);
                }, "Sorting fixed. The Gmail label follows.");
              }}
            >
              Save
            </Button>
          </>
        )}
      >
        <Field label="Category">
          <Select value={fix.category} onChange={(event) => setFix({ ...fix, category: event.target.value })}>
            {(snapshot?.categories ?? Object.keys(CATEGORY_NAMES)).map((c) => <option key={c} value={c}>{CATEGORY_NAMES[c] ?? c}</option>)}
          </Select>
        </Field>
        <Field label="Urgency">
          <Select value={fix.urgency} onChange={(event) => setFix({ ...fix, urgency: event.target.value })}>
            <option value="">Keep</option>
            {URGENCY_NAMES.map((name, level) => <option key={name} value={String(level)}>{name}</option>)}
          </Select>
        </Field>
        <Field label="Needs reply">
          <Select value={fix.needsReply} onChange={(event) => setFix({ ...fix, needsReply: event.target.value })}>
            <option value="">Keep</option>
            <option value="yes">Yes</option>
            <option value="no">No</option>
          </Select>
        </Field>
        <Field label="Client">
          <Select value={fix.client} onChange={(event) => setFix({ ...fix, client: event.target.value })}>
            <option value="">Keep</option>
            <option value="none">Not a client</option>
            {(inbox?.clients ?? []).map((c) => <option key={c.ref} value={c.ref}>{c.name}{c.kind === "contact" ? " (person)" : ""}</option>)}
          </Select>
        </Field>
      </Modal>

      <Modal open={create === "mailbox"} title="Add a mailbox without Gmail" description="For an address that is not a Gmail account. Paperclip can't sync or send from it; drafts saved there are sent by a person." onClose={() => setCreate(null)} footer={(
        <>
          <Button type="button" variant="secondary" onClick={() => setCreate(null)}>Cancel</Button>
          <Button type="button" disabled={busy} onClick={() => void run(async () => {
            await createAccount({ provider, address });
            setAddress("");
          }, "Mailbox added")}>Add mailbox</Button>
        </>
      )}>
        <Field label="Email address"><Input value={address} onChange={(event) => setAddress(event.target.value)} required placeholder="accounts@example.com" /></Field>
        <Field label="Mail service"><Input value={provider} onChange={(event) => setProvider(event.target.value)} placeholder="e.g. outlook" /></Field>
      </Modal>

      <Modal
        open={create === "account-sharing" && Boolean(sharingAccount)}
        title={sharingAccount ? `Sharing & auto-tasks: ${sharingAccount.address}` : "Sharing & auto-tasks"}
        description="Choose who can see this mailbox and whether incoming emails automatically create reply tasks."
        onClose={() => { setCreate(null); setSharingAccount(null); }}
        footer={(
          <>
            <Button type="button" variant="secondary" onClick={() => { setCreate(null); setSharingAccount(null); }}>Cancel</Button>
            <Button
              type="button"
              disabled={busy || !sharingAccount}
              onClick={() => void run(async () => {
                if (!sharingAccount) return;
                await setAccountSharing({
                  accountId: sharingAccount.id,
                  visibility: sharingVisibility,
                  sharedWithUserIds: sharingVisibility === "shared" && !sharingAll ? sharingUsers : [],
                  autoTasksMode: sharingAutoTasks,
                });
                setSharingAccount(null);
              }, "Mailbox sharing and auto-task settings saved")}
            >
              Save
            </Button>
          </>
        )}
      >
        {!sharingAccount?.client_ref ? (
          <>
            <Field label="Who can see this mailbox">
              <Select value={sharingVisibility} onChange={(event) => setSharingVisibility(event.target.value === "shared" ? "shared" : "private")}>
                <option value="private">Private (only the mailbox owner)</option>
                <option value="shared">Shared with team</option>
              </Select>
            </Field>
            {sharingVisibility === "shared" ? (
              <div style={{ display: "grid", gap: 8 }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 13 }}>
                  <input type="checkbox" checked={sharingAll} onChange={(event) => setSharingAll(event.target.checked)} />
                  Share with everyone who has Mailbox access
                </label>
                {!sharingAll ? (
                  <div style={{ display: "grid", gap: 6, padding: "8px 10px", border: `1px solid ${tokens.border}`, borderRadius: 8, maxHeight: 180, overflowY: "auto" }}>
                    {[...people.entries()].filter(([id]) => id !== sharingAccount?.owner_user_id).length === 0 ? (
                      <Muted>No other team members found in this organization.</Muted>
                    ) : (
                      [...people.entries()]
                        .filter(([id]) => id !== sharingAccount?.owner_user_id)
                        .map(([id, name]) => (
                          <label key={id} style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 13 }}>
                            <input
                              type="checkbox"
                              checked={sharingUsers.includes(id)}
                              onChange={(event) =>
                                setSharingUsers((prev) => (event.target.checked ? [...new Set([...prev, id])] : prev.filter((u) => u !== id)))
                              }
                            />
                            {name}
                          </label>
                        ))
                    )}
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        ) : (
          <Muted>This is a client mailbox. Owners, admins, and team members who manage this client in CRM can see it.</Muted>
        )}
        <Field label="Auto-start tasks on incoming emails">
          <Select value={sharingAutoTasks} onChange={(event) => setSharingAutoTasks(event.target.value as "company_default" | "owner" | "off")}>
            <option value="off">Off — sync emails only, do not auto-create tasks</option>
            <option value="owner">Assign to mailbox owner — create reply tasks for the owner</option>
            {isAdmin ? <option value="company_default">Company triage agent — route reply tasks to the company triage agent</option> : null}
          </Select>
        </Field>
      </Modal>

      <Modal open={create === "delegation"} title="Give an agent access" description="The agent can read and draft on this mailbox. Sending stays with a person unless you allow it below." onClose={() => setCreate(null)} footer={(
        <>
          <Button type="button" variant="secondary" onClick={() => setCreate(null)}>Cancel</Button>
          <Button type="button" disabled={busy || !accountId || !agentId} onClick={() => void run(() => createDelegation({ accountId, agentId, canSend }), "Access given")}>Give access</Button>
        </>
      )}>
        <Field label="Mailbox">
          <Select value={accountId} onChange={(event) => setAccountId(event.target.value)} required>
            <option value="">Choose a mailbox…</option>
            {manageableDelegatableAccounts.map((account) => <option key={account.id} value={account.id}>{account.address}</option>)}
          </Select>
        </Field>
        <Field label="Agent">
          <Select value={agentId} onChange={(event) => setAgentId(event.target.value)} required>
            <option value="">Choose an agent…</option>
            {agents.filter((agent) => agent.status !== "terminated").map((agent) => <option key={agent.id} value={agent.id}>{agent.name}{agent.status === "paused" ? " (paused)" : ""}</option>)}
          </Select>
        </Field>
        <label style={{ display: "inline-flex", alignItems: "flex-start", gap: 8, fontSize: 13, lineHeight: 1.45 }}>
          <input type="checkbox" checked={canSend} onChange={(event) => setCanSend(event.target.checked)} style={{ marginTop: 3 }} />
          <span>Also let it send without a person checking first <span style={{ color: tokens.muted }}>(leave off unless you are sure)</span></span>
        </label>
      </Modal>

      <Modal open={create === "draft"} title="New draft" description="Saved as a draft. Nothing is sent until someone clicks Send." onClose={() => setCreate(null)} footer={(
        <>
          <Button type="button" variant="secondary" onClick={() => setCreate(null)}>Cancel</Button>
          <Button type="button" disabled={busy || !accountId || !subject.trim()} onClick={() => void (async () => {
            setMessage("");
            setBusy(true);
            try {
              const out = (await createDraft({ accountId, subject, to: draftTo, body: draftBody })) as { id: string };
              setSubject("");
              setDraftTo("");
              setDraftBody("");
              await refresh();
              setCreate(null);
              setPreview({ kind: "draft", id: out.id });
            } catch (error) {
              setMessage(errorText(error));
            } finally {
              setBusy(false);
            }
          })()}>Next: recipients and files</Button>
        </>
      )}>
        <Field label="From">
          <Select value={accountId} onChange={(event) => setAccountId(event.target.value)} required>
            <option value="">Choose a mailbox…</option>
            {accounts.filter((account) => account.kind !== "email-provider" && !account.cold_lane).map((account) => <option key={account.id} value={account.id}>{account.address}{canSendFrom(account) ? "" : " (not connected to Gmail)"}</option>)}
          </Select>
        </Field>
        <Field label="To"><Input value={draftTo} onChange={(event) => setDraftTo(event.target.value)} placeholder="name@example.com, other@example.com" /></Field>
        {!draftTo.trim() ? <Muted>Without a recipient the draft can't be sent.</Muted> : null}
        <Field label="Subject"><Input value={subject} onChange={(event) => setSubject(event.target.value)} required /></Field>
        <Field label="Message"><TextArea value={draftBody} onChange={(event) => setDraftBody(event.target.value)} rows={6} /></Field>
      </Modal>
      <Modal open={create === "domain"} title="Check a sender domain" description="Reads the public DNS of a domain: nothing is changed. Use it for a new client's domain to see exactly which records to add. The domain is then checked every day." onClose={() => setCreate(null)} footer={(
        <>
          <Button type="button" variant="secondary" onClick={() => setCreate(null)}>Close</Button>
          <Button type="button" disabled={busy || !domainInput.trim()} onClick={() => void runDomainCheck(domainInput.trim())}>Check</Button>
        </>
      )}>
        <Field label="Domain"><Input value={domainInput} onChange={(event) => setDomainInput(event.target.value)} placeholder="client.co.za" /></Field>
        {domainResult ? (
          <div style={{ display: "grid", gap: 8 }}>
            {domainResult.applicable === false ? <Muted>{domainResult.note}</Muted> : (
              <>
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <strong>{domainResult.domain}</strong>
                  <Pill size="sm" tone={domainTone(domainResult.status)} dot>{domainStatusLabel(domainResult.status)}</Pill>
                  {domainResult.sendReady ? <Chip tone="ok">Ready for campaigns</Chip> : null}
                </div>
                {(domainResult.problems ?? []).filter((problem) => problem.severity !== "info").map((problem) => (
                  <div key={problem.message} style={{ fontSize: 12.5, lineHeight: 1.45, overflowWrap: "anywhere" }}>{problem.message} <span style={{ color: tokens.muted }}>{problem.fix}</span></div>
                ))}
                {domainResult.onboarding?.steps.length ? (
                  <ol style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 6, fontSize: 13, lineHeight: 1.45 }}>
                    {domainResult.onboarding.steps.map((step) => <li key={step} style={{ overflowWrap: "anywhere" }}>{step}</li>)}
                  </ol>
                ) : null}
                {domainResult.onboarding?.alreadyDone.length ? <Muted>Already in place: {domainResult.onboarding.alreadyDone.join("; ")}.</Muted> : null}
                {(domainResult.manual ?? []).length ? <Muted>Part of the DNS could not be read. By hand: {(domainResult.manual ?? []).join("  ·  ")}</Muted> : null}
              </>
            )}
          </div>
        ) : null}
      </Modal>

      <Modal open={create === "esp-domain"} title="Add a sending domain" description="Registers the domain at the email provider and lists the DNS records to add. Nothing is sent and no DNS is changed: whoever controls the domain (the owner, or the client or their web host) adds the records." onClose={() => setCreate(null)} footer={(
        <>
          <Button type="button" variant="secondary" onClick={() => setCreate(null)}>{espAdded ? "Close" : "Cancel"}</Button>
          {espAdded ? null : <Button type="button" disabled={busy || !espForm.domain.trim()} onClick={() => void addEspDomain()}>Add the domain</Button>}
        </>
      )}>
        {espAdded ? (
          <div style={{ display: "grid", gap: 8 }}>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <strong>{espAdded.domain}</strong>
              <Pill size="sm" tone={espStatusTone(espAdded)} dot>{espStatusLabel(espAdded)}</Pill>
            </div>
            {espAdded.dns ? (
              <>
                <span style={{ fontSize: 13, overflowWrap: "anywhere" }}>{espAdded.dns.whoAddsIt}</span>
                <ol style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 6, fontSize: 13, lineHeight: 1.45 }}>
                  {espAdded.dns.steps.map((step) => <li key={step} style={{ overflowWrap: "anywhere" }}>{step}</li>)}
                </ol>
                <Muted>{espAdded.dns.afterwards}</Muted>
              </>
            ) : <Muted>The provider has already verified this domain: it is ready to send.</Muted>}
          </div>
        ) : (
          <>
            <Field label="Domain"><Input value={espForm.domain} onChange={(event) => setEspForm({ ...espForm, domain: event.target.value })} placeholder="updates.client.co.za" /></Field>
            <Muted>Use a subdomain: it keeps the client's sending reputation apart from their main mail and leaves their existing records alone.</Muted>
            <Field label="Client">
              <Select value={espForm.client} onChange={(event) => setEspForm({ ...espForm, client: event.target.value })}>
                <option value="">The company's own domain</option>
                {crmClients.map((c) => <option key={c.ref} value={c.ref}>{c.name}{c.kind === "contact" ? " (person)" : ""}</option>)}
              </Select>
            </Field>
            <Field label="From address (optional)"><Input value={espForm.fromAddress} onChange={(event) => setEspForm({ ...espForm, fromAddress: event.target.value })} placeholder={espForm.domain.trim() ? `hello@${espForm.domain.trim()}` : "hello@updates.client.co.za"} /></Field>
            <Field label="Sender name (optional)"><Input value={espForm.fromName} onChange={(event) => setEspForm({ ...espForm, fromName: event.target.value })} placeholder="The client's name" /></Field>
            <Field label="Replies go to"><Input value={espForm.replyTo} onChange={(event) => setEspForm({ ...espForm, replyTo: event.target.value })} placeholder="team@client.co.za" /></Field>
            <Muted>A send-only address has no inbox, so replies need an address somebody reads.</Muted>
            <Field label="Region">
              <Select value={espForm.region} onChange={(event) => setEspForm({ ...espForm, region: event.target.value })}>
                <option value="">Default (us-east-1)</option>
                <option value="eu-west-1">eu-west-1 (Ireland)</option>
                <option value="sa-east-1">sa-east-1 (São Paulo)</option>
                <option value="ap-northeast-1">ap-northeast-1 (Tokyo)</option>
              </Select>
            </Field>
          </>
        )}
      </Modal>

      <Modal open={create === "esp-hold"} title={holdFor ? `Lift the hold on ${holdFor.domain}` : "Lift the hold"} description="Marketing from this domain is held back because its bounce or complaint rate is over the limit. Lift the hold only after the cause is fixed (the list was cleaned, the audience tightened). From now on only what happens next is counted, so a new bounce or complaint can hold it again. Your name and the reason are kept." onClose={() => setCreate(null)} footer={(
        <>
          <Button type="button" variant="secondary" onClick={() => setCreate(null)}>Cancel</Button>
          <Button type="button" disabled={busy || !holdFor || holdReason.trim().length < 10} onClick={() => void run(() => clearHold({ domain: holdFor!.domain, reason: holdReason.trim() }), "The hold was lifted")}>Lift the hold</Button>
        </>
      )}>
        {holdFor ? (holdFor.reputation?.problems ?? []).map((problem) => <Muted key={problem.message}>{problem.message}</Muted>) : null}
        <Field label="What was fixed (at least 10 characters)"><Input value={holdReason} onChange={(event) => setHoldReason(event.target.value)} placeholder="Removed the 14 dead addresses from the list and re-checked the rest" /></Field>
      </Modal>

      <Modal open={create === "esp-limits"} title={limitsFor ? `Limits for ${limitsFor.domain}` : "Limits"} description="A new domain's daily cap ramps up over 13 days (50, 100, 200 ... 8,000) so mailbox providers learn to trust it. Only a person can lift that: mark a domain as already established if it has sent real volume before, or give it a cap of its own." onClose={() => setCreate(null)} footer={(
        <>
          <Button type="button" variant="secondary" onClick={() => setCreate(null)}>Cancel</Button>
          <Button type="button" disabled={busy || !limitsFor} onClick={() => {
            const cap = limits.cap.trim();
            void run(() => setSendingDomain({ domain: limitsFor!.domain, warmupExempt: limits.exempt, dailyCap: cap ? Number(cap) : null }), "The limits were saved");
          }}>Save</Button>
        </>
      )}>
        <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13 }}>
          <input type="checkbox" checked={limits.exempt} onChange={(event) => setLimits({ ...limits, exempt: event.target.checked })} />
          This domain is already established: no warm-up
        </label>
        <Field label="Own daily cap (optional)"><Input value={limits.cap} onChange={(event) => setLimits({ ...limits, cap: event.target.value.replace(/[^0-9]/g, "") })} placeholder="Leave empty to use the schedule" /></Field>
        {limitsFor ? <Muted>{espCapLine(limitsFor)}. {espReputationLine(limitsFor)}.</Muted> : null}
      </Modal>

      <Modal open={create === "client-map"} title="Map client mail" description="Mail matching this rule is filed under the client, and its leads go to the CRM as that client's." onClose={() => setCreate(null)} footer={(
        <>
          <Button type="button" variant="secondary" onClick={() => setCreate(null)}>Cancel</Button>
          <Button type="button" disabled={busy || !mapForm.pattern.trim() || !mapForm.client} onClick={() => {
            const [clientKind, clientRef] = mapForm.client.split(":");
            void run(() => addClientMap({ matchType: mapForm.matchType, pattern: mapForm.pattern, clientKind, clientRef, note: mapForm.note || undefined }), "Mapping added. Flagged mail was filed under the client.");
          }}>Add mapping</Button>
        </>
      )}>
        <Field label="Mail">
          <Select value={mapForm.matchType} onChange={(event) => setMapForm({ ...mapForm, matchType: event.target.value })}>
            {Object.entries(MAP_TYPE_NAMES).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </Select>
        </Field>
        <Field label={mapForm.matchType.endsWith("domain") ? "Domain" : "Address"}><Input value={mapForm.pattern} onChange={(event) => setMapForm({ ...mapForm, pattern: event.target.value })} placeholder={mapForm.matchType.endsWith("domain") ? "ahslaw.co.za" : "forms@ahslaw.co.za"} /></Field>
        <Field label="Client">
          <Select value={mapForm.client} onChange={(event) => setMapForm({ ...mapForm, client: event.target.value })}>
            <option value="">Choose a client…</option>
            {crmClients.map((c) => <option key={c.ref} value={c.ref}>{c.name}{c.kind === "contact" ? " (person)" : ""}</option>)}
          </Select>
        </Field>
        <Field label="Note (optional)"><Input value={mapForm.note} onChange={(event) => setMapForm({ ...mapForm, note: event.target.value })} placeholder="The AHS Law website form" /></Field>
      </Modal>

      <Modal open={create === "copy-delegations"} title="Copy agent access from another mailbox" description="Copies every agent's read, draft and send permissions from the source mailbox onto the target mailbox. Existing higher permissions on the target stay intact." onClose={() => setCreate(null)} footer={(
        <>
          <Button type="button" variant="secondary" onClick={() => setCreate(null)}>Cancel</Button>
          <Button type="button" disabled={busy || !copyFromAccountId || !copyToAccountId || copyFromAccountId === copyToAccountId} onClick={() => {
            const count = delegationCountByAccount.get(copyFromAccountId) ?? 0;
            void run(
              () => copyDelegations({ fromAccountId: copyFromAccountId, toAccountId: copyToAccountId }),
              `Copied ${count} agent ${count === 1 ? "permission" : "permissions"} to ${addressOf(copyToAccountId)}`,
            );
          }}>Copy access</Button>
        </>
      )}>
        <Field label="Copy from">
          <Select value={copyFromAccountId} onChange={(event) => {
            const nextFrom = event.target.value;
            setCopyFromAccountId(nextFrom);
            if (copyToAccountId === nextFrom) {
              setCopyToAccountId(manageableDelegatableAccounts.find((a) => a.id !== nextFrom)?.id ?? "");
            }
          }} required>
            <option value="">Choose source mailbox…</option>
            {accountsWithDelegations.map((account) => (
              <option key={account.id} value={account.id}>
                {account.address} ({delegationCountByAccount.get(account.id) ?? 0} agents)
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Copy to">
          <Select value={copyToAccountId} onChange={(event) => setCopyToAccountId(event.target.value)} required>
            <option value="">Choose target mailbox…</option>
            {manageableDelegatableAccounts.filter((account) => account.id !== copyFromAccountId).map((account) => (
              <option key={account.id} value={account.id}>
                {account.address} ({delegationCountByAccount.get(account.id) ?? 0} agents)
              </option>
            ))}
          </Select>
        </Field>
      </Modal>

      <Modal open={create === "account-client"} title={bindTarget ? `Give ${bindTarget.address} to a client` : "Give a mailbox to a client"} description="The mailbox then sends only that client's mail, as the client, with the client's own do-not-email list. It stops being a company mailbox: it is never the default sender and no agent gets access to it automatically unless you copy access below." onClose={() => setCreate(null)} footer={(
        <>
          <Button type="button" variant="secondary" onClick={() => setCreate(null)}>Cancel</Button>
          <Button type="button" disabled={busy || !bindTarget || !bindClient} onClick={() => {
            const [clientKind, clientRef] = bindClient.split(":");
            const copyCount = bindCopyFrom ? (delegationCountByAccount.get(bindCopyFrom) ?? 0) : 0;
            void run(async () => {
              await setAccountClient({ accountId: bindTarget!.id, clientKind, clientRef });
              if (bindCopyFrom) {
                await copyDelegations({ fromAccountId: bindCopyFrom, toAccountId: bindTarget!.id });
              }
            }, bindCopyFrom
              ? `The mailbox belongs to the client now and copied ${copyCount} agent ${copyCount === 1 ? "permission" : "permissions"}`
              : "The mailbox belongs to the client now");
          }}>Give it to the client</Button>
        </>
      )}>
        <Field label="Client">
          <Select value={bindClient} onChange={(event) => setBindClient(event.target.value)}>
            <option value="">Choose a client…</option>
            {crmClients.map((c) => <option key={c.ref} value={c.ref}>{c.name}{c.kind === "contact" ? " (person)" : ""}</option>)}
          </Select>
        </Field>
        {accountsWithDelegations.some((a) => a.id !== bindTarget?.id) ? (
          <Field label="Agent access">
            <Select value={bindCopyFrom} onChange={(event) => setBindCopyFrom(event.target.value)}>
              <option value="">Start with no agents (add later)</option>
              {accountsWithDelegations.filter((a) => a.id !== bindTarget?.id).map((a) => (
                <option key={a.id} value={a.id}>
                  Copy from {a.address} ({delegationCountByAccount.get(a.id) ?? 0} agents)
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
      </Modal>
    </Page>
  );
}

export function MailboxSidebar(props: PluginSidebarProps) {
  // Nothing while the access check loads, so the entry does not flash for a person without access.
  const access = useAccess(useAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="sidebar">
      <MailboxSidebarEntry {...props} />
    </AccessGate>
  );
}

function MailboxSidebarEntry({ context }: PluginSidebarProps) {
  // Hidden when the company switched the Mailbox off in Setup; shown while loading.
  const enabled = useModuleEnabled(context.companyId, PLUGIN_KEY);
  // The Cockpit's Clients / Marketing / Finance group shows this page instead (pib-plugin-ui NAV_GROUPS).
  const grouped = useGroupedNav("partnersinbiz.mailbox", context.companyId);
  if (enabled === false || grouped !== false) return null;
  return (
    <SidebarNavLink to="/mailbox" label="Mailbox" icon={(
      <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect width="20" height="16" x="2" y="4" rx="2" />
        <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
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
