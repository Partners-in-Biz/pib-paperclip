import { useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { useHostLocation,
  DataTable,
  useHostNavigation,
  type PluginPageProps,
  type PluginSidebarProps,
} from "@paperclipai/plugin-sdk/ui";
import {
  Select,
  Activity,
  BarChart,
  Briefcase,
  Button,
  Building2,
  CompactRows,
  EmptyState,
  Field,
  Handshake,
  Input,
  KeyRound,
  KpiCard,
  LayoutDashboard,
  Hourglass,
  Modal,
  Page,
  Pill,
  SectionCard,
  StackedBar,
  Timeline,
  Tabs,
  Toolbar,
  errorText,
  fluidColumns,
  formatDate,
  formatShortDate,
  tokens,
  useIsNarrow,
  type TimelineItem,
  type ToneInput,
} from "@partnersinbiz/pib-plugin-ui";
import { AccessGate, GetStarted, isRefusal, unwrapRefusal, useAccess, useGroupedNav, usePluginSetupStatus, useUrlTab } from "@partnersinbiz/pib-plugin-ui";
import { resolvePluginUiBase } from "@partnersinbiz/pib-plugin-kit/oauth-client";
import { ModuleOffBanner, useModuleEnabled } from "./module-switch.js";
import { useAccessMe, usePartnersAction } from "./actions.js";
import { acceptedByMe, linkState, otherCompany, partnerSummary } from "../series.js";
import { crmDirectory, emptyDirectory, invoiceName, lookupsFor, recordLabel, type RecordDirectory, type RecordLabel } from "../records.js";

const PLUGIN_ID = "partnersinbiz.partners";

interface LinkRow { id: string; company_a_id: string; company_b_id: string; status: string; accepted_a?: boolean; accepted_b?: boolean; created_at?: string | null }
interface GrantRow { id: string; record_type: string; record_id: string; status: string; source_company_id?: string; grantee_company_id: string; created_at?: string | null }
interface InviteRow {
  id: string;
  token: string;
  inviter_company_id: string;
  inviter_crm_company_id: string | null;
  inviter_crm_company_name: string | null;
  invitee_label: string | null;
  auto_mirror_invoices: boolean;
  status: "open" | "accepted" | "revoked";
  accepted_by_company_id: string | null;
  link_id: string | null;
  inviter_binding_note?: string | null;
  expires_at: string | null;
  created_at?: string | null;
}
interface CrmBindingRow {
  id: string;
  link_id: string;
  company_id: string;
  crm_company_id: string;
  crm_company_name: string | null;
  auto_mirror_invoices: boolean;
  updated_at?: string | null;
}
interface InvitePreview {
  inviteId: string;
  inviterCompanyId: string;
  inviterCompanyName: string;
  inviterCompanyPrefix: string | null;
  inviteeLabel: string | null;
  status: "open" | "accepted" | "revoked";
  expired: boolean;
  selfInvite: boolean;
  expiresAt: string | null;
}
interface HandoffRow {
  id: string;
  link_id: string;
  requester_company_id: string;
  provider_company_id: string;
  source_issue_id: string | null;
  target_issue_id: string | null;
  target_project_id: string | null;
  target_assignee_agent_id: string | null;
  title: string;
  description: string;
  priority: string;
  status: "proposed" | "active" | "completed" | "cancelled";
  last_target_status: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}
interface CompanyLite { id: string; name: string; prefix: string | null }
interface NamedLite { id: string; name: string }

function handoffState(handoff: HandoffRow, me: string | null | undefined): { label: string; tone: ToneInput } {
  if (handoff.status === "completed") return { label: "Done", tone: "ok" };
  if (handoff.status === "cancelled") return { label: "Cancelled", tone: "neutral" };
  if (handoff.status === "active") return { label: handoff.last_target_status ? `Active · ${handoff.last_target_status}` : "Active", tone: "ok" };
  return handoff.provider_company_id === me ? { label: "Needs your yes", tone: "warn" } : { label: "Waiting for partner", tone: "neutral" };
}

const LINK_STATE: Record<ReturnType<typeof linkState>, { label: string; tone: ToneInput }> = {
  active: { label: "Active", tone: "ok" },
  "waiting-for-you": { label: "Waiting for you", tone: "warn" },
  "waiting-for-partner": { label: "Waiting for partner", tone: "neutral" },
};
const KIND_LABEL: Record<string, string> = { company: "Companies", contact: "Contacts", deal: "Deals", invoice: "Invoices" };

/** A grant's state from this company's side. */
function grantState(grant: GrantRow, me: string | null | undefined): { label: string; tone: ToneInput } {
  if (grant.status === "revoked") return { label: "Stopped", tone: "neutral" };
  if (grant.status === "active") return { label: "Shared", tone: "ok" };
  return grant.source_company_id === me ? { label: "Needs your yes", tone: "warn" } : { label: "Waiting for them", tone: "neutral" };
}

/** Companies the signed-in person can see (host `GET /api/companies`), shared by the whole page. */
let companiesPromise: Promise<CompanyLite[]> | null = null;
function fetchCompanies(): Promise<CompanyLite[]> {
  companiesPromise ??= fetch("/api/companies", { credentials: "include" })
    .then(async (res) => (res.ok ? await res.json() : []))
    .then((body: unknown) => {
      const list = Array.isArray(body) ? body : ((body as { companies?: unknown[]; data?: unknown[] })?.companies ?? (body as { data?: unknown[] })?.data ?? []);
      return (list as Array<Record<string, unknown>>)
        .filter((c) => typeof c.id === "string" && typeof c.name === "string")
        .map((c) => ({ id: String(c.id), name: String(c.name), prefix: typeof c.issuePrefix === "string" ? c.issuePrefix : null }));
    })
    .catch(() => []);
  return companiesPromise;
}

function useCompanies(): CompanyLite[] {
  const [companies, setCompanies] = useState<CompanyLite[]>([]);
  useEffect(() => {
    let live = true;
    void fetchCompanies().then((list) => {
      if (live) setCompanies(list);
    });
    return () => {
      live = false;
    };
  }, []);
  return companies;
}

/** Runs another PiB plugin's page action with the signed-in person's access (the same call the Setup page uses). */
async function pluginAction(pluginKey: string, actionKey: string, companyId: string, params: Record<string, unknown> = {}): Promise<unknown> {
  const res = await fetch(`/api/plugins/${encodeURIComponent(pluginKey)}/actions/${encodeURIComponent(actionKey)}`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ companyId, params }),
  });
  const body = await res.json().catch(() => null) as { data?: unknown } | null;
  if (!res.ok) throw new Error(`${pluginKey} ${actionKey} failed (${res.status})`);
  // That plugin's access guard refused (its own table decides): thrown, so the record stays unnamed.
  return unwrapRefusal(body && typeof body === "object" && "data" in body ? body.data : body);
}

/**
 * Names for the shared records: the CRM once (companies, contacts, deals) and
 * Billing per invoice. Null while loading; a module that is missing or fails
 * leaves its records unnamed ("A company (name not available)").
 */
function useRecordDirectory(companyId: string | null | undefined, grants: GrantRow[]): RecordDirectory | null {
  const [directory, setDirectory] = useState<RecordDirectory | null>(null);
  const key = grants.map((grant) => `${grant.record_type}:${grant.record_id}`).sort().join(",");
  useEffect(() => {
    if (!companyId || grants.length === 0) {
      setDirectory(emptyDirectory());
      return;
    }
    let live = true;
    const { crm, invoiceIds } = lookupsFor(grants);
    void (async () => {
      const found = emptyDirectory();
      if (crm) {
        try {
          Object.assign(found, crmDirectory(await pluginAction("partnersinbiz.crm", "crm.load", companyId)));
        } catch {
          // CRM not installed or not reachable: names stay unknown
        }
      }
      for (const invoiceId of invoiceIds) {
        try {
          const name = invoiceName(await pluginAction("partnersinbiz.billing", "billing.invoice-detail", companyId, { invoiceId }));
          if (name) found.invoices.set(invoiceId, name);
        } catch {
          // not visible here (or Billing is off)
        }
      }
      if (live) setDirectory(found);
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId, key]);
  return directory;
}

interface ShareResult {
  share: { plugin: "crm"; recordType: string; recordId: string; granteeCompanyId: string } | { plugin: "billing"; invoiceId: string; granteeCompanyId: string };
}
type TabId = "overview" | "links" | "grants" | "handoffs";
const OTHER_ID = "__other__";
type Open = { kind: "link"; id: string } | { kind: "grant"; id: string } | { kind: "handoff"; id: string } | null;

/** The page asks `access.me` first; closed shows the "no access" page (the guard still refuses every call). */
export function PartnersPage(props: PluginPageProps) {
  const access = useAccess(useAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="page" moduleName="Partners">
      <PartnersPageBody {...props} />
    </AccessGate>
  );
}

function PartnersPageBody({ context }: PluginPageProps) {
  const load = usePartnersAction("partners.load");
  const proposeLink = usePartnersAction("partners.propose-link");
  const acceptLink = usePartnersAction("partners.accept-link");
  const acceptGrant = usePartnersAction("partners.accept-grant");
  const revokeGrant = usePartnersAction("partners.revoke-grant");
  const proposeHandoffAction = usePartnersAction("partners.propose-handoff");
  const acceptHandoffAction = usePartnersAction("partners.accept-handoff");
  const postHandoffUpdateAction = usePartnersAction("partners.post-handoff-update");
  const cancelHandoffAction = usePartnersAction("partners.cancel-handoff");
  const createInviteAction = usePartnersAction("partners.create-invite");
  const previewInviteAction = usePartnersAction("partners.preview-invite");
  const acceptInviteAction = usePartnersAction("partners.accept-invite");
  const revokeInviteAction = usePartnersAction("partners.revoke-invite");
  const bindCrmCompanyAction = usePartnersAction("partners.bind-crm-company");
  const unbindCrmCompanyAction = usePartnersAction("partners.unbind-crm-company");
  const [links, setLinks] = useState<LinkRow[]>([]);
  const [grants, setGrants] = useState<GrantRow[]>([]);
  const [handoffs, setHandoffs] = useState<HandoffRow[]>([]);
  const [invites, setInvites] = useState<InviteRow[]>([]);
  const [crmBindings, setCrmBindings] = useState<CrmBindingRow[]>([]);
  const [crmCompanies, setCrmCompanies] = useState<NamedLite[]>([]);
  const [known, setKnown] = useState<CompanyLite[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const hostLocation = useHostLocation();
  const hostNavigation = useHostNavigation();
  const narrow = useIsNarrow();
  // `?tab=` opens a tab and switching tabs updates the address, so links can point at a tab.
  const [tab, setTab] = useUrlTab<TabId>(["overview", "links", "grants", "handoffs"], "overview", { path: "/partners", search: hostLocation.search, navigate: hostNavigation.navigate });
  // "Finish setting up Partners" on the overview until its required setup is done.
  const setupStatus = usePluginSetupStatus(PLUGIN_ID, context.companyId);
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [inviteLabel, setInviteLabel] = useState("");
  const [inviteCrmId, setInviteCrmId] = useState("");
  const [inviteAutoMirror, setInviteAutoMirror] = useState(true);
  const [createdInviteUrl, setCreatedInviteUrl] = useState("");
  const [incomingToken, setIncomingToken] = useState<string | null>(null);
  const [incomingPreview, setIncomingPreview] = useState<InvitePreview | null>(null);
  const [incomingPreviewError, setIncomingPreviewError] = useState("");
  const [incomingCrmId, setIncomingCrmId] = useState("");
  const [incomingAutoMirror, setIncomingAutoMirror] = useState(true);
  const [bindCrmId, setBindCrmId] = useState("");
  const [bindAutoMirror, setBindAutoMirror] = useState(true);
  const [creatingHandoff, setCreatingHandoff] = useState(false);
  const [handoffLinkId, setHandoffLinkId] = useState("");
  const [handoffTitle, setHandoffTitle] = useState("");
  const [handoffDesc, setHandoffDesc] = useState("");
  const [handoffPriority, setHandoffPriority] = useState("medium");
  const [handoffSourceIssueId, setHandoffSourceIssueId] = useState("");
  const [acceptProjectId, setAcceptProjectId] = useState("");
  const [acceptAgentId, setAcceptAgentId] = useState("");
  const [updateText, setUpdateText] = useState("");
  const [myProjects, setMyProjects] = useState<NamedLite[]>([]);
  const [myAgents, setMyAgents] = useState<NamedLite[]>([]);
  const [open, setOpen] = useState<Open>(null);
  const [otherCompanyId, setOtherCompanyId] = useState("");
  const [pickOther, setPickOther] = useState("");
  const companies = useCompanies();
  const directory = useRecordDirectory(context.companyId, grants);
  const me = context.companyId;

  // Names from the worker first (it knows partners this person is not a member of), then the person's own list.
  const names = useMemo(() => {
    const map = new Map<string, CompanyLite>();
    for (const c of companies) map.set(c.id, c);
    for (const c of known) map.set(c.id, c);
    return map;
  }, [companies, known]);
  const nameOf = (id: string | null | undefined) => (id ? names.get(id)?.name : undefined) ?? (id === me ? "Your company" : "Partner company");

  async function refresh() {
    const snapshot = (await load({ uiBase: await resolvePluginUiBase(PLUGIN_ID, import.meta.url) })) as {
      links: LinkRow[];
      grants: GrantRow[];
      handoffs?: HandoffRow[];
      invites?: InviteRow[];
      crmBindings?: CrmBindingRow[];
      companies?: CompanyLite[];
    };
    setLinks(snapshot.links);
    setGrants(snapshot.grants);
    setHandoffs(snapshot.handoffs ?? []);
    setInvites(snapshot.invites ?? []);
    setCrmBindings(snapshot.crmBindings ?? []);
    setKnown(snapshot.companies ?? []);
    setLoaded(true);
  }

  useEffect(() => {
    if (!context.companyId) return;
    let live = true;
    const cid = encodeURIComponent(context.companyId);
    void Promise.all([
      fetch(`/api/companies/${cid}/projects`, { credentials: "include" }).then((r) => (r.ok ? r.json() : [])).catch(() => []),
      fetch(`/api/companies/${cid}/agents`, { credentials: "include" }).then((r) => (r.ok ? r.json() : [])).catch(() => []),
      pluginAction("partnersinbiz.crm", "crm.load", context.companyId).catch(() => null),
    ]).then(([projList, agentList, crmPayload]) => {
      if (!live) return;
      setMyProjects(Array.isArray(projList) ? (projList as Array<Record<string, unknown>>).filter((p) => typeof p.id === "string" && typeof p.name === "string").map((p) => ({ id: String(p.id), name: String(p.name) })) : []);
      setMyAgents(Array.isArray(agentList) ? (agentList as Array<Record<string, unknown>>).filter((a) => typeof a.id === "string" && typeof a.name === "string").map((a) => ({ id: String(a.id), name: String(a.name) })) : []);
      const dir = crmPayload ? crmDirectory(crmPayload) : emptyDirectory();
      const crmList: NamedLite[] = [...dir.companies.entries()]
        .map(([id, name]) => ({ id, name }))
        .sort((a, b) => a.name.localeCompare(b.name));
      setCrmCompanies(crmList);
    });
    return () => { live = false; };
  }, [context.companyId]);

  // Auto-open the partner invite confirmation modal when arriving via `/partners?invite=<token>`.
  useEffect(() => {
    if (!context.companyId) return;
    const token = new URLSearchParams(hostLocation.search ?? "").get("invite")?.trim() || null;
    if (!token) return;
    let live = true;
    setIncomingToken(token);
    setIncomingPreview(null);
    setIncomingPreviewError("");
    setIncomingCrmId("");
    setIncomingAutoMirror(true);
    void (previewInviteAction({ token }) as Promise<InvitePreview>)
      .then((preview) => { if (live) setIncomingPreview(preview); })
      .catch((err: unknown) => { if (live) setIncomingPreviewError(errorText(err)); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [context.companyId, hostLocation.search]);

  useEffect(() => {
    if (!context.companyId) return;
    refresh().catch((error: unknown) => {
      setMessage(errorText(error));
      setLoaded(true);
    });
  }, [context.companyId]);

  async function run(work: () => Promise<unknown>, success: string | ((result: unknown) => string)) {
    setMessage("");
    setBusy(true);
    try {
      const result = await work();
      await refresh();
      setMessage(typeof success === "function" ? success(result) : success);
      setCreating(false);
      setOpen(null);
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  const labelOf = (grant: GrantRow): RecordLabel | null => (directory ? recordLabel(grant, directory) : null);
  const q = search.trim().toLowerCase();
  const linkRows = useMemo(
    () => links.filter((row) => !q || `${nameOf(otherCompany(row, me))} ${LINK_STATE[linkState(row, me)].label}`.toLowerCase().includes(q)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [links, q, names, me],
  );
  const grantRows = useMemo(
    () => grants.filter((row) => {
      if (!q) return true;
      const partner = nameOf(row.source_company_id === me ? row.grantee_company_id : row.source_company_id);
      return `${labelOf(row)?.text ?? row.record_type} ${partner} ${grantState(row, me).label}`.toLowerCase().includes(q);
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [grants, q, names, me, directory],
  );
  const handoffRows = useMemo(
    () => handoffs.filter((row) => {
      if (!q) return true;
      const partner = nameOf(row.requester_company_id === me ? row.provider_company_id : row.requester_company_id);
      return `${row.title} ${partner} ${handoffState(row, me).label}`.toLowerCase().includes(q);
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [handoffs, q, names, me],
  );
  const activeLinksList = useMemo(() => links.filter((l) => l.status === "active"), [links]);
  const bindingByLinkId = useMemo(() => new Map(crmBindings.map((b) => [b.link_id, b])), [crmBindings]);
  const crmCompanyNameOf = (crmId: string | null | undefined, fallback?: string | null) =>
    (crmId ? crmCompanies.find((c) => c.id === crmId)?.name : undefined) ?? fallback ?? (crmId ? `CRM #${crmId.slice(0, 8)}` : null);
  const openInvites = useMemo(() => invites.filter((i) => i.status === "open"), [invites]);
  // Accepted invites whose pre-selected CRM binding was skipped, keyed by the link they created.
  const inviteBindingNoteByLinkId = useMemo(
    () => new Map(invites.filter((i) => i.status === "accepted" && i.link_id && i.inviter_binding_note).map((i) => [i.link_id as string, i.inviter_binding_note as string])),
    [invites],
  );
  const handoffsToAccept = useMemo(() => handoffs.filter((h) => h.status === "proposed" && h.provider_company_id === me).length, [handoffs, me]);
  const activeHandoffsCount = useMemo(() => handoffs.filter((h) => h.status === "active").length, [handoffs]);
  const summary = useMemo(() => partnerSummary(links, grants, me), [links, grants, me]);
  const hasData = links.length + grants.length + handoffs.length + openInvites.length > 0;
  const fullInviteUrl = (token: string) => {
    const href = hostNavigation.resolveHref(`/partners?invite=${encodeURIComponent(token)}`);
    return typeof window !== "undefined" ? `${window.location.origin}${href}` : href;
  };
  function copyText(text: string, notice: string) {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(() => setMessage(notice)).catch(() => setMessage(text));
    } else {
      setMessage(text);
    }
  }
  function openLinkModal(link: LinkRow) {
    const existing = bindingByLinkId.get(link.id);
    setBindCrmId(existing?.crm_company_id ?? "");
    setBindAutoMirror(existing ? Boolean(existing.auto_mirror_invoices) : true);
    setOpen({ kind: "link", id: link.id });
  }

  function grantTitle(grant: GrantRow): string {
    const label = labelOf(grant);
    const what = label ? (label.found ? label.text : `A ${label.kindWord}`) : "A record";
    return grant.source_company_id === me
      ? `${what} shared with ${nameOf(grant.grantee_company_id)}`
      : `${nameOf(grant.source_company_id)} shared ${what} with you`;
  }
  const recent: TimelineItem[] = [
    ...links.map((row) => ({
      id: `l:${row.id}`,
      at: row.created_at ?? null,
      title: `Link with ${nameOf(otherCompany(row, me))}`,
      meta: <StatePill {...LINK_STATE[linkState(row, me)]} />,
      tone: LINK_STATE[linkState(row, me)].tone,
      icon: Handshake,
    })),
    ...grants.map((row) => {
      const label = labelOf(row);
      return {
        id: `g:${row.id}`,
        at: row.created_at ?? null,
        title: grantTitle(row),
        meta: <StatePill {...grantState(row, me)} />,
        tone: grantState(row, me).tone,
        icon: KeyRound,
        link: label?.found && label.href ? (hostNavigation.linkProps(label.href) as unknown as TimelineItem["link"]) : null,
      };
    }),
    ...handoffs.map((row) => ({
      id: `h:${row.id}`,
      at: row.updated_at ?? row.created_at ?? null,
      title: row.requester_company_id === me
        ? `Requested "${row.title}" from ${nameOf(row.provider_company_id)}`
        : `${nameOf(row.requester_company_id)} requested "${row.title}"`,
      meta: <StatePill {...handoffState(row, me)} />,
      tone: handoffState(row, me).tone,
      icon: Briefcase,
    })),
  ].sort((a, b) => (Date.parse(String(b.at ?? "")) || 0) - (Date.parse(String(a.at ?? "")) || 0));

  const inviteButton = <Button type="button" onClick={() => { setCreatedInviteUrl(""); setInviteLabel(""); setInviteCrmId(""); setInviteAutoMirror(true); setInviting(true); }}>+ Invite partner</Button>;
  const proposeButton = (
    <span style={{ display: "inline-flex", gap: 8, flexWrap: "wrap" }}>
      {inviteButton}
      <Button type="button" variant="secondary" onClick={() => setCreating(true)}>Link by company</Button>
    </span>
  );
  const proposeHandoffButton = <Button type="button" onClick={() => {
    if (!handoffLinkId && activeLinksList.length === 1) setHandoffLinkId(activeLinksList[0]!.id);
    setCreatingHandoff(true);
  }}>+ Hand off work</Button>;
  // One main action: in the header while there are links/invites (not on the shared records tab), else in the empty state.
  const headerAction = loaded && tab === "handoffs" && activeLinksList.length > 0
    ? proposeHandoffButton
    : loaded && (links.length > 0 || openInvites.length > 0) && tab !== "grants" && tab !== "handoffs" ? proposeButton : undefined;
  const openLink = open?.kind === "link" ? links.find((row) => row.id === open.id) ?? null : null;
  const openGrant = open?.kind === "grant" ? grants.find((row) => row.id === open.id) ?? null : null;
  const openHandoff = open?.kind === "handoff" ? handoffs.find((row) => row.id === open.id) ?? null : null;
  const tabLink = (id: TabId) => hostNavigation.linkProps(`/partners?tab=${id}`) as unknown as { href: string; onClick: (event: ReactMouseEvent<HTMLAnchorElement>) => void };

  function acceptGrantNow(grant: GrantRow) {
    void run(async () => {
      const result = (await acceptGrant({ grantId: grant.id })) as ShareResult;
      if (!context.companyId) throw new Error("Company is required");
      await publishShare(result, context.companyId);
    }, `Shared: ${nameOf(grant.grantee_company_id)} can see ${labelOf(grant)?.name ?? "this record"} now.`);
  }
  function revokeGrantNow(grant: GrantRow) {
    const what = labelOf(grant)?.name ?? "this record";
    if (!window.confirm(`Stop sharing ${what} with ${nameOf(grant.grantee_company_id)}? They lose access at once.`)) return;
    void run(() => revokeGrant({ grantId: grant.id }), `Stopped sharing ${what}.`);
  }
  function acceptLinkNow(link: LinkRow) {
    void run(() => acceptLink({ linkId: link.id }), `Accepted. ${linkState({ ...link, ...(link.company_a_id === me ? { accepted_a: true } : { accepted_b: true }) }, me) === "active" ? "The link is active." : `Now waiting for ${nameOf(otherCompany(link, me))}.`}`);
  }

  function recordCell(grant: GrantRow): ReactNode {
    const label = labelOf(grant);
    if (!label) return <span style={{ color: tokens.muted }}>Loading…</span>;
    return <RecordName label={label} id={grant.record_id} linkFor={(href) => hostNavigation.linkProps(href) as unknown as Record<string, unknown>} />;
  }

  return (
    <Page
      title="Partners"
      accent="partners"
      description="Share chosen records and hand off work across linked partner companies."
      message={message}
      actions={headerAction}
    >
      <ModuleOffBanner companyId={context.companyId} pluginKey={PLUGIN_ID} />
      <Tabs
        tabs={[
          { id: "overview", label: "Overview", icon: LayoutDashboard },
          { id: "links", label: "Partner links", icon: Handshake, count: summary.linksToAccept || null, countTone: "warn" },
          { id: "grants", label: "Shared records", icon: KeyRound, count: summary.grantsToAccept || null, countTone: "warn" },
          { id: "handoffs", label: "Work handoffs", icon: Briefcase, count: handoffsToAccept || null, countTone: "warn" },
        ]}
        active={tab}
        onChange={(id) => { setTab(id as TabId); setSearch(""); }}
      />

      {tab === "overview" ? <GetStarted status={setupStatus} hasData={hasData} moduleName="Partners" linkFor={(href) => hostNavigation.linkProps(href) as unknown as Record<string, unknown>} /> : null}
      {tab === "overview" ? (
        !loaded ? <Muted>Loading partners…</Muted> : !hasData ? (
          <EmptyState
            title="No partners yet"
            description="Propose a link with another Paperclip company. Once both of you accept, you can share chosen records with them."
            action={proposeButton}
          />
        ) : (
          <div style={{ display: "grid", gap: 16, minWidth: 0 }}>
            <div style={{ display: "grid", gridTemplateColumns: fluidColumns(150), gap: 10 }}>
              <KpiCard label="Active links" value={summary.activeLinks} tone={summary.activeLinks ? "ok" : "neutral"} hint={summary.pendingLinks ? `${summary.pendingLinks} waiting` : "None waiting"} icon={Handshake} link={tabLink("links")} />
              <KpiCard label="Links to accept" value={summary.linksToAccept} tone={summary.linksToAccept ? "warn" : "neutral"} hint={summary.linksToAccept ? "Waiting for your yes" : "Nothing to accept"} icon={Hourglass} link={tabLink("links")} />
              <KpiCard label="Records shared" value={summary.activeGrants} hint={summary.revokedGrants ? `${summary.revokedGrants} stopped` : "Shared right now"} icon={KeyRound} link={tabLink("grants")} />
              <KpiCard label="Shares to accept" value={summary.grantsToAccept} tone={summary.grantsToAccept ? "warn" : "neutral"} hint={summary.grantsToAccept ? "Our records waiting for your yes" : summary.grantsIncoming ? `${summary.grantsIncoming} from partners, waiting for them` : "Nothing waiting"} icon={KeyRound} link={tabLink("grants")} />
              <KpiCard label="Work handoffs" value={activeHandoffsCount} tone={handoffsToAccept ? "warn" : activeHandoffsCount ? "ok" : "neutral"} hint={handoffsToAccept ? `${handoffsToAccept} incoming waiting for your yes` : "Active partner tasks"} icon={Briefcase} link={tabLink("handoffs")} />
            </div>
            <div style={{ display: "grid", gridTemplateColumns: fluidColumns(300), gap: 16, alignItems: "start" }}>
              <SectionCard title="Shared records" icon={KeyRound} subtitle="What is shared, by kind and by partner.">
                <StackedBar
                  title="Shares by state"
                  segments={[
                    { key: "active", label: "Shared", value: summary.activeGrants, tone: "ok" },
                    { key: "proposed", label: "Waiting for a yes", value: grants.filter((g) => g.status === "proposed").length, tone: "warn" },
                    { key: "revoked", label: "Stopped", value: summary.revokedGrants, tone: "neutral" },
                  ]}
                />
                {summary.byType.length === 0 ? <Muted>No record is shared yet.</Muted> : (
                  <>
                    <BarChart bare title="By kind" items={summary.byType.map((row) => ({ label: KIND_LABEL[row.type] ?? row.type, value: row.count }))} />
                    <BarChart bare title="By partner" items={summary.byPartner.slice(0, 8).map((row) => ({ label: nameOf(row.companyId), value: row.count, tone: "accent" as const }))} />
                  </>
                )}
              </SectionCard>
              <SectionCard title="Recent" icon={Activity} subtitle="Links and shares, newest first.">
                <Timeline items={recent} limit={8} empty="Nothing yet." />
              </SectionCard>
            </div>
          </div>
        )
      ) : null}

      {tab === "links" ? (
        <div style={{ display: "grid", gap: 16 }}>
          {links.length > 3 ? <Toolbar search={search} onSearchChange={setSearch} searchPlaceholder="Search partners…" /> : null}
          {!loaded ? <Muted>Loading partner links…</Muted> : links.length === 0 && openInvites.length === 0 ? (
            <EmptyState title="No partner links yet" icon={Handshake} description="Create a shareable invite link or connect directly with another Paperclip company. Once active, bind them to a CRM company for automatic invoice and approval routing." action={proposeButton} />
          ) : links.length > 0 ? (
            narrow ? (
              <CompactRows
                label="Partner links"
                rows={linkRows}
                title={(row) => nameOf(otherCompany(row, me))}
                meta={(row) => {
                  const b = bindingByLinkId.get(row.id);
                  const crmLabel = b ? crmCompanyNameOf(b.crm_company_id, b.crm_company_name) : null;
                  return crmLabel ? `CRM: ${crmLabel}` : `Since ${formatShortDate(row.created_at)}`;
                }}
                trailing={(row) => <StatePill {...LINK_STATE[linkState(row, me)]} />}
                onOpen={(row) => openLinkModal(row)}
                empty="No links match."
              />
            ) : (
              <DataTable
                columns={[
                  { key: "partner", header: "Partner", render: (_value, row) => {
                    const link = row as unknown as LinkRow;
                    return (
                      <button type="button" onClick={() => openLinkModal(link)} style={{ background: "none", border: 0, padding: 0, textAlign: "left", cursor: "pointer", color: "inherit" }}>
                        <CompanyName name={nameOf(otherCompany(link, me))} detail={`Since ${formatShortDate(link.created_at)}`} />
                      </button>
                    );
                  } },
                  { key: "crm", header: "Linked CRM company", render: (_value, row) => {
                    const link = row as unknown as LinkRow;
                    if (link.status !== "active") return <span style={{ fontSize: 12.5, color: tokens.muted }}>Activate link first</span>;
                    const b = bindingByLinkId.get(link.id);
                    if (!b) {
                      const skipped = inviteBindingNoteByLinkId.get(link.id);
                      return (
                        <span style={{ display: "grid", gap: 4, justifyItems: "start" }}>
                          <Button type="button" variant="secondary" disabled={busy} style={{ height: 28, fontSize: 12 }} onClick={() => openLinkModal(link)}>Bind CRM company</Button>
                          {skipped ? <span style={{ fontSize: 11.5, color: tokens.muted }}>Invite pre-binding was skipped</span> : null}
                        </span>
                      );
                    }
                    return (
                      <button type="button" onClick={() => openLinkModal(link)} style={{ background: "none", border: 0, padding: 0, textAlign: "left", cursor: "pointer", color: tokens.fg, fontSize: 13 }}>
                        <strong>{crmCompanyNameOf(b.crm_company_id, b.crm_company_name)}</strong>
                        {b.auto_mirror_invoices ? <span style={{ display: "block", fontSize: 11.5, color: tokens.muted }}>Auto-mirrors sent invoices</span> : null}
                      </button>
                    );
                  } },
                  { key: "status", header: "Status", render: (_value, row) => <StatePill {...LINK_STATE[linkState(row as unknown as LinkRow, me)]} /> },
                  { key: "id", header: "Your company", width: "170px", render: (_value, row) => {
                    const link = row as unknown as LinkRow;
                    return acceptedByMe(link, me)
                      ? <Button type="button" variant="secondary" disabled={busy} style={{ height: 30, fontSize: 12.5 }} onClick={() => openLinkModal(link)}>Manage</Button>
                      : <Button type="button" disabled={busy} style={{ height: 30, fontSize: 12.5 }} onClick={() => acceptLinkNow(link)}>Accept</Button>;
                  } },
                ]}
                rows={linkRows.map((row) => ({ ...row, partner: nameOf(otherCompany(row, me)) })) as unknown as Record<string, unknown>[]}
                emptyMessage="No links match."
              />
            )
          ) : null}

          {openInvites.length > 0 ? (
            <SectionCard title="Open invite links" icon={Handshake} subtitle="Send a link to a partner organization; accepting creates an active partner link immediately.">
              <div style={{ display: "grid", gap: 8 }}>
                {openInvites.map((inv) => {
                  const crmLabel = inv.inviter_crm_company_id ? crmCompanyNameOf(inv.inviter_crm_company_id, inv.inviter_crm_company_name) : null;
                  const expired = Boolean(inv.expires_at && Date.parse(inv.expires_at) <= Date.now());
                  return (
                    <div key={inv.id} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10, padding: "10px 12px", borderRadius: 8, border: `1px solid ${tokens.border}` }}>
                      <div style={{ display: "grid", gap: 2, minWidth: 0 }}>
                        <strong style={{ fontSize: 13 }}>{inv.invitee_label || "Partner invite link"}</strong>
                        <span style={{ fontSize: 12, color: tokens.muted }}>
                          {expired ? "Expired" : "Expires"} {formatShortDate(inv.expires_at)}
                          {crmLabel ? ` · Pre-bound CRM: ${crmLabel}` : ""}
                        </span>
                      </div>
                      <span style={{ display: "inline-flex", gap: 8 }}>
                        <Button type="button" variant="secondary" style={{ height: 30, fontSize: 12.5 }} onClick={() => copyText(fullInviteUrl(inv.token), "Invite link copied to clipboard.")}>Copy link</Button>
                        <Button type="button" variant="secondary" disabled={busy} style={{ height: 30, fontSize: 12.5 }} onClick={() => void run(() => revokeInviteAction({ inviteId: inv.id }), "Invite link revoked.")}>Revoke</Button>
                      </span>
                    </div>
                  );
                })}
              </div>
            </SectionCard>
          ) : null}
        </div>
      ) : null}

      {tab === "grants" ? (
        <div style={{ display: "grid", gap: 12 }}>
          {grants.length > 3 ? <Toolbar search={search} onSearchChange={setSearch} searchPlaceholder="Search shared records…" /> : null}
          {!loaded ? <Muted>Loading shared records…</Muted> : grants.length === 0 ? (
            <EmptyState
              title="Nothing shared yet"
              icon={KeyRound}
              description={summary.activeLinks
                ? "An agent proposes a record to share with a partner. It shows up here for your yes; only then does the partner see it."
                : "Link with a partner first. Then an agent can propose records to share, and you say yes here."}
              action={summary.activeLinks ? undefined : <a {...tabLink("links")} style={{ fontSize: 13, fontWeight: 600, color: tokens.primary }}>Go to partner links</a>}
            />
          ) : narrow ? (
            <CompactRows
              label="Shared records"
              rows={grantRows}
              title={(row) => labelOf(row)?.text ?? "Loading…"}
              meta={(row) => `${row.source_company_id === me ? "With" : "From"} ${nameOf(row.source_company_id === me ? row.grantee_company_id : row.source_company_id)} · ${formatShortDate(row.created_at)}`}
              trailing={(row) => <StatePill {...grantState(row, me)} />}
              onOpen={(row) => setOpen({ kind: "grant", id: row.id })}
              empty="No shared records match."
            />
          ) : (
            <DataTable
              columns={[
                { key: "what", header: "What is shared", render: (_value, row) => recordCell(row as unknown as GrantRow) },
                { key: "partner", header: "Partner", render: (_value, row) => {
                  const grant = row as unknown as GrantRow;
                  const ours = grant.source_company_id === me;
                  return <span style={{ overflowWrap: "anywhere" }}>{ours ? `Shared with ${nameOf(grant.grantee_company_id)}` : `Shared by ${nameOf(grant.source_company_id)}`}</span>;
                } },
                { key: "since", header: "Since", width: "90px" },
                { key: "status", header: "Status", render: (_value, row) => <StatePill {...grantState(row as unknown as GrantRow, me)} /> },
                {
                  key: "id",
                  header: "",
                  width: "130px",
                  render: (_value, row) => {
                    const grant = row as unknown as GrantRow;
                    if (grant.source_company_id !== me) return null;
                    if (grant.status === "proposed") return <Button type="button" disabled={busy} style={{ height: 30, fontSize: 12.5 }} onClick={() => acceptGrantNow(grant)}>Accept</Button>;
                    if (grant.status === "active") return <Button type="button" variant="secondary" disabled={busy} style={{ height: 30, fontSize: 12.5 }} onClick={() => revokeGrantNow(grant)}>Stop sharing</Button>;
                    return null;
                  },
                },
              ]}
              rows={grantRows.map((row) => ({ ...row, since: formatShortDate(row.created_at) })) as unknown as Record<string, unknown>[]}
              emptyMessage="No shared records match."
            />
          )}
        </div>
      ) : null}

      {tab === "handoffs" ? (
        <div style={{ display: "grid", gap: 12 }}>
          {handoffs.length > 3 ? <Toolbar search={search} onSearchChange={setSearch} searchPlaceholder="Search work handoffs…" /> : null}
          {!loaded ? <Muted>Loading work handoffs…</Muted> : handoffs.length === 0 ? (
            <EmptyState
              title="No work handoffs yet"
              icon={Briefcase}
              description={activeLinksList.length
                ? "Request specialist work from a linked partner company, or accept incoming work from a partner to create a linked task here."
                : "Link with a partner first. Once a link is active, you or your agents can hand off tasks across companies."}
              action={activeLinksList.length ? proposeHandoffButton : <a {...tabLink("links")} style={{ fontSize: 13, fontWeight: 600, color: tokens.primary }}>Go to partner links</a>}
            />
          ) : narrow ? (
            <CompactRows
              label="Work handoffs"
              rows={handoffRows}
              title={(row) => row.title}
              meta={(row) => `${row.requester_company_id === me ? "To" : "From"} ${nameOf(row.requester_company_id === me ? row.provider_company_id : row.requester_company_id)} · ${formatShortDate(row.created_at)}`}
              trailing={(row) => <StatePill {...handoffState(row, me)} />}
              onOpen={(row) => { setAcceptProjectId(""); setAcceptAgentId(""); setUpdateText(""); setOpen({ kind: "handoff", id: row.id }); }}
              empty="No work handoffs match."
            />
          ) : (
            <DataTable
              columns={[
                { key: "title", header: "Work item", render: (_value, row) => {
                  const h = row as unknown as HandoffRow;
                  const ownIssueId = h.provider_company_id === me ? h.target_issue_id : h.source_issue_id;
                  return (
                    <span style={{ display: "grid", gap: 2, minWidth: 0 }}>
                      <button type="button" onClick={() => { setAcceptProjectId(""); setAcceptAgentId(""); setUpdateText(""); setOpen({ kind: "handoff", id: h.id }); }}
                        style={{ background: "none", border: 0, padding: 0, textAlign: "left", cursor: "pointer", color: tokens.fg, fontWeight: 600, fontSize: 13 }}>
                        {h.title}
                      </button>
                      {ownIssueId ? (
                        <a {...hostNavigation.linkProps(`/issues/${ownIssueId}`)} style={{ fontSize: 12, color: tokens.primary, textDecoration: "underline", textUnderlineOffset: 2 }}>Open linked task</a>
                      ) : null}
                    </span>
                  );
                } },
                { key: "partner", header: "Partner", render: (_value, row) => {
                  const h = row as unknown as HandoffRow;
                  const outgoing = h.requester_company_id === me;
                  return <span>{outgoing ? `Requested from ${nameOf(h.provider_company_id)}` : `Requested by ${nameOf(h.requester_company_id)}`}</span>;
                } },
                { key: "priority", header: "Priority", width: "90px" },
                { key: "status", header: "Status", render: (_value, row) => <StatePill {...handoffState(row as unknown as HandoffRow, me)} /> },
                {
                  key: "id",
                  header: "",
                  width: "150px",
                  render: (_value, row) => {
                    const h = row as unknown as HandoffRow;
                    if (h.status === "proposed" && h.provider_company_id === me) {
                      return <Button type="button" disabled={busy} style={{ height: 30, fontSize: 12.5 }} onClick={() => { setAcceptProjectId(""); setAcceptAgentId(""); setOpen({ kind: "handoff", id: h.id }); }}>Review & accept</Button>;
                    }
                    return <Button type="button" variant="secondary" disabled={busy} style={{ height: 30, fontSize: 12.5 }} onClick={() => { setUpdateText(""); setOpen({ kind: "handoff", id: h.id }); }}>Details</Button>;
                  },
                },
              ]}
              rows={handoffRows as unknown as Record<string, unknown>[]}
              emptyMessage="No work handoffs match."
            />
          )}
        </div>
      ) : null}

      <Modal
        open={Boolean(openLink)}
        title={openLink ? `Link with ${nameOf(otherCompany(openLink, me))}` : "Partner link"}
        onClose={() => setOpen(null)}
        footer={openLink ? (
          <>
            <Button type="button" variant="secondary" onClick={() => setOpen(null)}>Close</Button>
            {openLink.status === "active" && bindingByLinkId.has(openLink.id) ? (
              <Button type="button" variant="secondary" disabled={busy} onClick={() => void run(() => unbindCrmCompanyAction({ linkId: openLink.id }), "CRM company unbound from partner link.")}>Unbind CRM</Button>
            ) : null}
            {openLink.status === "active" && bindCrmId.trim() ? (
              <Button type="button" disabled={busy} onClick={() => void run(() => bindCrmCompanyAction({
                linkId: openLink.id,
                crmCompanyId: bindCrmId.trim(),
                crmCompanyName: crmCompanies.find((c) => c.id === bindCrmId.trim())?.name,
                autoMirrorInvoices: bindAutoMirror,
              }), "Saved CRM company binding for this partner.")}>Save CRM link</Button>
            ) : null}
            {!acceptedByMe(openLink, me) ? <Button type="button" disabled={busy} onClick={() => acceptLinkNow(openLink)}>Accept</Button> : null}
          </>
        ) : undefined}
      >
        {openLink ? (
          <div style={{ display: "grid", gap: 14 }}>
            <Facts
              rows={[
                ["Status", <StatePill key="s" {...LINK_STATE[linkState(openLink, me)]} />],
                [nameOf(me), acceptedByMe(openLink, me) ? "Accepted" : "Not yet"],
                [nameOf(otherCompany(openLink, me)), (openLink.company_a_id === me ? openLink.accepted_b : openLink.accepted_a) ? "Accepted" : "Not yet"],
                ["Proposed", formatDate(openLink.created_at)],
              ]}
            />
            {openLink.status === "active" ? (
              <div style={{ display: "grid", gap: 10, paddingTop: 10, borderTop: `1px solid ${tokens.border}` }}>
                {!bindingByLinkId.has(openLink.id) && inviteBindingNoteByLinkId.get(openLink.id) ? (
                  <Muted>{inviteBindingNoteByLinkId.get(openLink.id)}. Choose the CRM company for this partner below.</Muted>
                ) : null}
                <Field label="Linked CRM company in your workspace">
                  {crmCompanies.length > 0 ? (
                    <Select value={bindCrmId} onChange={(e) => setBindCrmId(e.target.value)}>
                      <option value="">Not bound to a CRM company</option>
                      {crmCompanies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </Select>
                  ) : (
                    <Input value={bindCrmId} onChange={(e) => setBindCrmId(e.target.value)} placeholder="CRM company ID" />
                  )}
                </Field>
                <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, cursor: "pointer" }}>
                  <input type="checkbox" checked={bindAutoMirror} onChange={(e) => setBindAutoMirror(e.target.checked)} />
                  <span>Auto-mirror invoices sent to this CRM company as received bills in the partner workspace</span>
                </label>
              </div>
            ) : null}
          </div>
        ) : null}
      </Modal>

      <Modal
        open={inviting}
        title="Invite a partner organization"
        description="Generate a single-use invite link. When the partner accepts it from their workspace, the partner link becomes active immediately."
        onClose={() => setInviting(false)}
        footer={createdInviteUrl ? (
          <>
            <Button type="button" variant="secondary" onClick={() => setInviting(false)}>Done</Button>
            <Button type="button" onClick={() => copyText(createdInviteUrl, "Invite link copied to clipboard.")}>Copy invite link</Button>
          </>
        ) : (
          <>
            <Button type="button" variant="secondary" onClick={() => setInviting(false)}>Cancel</Button>
            <Button type="button" disabled={busy} onClick={() => void (async () => {
              setMessage("");
              setBusy(true);
              try {
                const res = (await createInviteAction({
                  ...(inviteLabel.trim() ? { inviteeLabel: inviteLabel.trim() } : {}),
                  ...(inviteCrmId.trim() ? {
                    crmCompanyId: inviteCrmId.trim(),
                    crmCompanyName: crmCompanies.find((c) => c.id === inviteCrmId.trim())?.name,
                  } : {}),
                  autoMirrorInvoices: inviteAutoMirror,
                })) as { token: string };
                const url = fullInviteUrl(res.token);
                setCreatedInviteUrl(url);
                await refresh();
              } catch (err) {
                setMessage(errorText(err));
              } finally {
                setBusy(false);
              }
            })()}>Create invite link</Button>
          </>
        )}
      >
        {createdInviteUrl ? (
          <div style={{ display: "grid", gap: 10 }}>
            <Field label="Share this link with your partner">
              <Input value={createdInviteUrl} readOnly onFocus={(e) => e.currentTarget.select()} />
            </Field>
            <Muted>They open the link while signed into their Paperclip organization and click Accept. Expires in 14 days.</Muted>
          </div>
        ) : (
          <div style={{ display: "grid", gap: 12 }}>
            <Field label="Who is this invite for? (optional label)">
              <Input value={inviteLabel} onChange={(e) => setInviteLabel(e.target.value)} placeholder="e.g. Partners in Books" />
            </Field>
            <Field label="Link to a CRM company automatically once accepted (optional)">
              {crmCompanies.length > 0 ? (
                <Select value={inviteCrmId} onChange={(e) => setInviteCrmId(e.target.value)}>
                  <option value="">Don't bind a CRM company yet</option>
                  {crmCompanies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </Select>
              ) : (
                <Input value={inviteCrmId} onChange={(e) => setInviteCrmId(e.target.value)} placeholder="Optional CRM company ID" />
              )}
            </Field>
            {inviteCrmId ? (
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, cursor: "pointer" }}>
                <input type="checkbox" checked={inviteAutoMirror} onChange={(e) => setInviteAutoMirror(e.target.checked)} />
                <span>Auto-mirror sent invoices to this CRM company as received bills</span>
              </label>
            ) : null}
          </div>
        )}
      </Modal>

      <Modal
        open={Boolean(incomingToken)}
        title="Partner organization invite"
        description={incomingPreview?.selfInvite ? `This invite link was created by ${incomingPreview.inviterCompanyName}.` : incomingPreview ? `${incomingPreview.inviterCompanyName} invited ${nameOf(me)} to connect as a partner organization.` : "Checking partner invite…"}
        onClose={() => { setIncomingToken(null); hostNavigation.navigate("/partners?tab=links"); }}
        footer={(
          <>
            <Button type="button" variant="secondary" onClick={() => { setIncomingToken(null); hostNavigation.navigate("/partners?tab=links"); }}>Cancel</Button>
            {incomingPreview && incomingPreview.status === "open" && !incomingPreview.expired && !incomingPreview.selfInvite ? (
              <Button type="button" disabled={busy} onClick={() => void run(async () => {
                if (!incomingToken) return;
                return acceptInviteAction({
                  token: incomingToken,
                  ...(incomingCrmId.trim() ? {
                    crmCompanyId: incomingCrmId.trim(),
                    crmCompanyName: crmCompanies.find((c) => c.id === incomingCrmId.trim())?.name,
                    autoMirrorInvoices: incomingAutoMirror,
                  } : {}),
                }).then((result) => {
                  setIncomingToken(null);
                  hostNavigation.navigate("/partners?tab=links");
                  return result;
                });
              }, (result) => {
                const warning = (result as { acceptorBindingWarning?: string | null } | undefined)?.acceptorBindingWarning;
                const connected = `Connected with ${incomingPreview.inviterCompanyName}. Partner link is now active.`;
                return warning ? `${connected} The CRM company was not linked (${warning}); bind it from the link.` : connected;
              })}>Accept partner invite</Button>
            ) : null}
          </>
        )}
      >
        {incomingPreviewError ? (
          <Muted>{incomingPreviewError}</Muted>
        ) : !incomingPreview ? (
          <Muted>Loading invite details…</Muted>
        ) : incomingPreview.selfInvite ? (
          <Muted>You are currently viewing the organization that created this invite. Switch to the partner organization and open this link there.</Muted>
        ) : incomingPreview.status !== "open" ? (
          <Muted>This invite is already {incomingPreview.status}.</Muted>
        ) : incomingPreview.expired ? (
          <Muted>This invite link has expired. Ask {incomingPreview.inviterCompanyName} for a new one.</Muted>
        ) : (
          <div style={{ display: "grid", gap: 12 }}>
            <Facts
              rows={[
                ["Inviting organization", incomingPreview.inviterCompanyPrefix ? `${incomingPreview.inviterCompanyName} (${incomingPreview.inviterCompanyPrefix})` : incomingPreview.inviterCompanyName],
                ["Your workspace", nameOf(me)],
                ...(incomingPreview.inviteeLabel ? [["Note", incomingPreview.inviteeLabel] as [string, ReactNode]] : []),
                ["Expires", formatDate(incomingPreview.expiresAt)],
              ]}
            />
            <Field label={`Bind ${incomingPreview.inviterCompanyName} to a CRM company in your workspace (optional)`}>
              {crmCompanies.length > 0 ? (
                <Select value={incomingCrmId} onChange={(e) => setIncomingCrmId(e.target.value)}>
                  <option value="">Bind later</option>
                  {crmCompanies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </Select>
              ) : (
                <Input value={incomingCrmId} onChange={(e) => setIncomingCrmId(e.target.value)} placeholder="Optional CRM company ID" />
              )}
            </Field>
            {incomingCrmId ? (
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, cursor: "pointer" }}>
                <input type="checkbox" checked={incomingAutoMirror} onChange={(e) => setIncomingAutoMirror(e.target.checked)} />
                <span>Auto-mirror invoices sent to this CRM company as received bills</span>
              </label>
            ) : null}
          </div>
        )}
      </Modal>

      <Modal
        open={Boolean(openGrant)}
        title={openGrant ? labelOf(openGrant)?.text ?? "Shared record" : "Shared record"}
        onClose={() => setOpen(null)}
        footer={openGrant ? (
          <>
            <Button type="button" variant="secondary" onClick={() => setOpen(null)}>Close</Button>
            {openGrant.source_company_id === me && openGrant.status === "active" ? <Button type="button" variant="secondary" disabled={busy} onClick={() => revokeGrantNow(openGrant)}>Stop sharing</Button> : null}
            {openGrant.source_company_id === me && openGrant.status === "proposed" ? <Button type="button" disabled={busy} onClick={() => acceptGrantNow(openGrant)}>Accept</Button> : null}
          </>
        ) : undefined}
      >
        {openGrant ? (
          <>
            <Facts
              rows={[
                ["What", recordCell(openGrant)],
                [openGrant.source_company_id === me ? "Shared with" : "Shared by", nameOf(openGrant.source_company_id === me ? openGrant.grantee_company_id : openGrant.source_company_id)],
                ["Status", <StatePill key="s" {...grantState(openGrant, me)} />],
                ["Since", formatDate(openGrant.created_at)],
              ]}
            />
            {openGrant.status === "proposed" && openGrant.source_company_id === me ? (
              <p style={{ margin: 0, fontSize: 12.5, color: tokens.muted, lineHeight: 1.45 }}>The partner sees this record only after you accept. Nothing is copied.</p>
            ) : null}
          </>
        ) : null}
      </Modal>

      <Modal open={Boolean(openHandoff)} title={openHandoff?.title ?? "Work handoff"} onClose={() => setOpen(null)} footer={openHandoff ? (
        <>
          <Button type="button" variant="secondary" onClick={() => setOpen(null)}>Close</Button>
          {(openHandoff.status === "proposed" || openHandoff.status === "active") ? (
            <Button type="button" variant="secondary" disabled={busy} onClick={() => {
              if (!window.confirm(`Cancel work handoff "${openHandoff.title}"?`)) return;
              void run(() => cancelHandoffAction({ handoffId: openHandoff.id }), "Work handoff cancelled.");
            }}>Cancel handoff</Button>
          ) : null}
          {openHandoff.status === "proposed" && openHandoff.provider_company_id === me ? (
            <Button type="button" disabled={busy} onClick={() => void run(async () => {
              await acceptHandoffAction({
                handoffId: openHandoff.id,
                ...(acceptProjectId ? { targetProjectId: acceptProjectId } : {}),
                ...(acceptAgentId ? { targetAssigneeAgentId: acceptAgentId } : {}),
              });
              setAcceptProjectId("");
              setAcceptAgentId("");
            }, "Accepted. Linked task created in this workspace.")}>Accept & create task</Button>
          ) : null}
          {openHandoff.status === "active" ? (
            <Button type="button" disabled={busy || !updateText.trim()} onClick={() => void run(async () => {
              await postHandoffUpdateAction({ handoffId: openHandoff.id, message: updateText.trim() });
              setUpdateText("");
            }, "Update relayed to partner task.")}>Send update</Button>
          ) : null}
        </>
      ) : undefined}>
        {openHandoff ? (
          <div style={{ display: "grid", gap: 12 }}>
            <Facts
              rows={[
                ["Direction", openHandoff.requester_company_id === me ? `Outgoing → ${nameOf(openHandoff.provider_company_id)}` : `Incoming ← ${nameOf(openHandoff.requester_company_id)}`],
                ["Status", <StatePill key="hs" {...handoffState(openHandoff, me)} />],
                ["Priority", openHandoff.priority],
                ["Created", formatDate(openHandoff.created_at)],
                ...(openHandoff.provider_company_id === me && openHandoff.target_issue_id
                  ? [["Task", <a key="ti" {...hostNavigation.linkProps(`/issues/${openHandoff.target_issue_id}`)} style={{ color: tokens.primary, textDecoration: "underline" }}>Open task</a>] as [string, ReactNode]]
                  : []),
                ...(openHandoff.requester_company_id === me && openHandoff.source_issue_id
                  ? [["Origin task", <a key="si" {...hostNavigation.linkProps(`/issues/${openHandoff.source_issue_id}`)} style={{ color: tokens.primary, textDecoration: "underline" }}>Open origin task</a>] as [string, ReactNode]]
                  : []),
              ]}
            />
            {openHandoff.description ? (
              <div style={{ padding: 10, borderRadius: 8, background: tokens.secondary, fontSize: 13, whiteSpace: "pre-wrap", lineHeight: 1.45 }}>
                {openHandoff.description}
              </div>
            ) : null}
            {openHandoff.status === "proposed" && openHandoff.provider_company_id === me ? (
              <>
                <Field label="Target project (optional)">
                  <Select value={acceptProjectId} onChange={(e) => setAcceptProjectId(e.target.value)}>
                    <option value="">No project (assign later)</option>
                    {myProjects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </Select>
                </Field>
                <Field label="Assign to agent (optional)">
                  <Select value={acceptAgentId} onChange={(e) => setAcceptAgentId(e.target.value)}>
                    <option value="">Unassigned (triage manually)</option>
                    {myAgents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </Select>
                </Field>
              </>
            ) : null}
            {openHandoff.status === "active" ? (
              <Field label="Relay an update or deliverable link to the partner">
                <textarea
                  value={updateText}
                  onChange={(e) => setUpdateText(e.target.value)}
                  rows={3}
                  placeholder="Share deliverable links, answers, or status notes…"
                  style={{ width: "100%", padding: 8, borderRadius: 6, border: `1px solid ${tokens.border}`, background: tokens.card, color: tokens.fg, fontSize: 13, fontFamily: "inherit", resize: "vertical" }}
                />
              </Field>
            ) : null}
          </div>
        ) : null}
      </Modal>

      <Modal open={creatingHandoff} title="Hand off work to a partner" description="Proposes a cross-company task on an active partner link. Once the partner accepts, a linked task is created in their workspace and status syncs back." onClose={() => setCreatingHandoff(false)} footer={(
        <>
          <Button type="button" variant="secondary" onClick={() => setCreatingHandoff(false)}>Cancel</Button>
          <Button type="button" disabled={busy} onClick={() => void run(async () => {
            const link = activeLinksList.find((l) => l.id === handoffLinkId);
            if (!link) throw new Error("Choose an active partner link first.");
            const providerCompanyId = otherCompany(link, me);
            if (!providerCompanyId) throw new Error("Could not resolve partner company.");
            await proposeHandoffAction({
              linkId: link.id,
              providerCompanyId,
              title: handoffTitle,
              description: handoffDesc,
              priority: handoffPriority,
              ...(handoffSourceIssueId.trim() ? { sourceIssueId: handoffSourceIssueId.trim() } : {}),
            });
            setHandoffTitle("");
            setHandoffDesc("");
            setHandoffPriority("medium");
            setHandoffSourceIssueId("");
            setCreatingHandoff(false);
          }, "Work handoff proposed. Waiting for the partner company to accept.")}>Propose handoff</Button>
        </>
      )}>
        <Field label="Active partner link">
          <Select value={handoffLinkId} onChange={(e) => setHandoffLinkId(e.target.value)}>
            <option value="">Choose a linked partner…</option>
            {activeLinksList.map((l) => <option key={l.id} value={l.id}>{nameOf(otherCompany(l, me))}</option>)}
          </Select>
        </Field>
        <Field label="Task title">
          <Input value={handoffTitle} onChange={(e) => setHandoffTitle(e.target.value)} placeholder="e.g. Build Velox paywall onboarding animation" />
        </Field>
        <Field label="Priority">
          <Select value={handoffPriority} onChange={(e) => setHandoffPriority(e.target.value)}>
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
            <option value="critical">Critical</option>
          </Select>
        </Field>
        <Field label="Self-contained brief (context, repo/Drive links, definition of done)">
          <textarea
            value={handoffDesc}
            onChange={(e) => setHandoffDesc(e.target.value)}
            rows={4}
            placeholder="Describe what needs to be delivered, where assets/code live, and what done looks like…"
            style={{ width: "100%", padding: 8, borderRadius: 6, border: `1px solid ${tokens.border}`, background: tokens.card, color: tokens.fg, fontSize: 13, fontFamily: "inherit", resize: "vertical" }}
          />
        </Field>
        <Field label="Origin task ID in this company (optional — status updates sync back to it)">
          <Input value={handoffSourceIssueId} onChange={(e) => setHandoffSourceIssueId(e.target.value)} placeholder="Optional issue UUID" />
        </Field>
      </Modal>

      <Modal open={creating} title="Propose partner link" description="The link becomes active once both companies accept it." onClose={() => setCreating(false)} footer={(
        <>
          <Button type="button" variant="secondary" onClick={() => setCreating(false)}>Cancel</Button>
          <Button type="button" disabled={busy} onClick={() => void run(async () => {
            if (!otherCompanyId) throw new Error("Choose the partner company first.");
            await proposeLink({ otherCompanyId });
            setOtherCompanyId("");
            setPickOther("");
          }, "Link proposed. It becomes active once the partner accepts it.")}>Propose</Button>
        </>
      )}>
        <Field label="Partner company">
          <Select
            value={pickOther}
            onChange={(event) => {
              setPickOther(event.target.value);
              setOtherCompanyId(event.target.value === OTHER_ID ? "" : event.target.value);
            }}
          >
            <option value="">Choose a company…</option>
            {companies.filter((c) => c.id !== me).map((c) => <option key={c.id} value={c.id}>{c.name}{c.prefix ? ` (${c.prefix})` : ""}</option>)}
            <option value={OTHER_ID}>A company I can't see here</option>
          </Select>
        </Field>
        {pickOther === OTHER_ID ? (
          <Field label="The partner's Paperclip company id (ask them for it)">
            <Input value={otherCompanyId} onChange={(event) => setOtherCompanyId(event.target.value)} required placeholder="From their Paperclip company settings" />
          </Field>
        ) : null}
      </Modal>
    </Page>
  );
}

function StatePill({ label, tone }: { label: string; tone: ToneInput }) {
  return <Pill tone={tone} dot>{label}</Pill>;
}

function Muted({ children }: { children: ReactNode }) {
  return <p style={{ margin: 0, fontSize: 13, color: tokens.muted, lineHeight: 1.45 }}>{children}</p>;
}

function CompanyName({ name, detail }: { name: string; detail?: string }) {
  return (
    <span style={{ display: "inline-flex", gap: 8, alignItems: "flex-start", minWidth: 0 }}>
      <Building2 size={14} color={tokens.muted} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
      <span style={{ display: "grid", gap: 1, minWidth: 0 }}>
        <strong style={{ fontWeight: 600, overflowWrap: "anywhere" }}>{name}</strong>
        {detail ? <span style={{ fontSize: 12, color: tokens.muted }}>{detail}</span> : null}
      </span>
    </span>
  );
}

/** "Northwind (company)" linking to the CRM; an unknown record keeps its id behind Details. */
function RecordName({ label, id, linkFor }: { label: RecordLabel; id: string; linkFor: (href: string) => Record<string, unknown> }) {
  if (!label.found) {
    return (
      <span style={{ display: "grid", gap: 2, minWidth: 0 }}>
        <span>{label.text}</span>
        <details style={{ fontSize: 12, color: tokens.muted }}>
          <summary style={{ cursor: "pointer" }}>Details</summary>
          <span style={{ overflowWrap: "anywhere" }}>The {label.where} could not name this {label.kindWord} (id {id}). It may have been deleted, or it is not visible to you.</span>
        </details>
      </span>
    );
  }
  return (
    <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
      {label.href ? <a {...linkFor(label.href)} title={`Open in the ${label.where}`} style={{ color: tokens.primary, fontWeight: 600, textDecoration: "underline", textUnderlineOffset: 3, textDecorationColor: tokens.border }}>{label.name}</a> : <strong>{label.name}</strong>}
      <span style={{ color: tokens.muted }}> ({label.kindWord})</span>
    </span>
  );
}

function Facts({ rows }: { rows: Array<[string, ReactNode]> }) {
  return (
    <dl style={{ margin: 0, display: "grid", gridTemplateColumns: "minmax(90px, auto) minmax(0, 1fr)", gap: "8px 14px", fontSize: 13 }}>
      {rows.map(([term, value]) => (
        <div key={term} style={{ display: "contents" }}>
          <dt style={{ color: tokens.muted }}>{term}</dt>
          <dd style={{ margin: 0, minWidth: 0, overflowWrap: "anywhere" }}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

async function publishShare(result: ShareResult, companyId: string): Promise<void> {
  const share = result.share;
  const path = share.plugin === "crm" ? "/api/plugins/partnersinbiz.crm/api/grants" : "/api/plugins/partnersinbiz.billing/api/grants";
  const body = share.plugin === "crm"
    ? { companyId, recordType: share.recordType, recordId: share.recordId, granteeCompanyId: share.granteeCompanyId }
    : { companyId, invoiceId: share.invoiceId, granteeCompanyId: share.granteeCompanyId };
  const response = await fetch(path, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as unknown;
    // A refusal from the CRM's or Billing's access guard (a 403) says why in `message`.
    const reason = isRefusal(payload) ? payload.message : (payload as { error?: string } | null)?.error;
    throw new Error(reason ?? "The share was accepted here, but the partner cannot see the record yet. Try Accept again.");
  }
}

export function PartnersSidebar(props: PluginSidebarProps) {
  // Nothing while the access check loads, so the entry does not flash for a person without access.
  const access = useAccess(useAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="sidebar">
      <PartnersSidebarEntry {...props} />
    </AccessGate>
  );
}

function PartnersSidebarEntry({ context }: PluginSidebarProps) {
  // Hidden when the company switched Partners off in Setup; shown while loading.
  const enabled = useModuleEnabled(context.companyId, PLUGIN_ID);
  // The Cockpit's Clients / Marketing / Finance group shows this page instead (pib-plugin-ui NAV_GROUPS).
  const grouped = useGroupedNav("partnersinbiz.partners", context.companyId);
  if (enabled === false || grouped !== false) return null;
  return (
    <SidebarNavLink to="/partners" label="Partners" icon={(
      <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
        <circle cx="9" cy="7" r="4" />
        <path d="M22 11h-6" />
        <path d="M19 8v6" />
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
