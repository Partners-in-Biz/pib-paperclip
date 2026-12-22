/**
 * The campaign detail view (in a side sheet): exactly what goes out, to whom
 * and when, so a person can check a campaign before approving it. No host
 * hooks; the page passes the data, the actions and `linkFor`.
 */
import { useState, type ReactNode } from "react";
import { Button, ChartColumn, CircleAlert, Clock, LayoutDashboard, Mail, Pill, Send, Tabs, TextArea, Users, formatDate, formatShortDate, tokens, tone } from "@partnersinbiz/pib-plugin-ui";
import { approvalState, bodyPreview, modeChoices, modeOf, modeTitle, needsNewLaunchApproval, DELIVERY_DETAIL, deliveryKey, deliveryLabel, orderedSteps, showApprovalBar, type NextSend } from "../detail.js";
import { ApprovalBar, type ApproveInput } from "./approval-bar.js";
import { StatusPill } from "./overview.js";
import { AddPeople, ClientListMembers, NewPeoplePanel, type AddPeopleApi, type NewPerson } from "./add-people.js";
import { PeopleTab, type AudiencePerson, type LeftOutRow } from "./people.js";
import { reasonCountsLine, type ReasonCounts } from "../left-out.js";
import type { CampaignChange } from "../db.js";
import { LeadsTab, type LeadsApi } from "./leads.js";
import { ResultsTab, type ResultsPayload, type ResultsRange } from "./results.js";
import { LiveChanges, type LiveChangesActions } from "./live-changes.js";
import type { CampaignState } from "../attention.js";
import type { CampaignResults, PersonView, ReplyView } from "../people.js";

export type DetailTab = "summary" | "people" | "leads" | "emails" | "results";

export interface DetailStep {
  position: number; delayDays: number; subject: string; body: string; htmlBody?: string | null; variant?: "a" | "b"; channel?: "email" | "sms" | "whatsapp";
  /** A B version added while the campaign ran: from when it reaches new people, and when it was undone. */
  liveFrom?: string | null;
  retiredAt?: string | null;
}

export interface PreflightFindingView { level: "error" | "warning"; code: string; message: string; fix?: string }

export interface CampaignDetailData {
  campaign: {
    id: string;
    name: string;
    description: string;
    status: string;
    /** The Prospecting ICP this campaign targets (a cold campaign). */
    icpId?: string | null;
    /** When a person approved this ICP campaign's tranche (W1-21); the Leads tab then offers Add to the CRM (W1-22). */
    trancheApprovedAt?: string | null;
    /** What its current approval approves (S5-07): the leads or the launch. Null for an ordinary campaign. */
    approvalKind?: "tranche" | "launch" | null;
    /** Off, Safe or Auto (`full`): what an agent may do here. Absent from an older worker (Safe). */
    autopilotMode?: "off" | "safe" | "full";
    delivery?: "issue" | "email" | "auto";
    audienceTags: string[];
    audienceMode?: "tags" | "client_contacts" | "client_contact" | "client_list";
    client?: { kind: "company" | "contact"; id: string; name: string | null } | null;
    startAt?: string | null;
    launchedAt?: string | null;
    launchError?: string | null;
    approvalIssueId: string | null;
    approvalStatus: string | null;
    winnerVariant?: "a" | "b" | null;
    /** Its client is one of our own brands: no client's written yes is needed. */
    ownBrand?: boolean;
    /** The client's written yes, once recorded by Approve on a client campaign. */
    clientYes?: { ref: string; by: string | null; at: string | null } | null;
    steps: DetailStep[];
    stats: { enrolled: number; running: number; done: number };
  };
  approval: { issueId: string; identifier: string | null; status: string; withPerson: boolean; withAgent: boolean } | null;
  /** Who it goes out as, from the checks that run before approval. */
  sender?: { sentAs: string | null; channels: Array<{ channel: string; sentFrom: string | null; ready: boolean; note: string | null }> } | null;
  preflight?: { errors: PreflightFindingView[]; warnings: PreflightFindingView[] } | null;
  audience: {
    matching: number;
    willGet: number;
    /** Null when a read failed (unknown, never 0). */
    leftOut: number | null;
    notReachable?: number | null;
    /** Left out as clients (cold campaign, W1-23). */
    clientExcluded?: number | null;
    /** Left out, per reason (W1-07). Null when unknown. */
    reasons?: ReasonCounts | null;
    gate?: "off" | "warn" | "enforce" | null;
    /** `warn`: who the gate would leave out, per reason; they still get it. Null when unknown. */
    gateWarnings?: ReasonCounts | null;
    /** An icp campaign whose rules could not be read: nobody gets it, counts unknown (S6). */
    rulesUnreadable?: boolean;
    sample: string[];
    /** For the approval bar: first names of the first few, current clients among them (own campaign), and the hash Approve sends. */
    firstNames?: string[];
    customers?: number | null;
    /** True when the current clients were counted and the CRM read failed: shown as unknown. */
    customersUnknown?: boolean;
    hash?: string;
  } | null;
  enrolled: {
    total: number;
    running: number;
    done: number;
    stopped: number;
    sample: Array<{ name: string | null; status: string; stepPosition: number; nextDueAt: string | null; waiting: boolean }>;
  };
  next: NextSend;
  /** Where it stands in plain words (the same state the list shows). Absent from an older worker. */
  state?: CampaignState | null;
  /** Everyone enrolled, with where each person stands. Null when it could not be read. */
  people?: PersonView[] | null;
  /** More people are enrolled than `people` holds. */
  peopleCapped?: boolean;
  /** Before launch: who would get it. */
  audiencePeople?: AudiencePerson[] | null;
  /** Before launch: who the audience leaves out, each with the reason (W1-07). */
  leftOutPeople?: LeftOutRow[] | null;
  /** A launched campaign: people who match the audience now and are not in it (the first 200, and how many in all). */
  newPeople?: NewPerson[] | null;
  newPeopleCount?: number | null;
  results?: CampaignResults | null;
  /** The latest replies with their text. Null when they could not be read. */
  replies?: ReplyView[] | null;
  /** The latest change rows, newest first: open proposals and B versions added while running. Null when not read. */
  changes?: CampaignChange[] | null;
  /** Where a person may move this draft: our own work or one of our own brands (`client` null is our own). Empty when it cannot move. */
  moveTargets?: Array<{ client: string | null; name: string }>;
  /** A cold draft's UK legitimate-interest assessment (S5-13); only the company owner writes it. Null otherwise. */
  liAssessment?: { text: string; canWrite: boolean } | null;
  /** The Leads tab is on for this company (default off) and this campaign has an ICP (W1-20). */
  leadsTab?: boolean;
}

export interface DetailActions extends Omit<LiveChangesActions, "busy"> {
  busy: boolean;
  /** The Leads tab's calls into Prospecting. Absent: the tab is not shown. */
  leads?: LeadsApi;
  onRequestApproval: () => void;
  onLaunch: () => void;
  onAddStep: () => void;
  onPause: () => void;
  /** A person changes the mode (Off or Safe; Auto is not chosen yet). */
  onSetMode?: (mode: "off" | "safe" | "full") => void;
  onResume: () => void;
  onEnrollNew: () => void;
  onComplete: () => void;
  onAb: () => void;
  onApprove: (input: ApproveInput) => void;
  onSendBack: (note: string) => void;
  /** The company owner saves the UK legitimate-interest assessment, which approves the text. */
  onSaveAssessment?: (text: string) => void;
  /** Move a draft to our own work (null) or to one of our own brands (`company:<id>`). */
  onMove?: (client: string | null) => void;
  /** Reads the Results numbers for a date range. */
  onResults?: (range: ResultsRange) => Promise<ResultsPayload>;
  /** Reads the campaign's timeline of changes. */
  onChanges?: () => Promise<{ changes: CampaignChange[] }>;
  /** Add people (Stage 4c). Absent from a host that cannot reach the worker's audience actions. */
  addPeople?: AddPeopleApi;
  onPeopleAdded?: (message: string) => void;
  /** A person enrolls one new person into a launched campaign. */
  onEnrollPerson?: (contactId: string) => void;
}

/** "All contacts", "Contacts tagged vip, hot", "Contacts at Northwind", "Northwind only". An ICP campaign goes to its promoted leads, whatever its tags (S5-07). */
export function audienceText(campaign: Pick<CampaignDetailData["campaign"], "audienceMode" | "audienceTags" | "client" | "icpId">): string {
  if (campaign.icpId) return "The approved leads added to the CRM";
  const tags = campaign.audienceTags.join(", ");
  const client = campaign.client?.name ?? null;
  if (campaign.audienceMode === "client_contacts") return tags ? `Contacts at ${client ?? "the client"} tagged ${tags}` : `Contacts at ${client ?? "the client"}`;
  if (campaign.audienceMode === "client_contact") return `${client ?? "The client contact"} only`;
  if (campaign.audienceMode === "client_list") return `People on ${client ?? "the client"}'s list`;
  return tags ? `Contacts tagged ${tags}` : "All contacts";
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Numbers of the steps by position (1, 2, 3… even when positions skip). */
function stepNumbers(steps: DetailStep[]): Map<number, number> {
  return new Map(orderedSteps(steps).map((step) => [step.position, step.number]));
}

function nextSendText(data: CampaignDetailData, numbers: Map<number, number>, now = new Date()): string {
  const { campaign, next } = data;
  if (campaign.status === "completed") return "Completed. Nothing more goes out.";
  if (campaign.status === "paused") return "Paused. Nothing goes out until it is resumed.";
  if (campaign.status === "draft") {
    const start = campaign.startAt && Date.parse(campaign.startAt) > now.getTime() ? `on ${formatDate(campaign.startAt)}` : campaign.icpId ? "once the launch is approved" : "as soon as it is approved";
    return `Step 1 goes out ${start}.`;
  }
  const parts: string[] = [];
  if (next.waitingOnAgent) parts.push(`${plural(next.waitingOnAgent, "email")} waiting for the agent to send`);
  if (next.sending) parts.push(`${plural(next.sending, "email")} sending now`);
  if (next.at && next.stepPosition != null) {
    const step = numbers.get(next.stepPosition) ?? next.stepPosition;
    const due = Date.parse(next.at) <= now.getTime() + 5 * 60_000 ? "within minutes" : `on ${formatShortDate(next.at, now)}`;
    parts.push(`step ${step} to ${plural(next.contacts, "contact")} ${due}`);
  }
  if (parts.length === 0) return campaign.stats.running ? "Nothing is due yet." : "Nothing left to send: everyone finished or stopped.";
  const text = parts.join("; ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

/** The list's read-only mode chip. */
export function ModePill({ campaign }: { campaign: { autopilotMode?: "off" | "safe" | "full" | null } }) {
  const mode = modeOf(campaign);
  const label = modeChoices().find((c) => c.mode === mode)!.label;
  return <Pill tone={mode === "off" ? "neutral" : mode === "full" ? "warn" : "info"} title={modeTitle(mode)}>{`Mode: ${label}`}</Pill>;
}

/** The campaign screen's mode chip: Off, Safe and Auto. */
export function ModeChip({ campaign, busy, onSetMode }: { campaign: { autopilotMode?: "off" | "safe" | "full" | null }; busy: boolean; onSetMode?: (mode: "off" | "safe" | "full") => void }) {
  const current = modeOf(campaign);
  return (
    <div role="group" aria-label="What agents may do on this campaign" style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", minWidth: 0 }}>
      <span style={{ fontSize: 12.5, color: tokens.muted }}>Agent mode</span>
      {modeChoices().map((choice) => (
        <Button
          key={choice.mode}
          type="button"
          variant={choice.mode === current ? "primary" : "secondary"}
          style={{ height: 28, fontSize: 12.5 }}
          title={choice.title}
          aria-pressed={choice.mode === current}
          disabled={busy || !choice.selectable || !onSetMode}
          onClick={() => { if (choice.selectable && choice.mode !== current) onSetMode?.(choice.mode); }}
        >
          {choice.label}
        </Button>
      ))}
    </div>
  );
}

export function CampaignDetail({ data, actions, linkFor, now = new Date(), initialTab = "summary" }: {
  data: CampaignDetailData;
  actions: DetailActions;
  linkFor: (href: string) => Record<string, unknown>;
  now?: Date;
  initialTab?: DetailTab;
}) {
  const { campaign, approval, audience, enrolled } = data;
  const [tab, setTab] = useState<DetailTab>(initialTab);
  const [listKey, setListKey] = useState(0);
  const draft = campaign.status === "draft";
  const peopleCount = draft ? audience?.willGet ?? null : enrolled.total;
  const state = approvalState(campaign);
  const steps = orderedSteps(campaign.steps);
  const numbers = stepNumbers(campaign.steps);
  const hasB = campaign.steps.some((step) => step.variant === "b");
  const usesTokens = campaign.steps.some((step) => /\{\{[^}]+\}\}/.test(`${step.subject} ${step.body}`));
  const issueLink = approval ? linkFor(`/issues/${approval.identifier ?? approval.issueId}`) : null;
  const issueName = approval?.identifier ?? "the approval task";
  const small = { height: 32, fontSize: 12.5 };
  const bar = showApprovalBar(campaign, approval);

  // One main action for the campaign's state; the rest are secondary.
  let main: ReactNode = null;
  const secondary: ReactNode[] = [];
  if (campaign.status === "draft") {
    if (steps.length === 0) main = <Button type="button" onClick={actions.onAddStep}>Add the first email</Button>;
    else if (state.key === "not-requested") {
      main = <Button type="button" disabled={actions.busy} onClick={actions.onRequestApproval}>Request approval</Button>;
      secondary.push(<Button key="step" type="button" variant="secondary" style={small} onClick={actions.onAddStep}>Add step</Button>);
    } else if (state.key === "leads-approved") {
      main = <Button type="button" disabled={actions.busy} onClick={actions.onRequestApproval}>Request launch approval</Button>;
    } else if (state.key === "approved") main = <Button type="button" disabled={actions.busy} onClick={actions.onLaunch}>Launch now</Button>;
    else secondary.push(<Button key="step" type="button" variant="secondary" style={small} title="Adding a step cancels the approval request; ask again after." onClick={actions.onAddStep}>Add step</Button>);
    // Changed criteria or a changed list of leads refuses the launch until it is asked for again (S5-07).
    if (campaign.approvalKind === "launch" && steps.length > 0) secondary.push(<Button key="ask-again" type="button" variant="secondary" style={small} disabled={actions.busy} title="For when the ICP criteria or the leads changed since: cancels this launch approval and asks again." onClick={actions.onRequestApproval}>Ask for a new launch approval</Button>);
  } else if (campaign.status === "paused") {
    main = <Button type="button" disabled={actions.busy} onClick={actions.onResume}>Resume</Button>;
    secondary.push(<Button key="enroll" type="button" variant="secondary" style={small} disabled={actions.busy} title="Enroll audience contacts who are not in it yet, then run" onClick={actions.onEnrollNew}>Enroll new contacts</Button>);
    secondary.push(<Button key="complete" type="button" variant="secondary" style={small} disabled={actions.busy} onClick={actions.onComplete}>Complete</Button>);
  } else if (campaign.status === "active" || campaign.status === "scheduled") {
    secondary.push(<Button key="pause" type="button" variant="secondary" style={small} disabled={actions.busy} onClick={actions.onPause}>Pause</Button>);
    if (campaign.status === "active") secondary.push(<Button key="complete" type="button" variant="secondary" style={small} disabled={actions.busy} onClick={actions.onComplete}>Complete</Button>);
  }
  if (hasB && (campaign.status === "active" || campaign.status === "paused")) {
    secondary.push(<Button key="ab" type="button" variant="secondary" style={small} onClick={actions.onAb}>{campaign.winnerVariant ? `A/B: ${campaign.winnerVariant.toUpperCase()} won` : "A/B results"}</Button>);
  }

  return (
    <div style={{ display: "grid", gap: 18, minWidth: 0 }}>
      <div style={{ display: "grid", gap: 10, minWidth: 0 }}>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
          {data.state ? <Pill tone={data.state.tone} dot>{data.state.label}</Pill> : <StatusPill status={campaign.status} />}
        </div>
        <ModeChip campaign={campaign} busy={actions.busy} onSetMode={actions.onSetMode} />
        {data.state?.key === "stuck" ? (
          <Callout tone="bad">
            {data.state.detail} <button type="button" onClick={() => setTab("people")} style={linkButton}>See who is held</button>
          </Callout>
        ) : data.state?.detail && data.state.key !== "could-not-launch" ? (
          <p style={{ margin: 0, fontSize: 13, lineHeight: 1.5, overflowWrap: "anywhere" }}>{data.state.detail}</p>
        ) : null}
        {campaign.description ? <p style={{ margin: 0, fontSize: 13, color: tokens.muted, lineHeight: 1.5, overflowWrap: "anywhere" }}>{campaign.description}</p> : null}
        {bar ? <ApprovalBar key={`${campaign.id}:${approval?.issueId}`} data={data} busy={actions.busy} onApprove={actions.onApprove} onSendBack={actions.onSendBack} /> : null}
        {state.key === "waiting" && !bar ? (
          <Callout tone="warn">
            A person approves it on {issueLink ? <a {...issueLink} style={{ color: "inherit", fontWeight: 600 }}>{issueName}</a> : issueName}. It then launches by itself. Check the emails below first.
          </Callout>
        ) : null}
        {state.key === "could-not-launch" && !bar ? (
          <Callout tone="bad">
            It was approved but could not launch: {campaign.launchError}{needsNewLaunchApproval(campaign.launchError) ? " Click “Ask for a new launch approval” below." : <>. Fix that, then approve again on {issueLink ? <a {...issueLink} style={{ color: "inherit", fontWeight: 600 }}>{issueName}</a> : issueName}.</>}
          </Callout>
        ) : null}
        <LiveChanges campaign={campaign} changes={data.changes} numbers={numbers} actions={actions} linkFor={linkFor} />
        {main || secondary.length ? (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            {main}
            {secondary}
          </div>
        ) : null}
      </div>

      <Tabs
        tabs={[
          { id: "summary", label: "Summary", icon: LayoutDashboard },
          { id: "people", label: "People", icon: Users, count: peopleCount },
          ...(data.leadsTab && campaign.icpId && actions.leads ? [{ id: "leads", label: "Leads", icon: Users }] : []),
          { id: "emails", label: "Emails", icon: Mail, count: steps.length || null },
          { id: "results", label: "Results", icon: ChartColumn },
        ]}
        active={tab}
        onChange={(id) => setTab(id as DetailTab)}
      />

      {tab === "summary" ? (
        <>
      <dl style={{ margin: 0, display: "grid", gridTemplateColumns: "minmax(86px, auto) minmax(0, 1fr)", gap: "10px 14px", fontSize: 13, lineHeight: 1.45 }}>
        <Fact term="Delivery">
          <strong style={{ fontWeight: 600 }}>{deliveryLabel(campaign.delivery)}</strong>
          <span style={{ display: "block", color: tokens.muted, fontSize: 12.5 }}>{DELIVERY_DETAIL[deliveryKey(campaign.delivery)]}</span>
        </Fact>
        {data.sender?.sentAs ? <Fact term="Sent as">{data.sender.sentAs}</Fact> : null}
        {(data.sender?.channels ?? []).map((entry) => (
          <Fact key={entry.channel} term={entry.channel === "sms" ? "SMS from" : "WhatsApp from"}>
            {entry.sentFrom ?? <span style={{ color: tone("warn").fg }}>{entry.note ?? "not set up"}</span>}
          </Fact>
        ))}
        <Fact term="Belongs to">
          {campaign.client ? <>{campaign.client.name ?? "A client"}<span style={{ color: tokens.muted }}> · {campaign.ownBrand ? "one of our own brands" : "a client"}</span></> : "Our own campaigns"}
          {data.moveTargets?.length && actions.onMove ? (
            <span style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", marginTop: 4 }}>
              <span style={{ fontSize: 12.5, color: tokens.muted }}>Move to</span>
              {data.moveTargets.map((target) => (
                <Button key={target.client ?? "own"} type="button" variant="secondary" style={{ height: 26, fontSize: 12 }} disabled={actions.busy} onClick={() => actions.onMove!(target.client)}>{target.name}</Button>
              ))}
            </span>
          ) : null}
        </Fact>
        <Fact term="Audience">
          {audienceText(campaign)}
          {audience ? <span style={{ color: tokens.muted }}> · {plural(audience.matching, "contact")} match now</span> : null}
        </Fact>
        <Fact term="Next send">{nextSendText(data, numbers, now)}</Fact>
        {approval ? (
          <Fact term="Approval">
            {issueLink ? <a {...issueLink} style={{ color: tokens.primary, fontWeight: 600 }}>{issueName}</a> : issueName}
            <span style={{ color: tokens.muted }}> · {campaign.approvalKind === "tranche" ? "the leads, " : campaign.approvalKind === "launch" ? "the launch, " : ""}{approval.status === "done" ? `approved${campaign.launchedAt ? `, launched ${formatDate(campaign.launchedAt)}` : ""}` : approval.status === "cancelled" ? "cancelled" : approval.withAgent ? "with the Reviewer first" : "waiting for a person"}</span>
          </Fact>
        ) : null}
      </dl>

      <Section icon={Users} title={draft ? "Who gets it" : "Who is in it"}>
        {draft ? (
          audience ? (
            <p style={{ margin: 0, fontSize: 13 }}>
              <strong>{plural(audience.willGet, "contact")}</strong> will get it
              {audience.rulesUnreadable ? <span style={{ color: tone("bad").fg }}> · held: the email rules or the do-not-email list could not be read, so how many are left out is unknown</span> : audience.reasons ? (
                reasonCountsLine(audience.reasons) ? <span style={{ color: tokens.muted }}> · left out: {reasonCountsLine(audience.reasons)}</span> : null
              ) : (
                <>
                  {audience.leftOut ? <span style={{ color: tokens.muted }}> · {audience.leftOut} left out (unsubscribed or bounced)</span> : null}
                  {audience.notReachable ? <span style={{ color: tokens.muted }}> · {audience.notReachable} left out (no mobile number or no opt-in)</span> : null}
                  {audience.clientExcluded ? <span style={{ color: tokens.muted }}> · {audience.clientExcluded} left out (current or former clients)</span> : null}
                </>
              )}
              {audience.gate === "warn" ? <span style={{ color: tone("warn").fg }}> · email gate (warn): {audience.gateWarnings ? (reasonCountsLine(audience.gateWarnings) ? `the rules would leave out ${reasonCountsLine(audience.gateWarnings)}` : "the rules leave nobody out") : "unknown, the rules could not be read"}</span> : null}
              {audience.willGet === 0 && !audience.rulesUnreadable ? <span style={{ color: tone("warn").fg }}> · nobody matches this audience yet</span> : null}
            </p>
          ) : <Muted>The audience could not be read just now.</Muted>
        ) : (
          <>
            <p style={{ margin: 0, fontSize: 13 }}>
              <strong>{plural(enrolled.total, "person", "people")}</strong>
              <span style={{ color: tokens.muted }}> · {enrolled.running} in progress, {enrolled.done} finished, {enrolled.stopped} stopped</span>
            </p>
            {campaign.status === "paused" && audience && audience.willGet > enrolled.total ? (
              <Muted>{plural(audience.willGet - enrolled.total, "more contact")} match the audience now. Enroll new contacts adds them.</Muted>
            ) : null}
          </>
        )}
        {actions.addPeople && campaign.status !== "completed" ? (
          <div style={{ display: "grid", gap: 8, minWidth: 0 }}>
            <div><AddPeople api={actions.addPeople} own={!campaign.client} disabled={actions.busy} onChanged={(message) => { setListKey((key) => key + 1); actions.onPeopleAdded?.(message); }} /></div>
            {draft && campaign.audienceMode === "client_list" ? <ClientListMembers api={actions.addPeople} refreshKey={listKey} /> : null}
          </div>
        ) : null}
        {!draft && actions.onEnrollPerson ? <NewPeoplePanel count={data.newPeopleCount ?? 0} people={data.newPeople ?? []} busy={actions.busy} onEnroll={actions.onEnrollPerson} /> : null}
        <p style={{ margin: 0 }}><button type="button" onClick={() => setTab("people")} style={linkButton}>{draft ? "See who would get it" : "See everyone and where they stand"}</button></p>
      </Section>

      {data.liAssessment ? <Assessment key={`${campaign.id}:${data.liAssessment.text}`} value={data.liAssessment} busy={actions.busy} onSave={actions.onSaveAssessment} /> : null}

      {data.preflight && (data.preflight.errors.length > 0 || data.preflight.warnings.length > 0) ? (
        <Section icon={CircleAlert} title="Before it goes out">
          <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 6, fontSize: 13 }}>
            {data.preflight.errors.map((finding, index) => (
              <li key={`e${index}`} style={{ color: tone("bad").fg, overflowWrap: "anywhere" }}>Fix: {finding.message}{finding.fix ? ` (${finding.fix})` : ""}</li>
            ))}
            {data.preflight.warnings.map((finding, index) => (
              <li key={`w${index}`} style={{ color: tokens.muted, overflowWrap: "anywhere" }}>Check: {finding.message}</li>
            ))}
          </ul>
        </Section>
      ) : null}

        </>
      ) : null}

      {tab === "people" ? (
        <PeopleTab
          people={data.people ?? null}
          audience={data.audiencePeople ?? null}
          leftOut={data.leftOutPeople ?? null}
          capped={Boolean(data.peopleCapped)}
          total={enrolled.total}
          draft={draft}
          numbers={numbers}
          linkFor={linkFor}
        />
      ) : null}

      {tab === "leads" && data.leadsTab && campaign.icpId && actions.leads ? <LeadsTab api={actions.leads} /> : null}

      {tab === "emails" ? (
        <>
      <Section icon={Mail} title={`Emails, in order (${steps.length})`}>
        {steps.length === 0 ? <Muted>No emails yet. Add the first one; a campaign needs at least one before approval.</Muted> : (
          <ol style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 10 }}>
            {steps.map((step) => (
              <li key={step.position} style={{ display: "grid", gap: 8, padding: 12, borderRadius: 10, border: `1px solid ${tokens.border}`, background: tokens.bg, minWidth: 0 }}>
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <span aria-hidden="true" style={{ width: 22, height: 22, borderRadius: 999, display: "inline-grid", placeItems: "center", fontSize: 12, fontWeight: 700, background: tokens.secondary, color: tokens.secondaryFg, flexShrink: 0 }}>{step.number}</span>
                  <strong style={{ fontSize: 13 }}>Step {step.number}</strong>
                  <span style={{ fontSize: 12.5, color: tokens.muted, display: "inline-flex", gap: 4, alignItems: "center" }}><Clock size={12} aria-hidden="true" />{step.timing}</span>
                </div>
                <Email label={step.b ? "Version A" : null} subject={step.a.subject} body={step.a.body} html={Boolean(step.a.htmlBody)} channel={step.a.channel} />
                {step.b ? <Email label={step.b.retiredAt ? "Version B (undone: people already on it finish on it)" : step.b.liveFrom ? `Version B (since ${formatShortDate(step.b.liveFrom, now)}, for people enrolled from then)` : "Version B (A/B test)"} subject={step.b.subject} body={step.b.body} html={Boolean(step.b.htmlBody)} channel={step.b.channel} /> : null}
              </li>
            ))}
          </ol>
        )}
        {usesTokens ? <Muted>{"Words in double braces, like {{first_name}}, are filled in for each contact."}</Muted> : null}
      </Section>
        </>
      ) : null}

      {tab === "results" ? <ResultsTab results={data.results ?? null} replies={data.replies} load={actions.onResults} loadChanges={actions.onChanges} draft={draft} delivery={deliveryKey(campaign.delivery)} /> : null}
    </div>
  );
}

function Assessment({ value, busy, onSave }: { value: { text: string; canWrite: boolean }; busy: boolean; onSave?: (text: string) => void }) {
  const [text, setText] = useState(value.text);
  return (
    <Section icon={CircleAlert} title="Legitimate-interest assessment (UK)">
      {value.canWrite && onSave ? (
        <>
          <TextArea aria-label="Legitimate-interest assessment (UK)" rows={6} maxLength={1500} value={text} onChange={(event) => setText(event.target.value)} />
          <Muted>UK contacts block the launch until this is written. Saving it approves the text. A change cancels an open approval request. {text.length} of 1500 characters.</Muted>
          <div><Button type="button" variant="secondary" style={{ height: 32, fontSize: 12.5 }} disabled={busy || text.trim() === value.text} onClick={() => onSave(text)}>Save and approve text</Button></div>
        </>
      ) : (
        <>
          {value.text ? <p style={{ margin: 0, fontSize: 13, whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.5 }}>{value.text}</p> : <Muted>None written. UK contacts block the launch until there is one.</Muted>}
          <Muted>Only the company owner can write it.</Muted>
        </>
      )}
    </Section>
  );
}

function Email({ label, subject, body, html, channel }: { label: string | null; subject: string; body: string; html: boolean; channel?: "email" | "sms" | "whatsapp" }) {
  const preview = bodyPreview(body);
  const texted = channel === "sms" || channel === "whatsapp";
  return (
    <div style={{ display: "grid", gap: 4, minWidth: 0 }}>
      {label || texted ? <span style={{ fontSize: 11.5, fontWeight: 650, letterSpacing: "0.04em", textTransform: "uppercase", color: tokens.muted }}>{[label, texted ? (channel === "sms" ? "SMS" : "WhatsApp") : null].filter(Boolean).join(" · ")}</span> : null}
      {texted ? null : <span style={{ fontSize: 13.5, fontWeight: 600, overflowWrap: "anywhere" }}>{subject || "(no subject)"}</span>}
      {preview.text ? (
        preview.cut ? (
          <details>
            <summary style={{ cursor: "pointer", listStyle: "none", fontSize: 13, color: tokens.muted, whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.5 }}>
              {preview.text} <span style={{ color: tokens.primary, fontWeight: 600 }}>Show all</span>
            </summary>
            <p style={{ margin: "6px 0 0", fontSize: 13, whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.5 }}>{body}</p>
          </details>
        ) : <p style={{ margin: 0, fontSize: 13, color: tokens.muted, whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.5 }}>{preview.text}</p>
      ) : <span style={{ fontSize: 13, color: tone("warn").fg }}>No text yet.</span>}
      {html ? <span style={{ fontSize: 12, color: tokens.muted, display: "inline-flex", gap: 4, alignItems: "center" }}><Send size={12} aria-hidden="true" /> Sent as a designed (HTML) email; the text above is the plain version.</span> : null}
    </div>
  );
}

function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div style={{ display: "contents" }}>
      <dt style={{ color: tokens.muted }}>{term}</dt>
      <dd style={{ margin: 0, minWidth: 0, overflowWrap: "anywhere" }}>{children}</dd>
    </div>
  );
}

function Section({ icon: Icon, title, children }: { icon: typeof Users; title: string; children: ReactNode }) {
  return (
    <section style={{ display: "grid", gap: 8, minWidth: 0 }}>
      <h3 style={{ margin: 0, fontSize: 12, fontWeight: 650, letterSpacing: "0.06em", textTransform: "uppercase", color: tokens.muted, display: "flex", gap: 6, alignItems: "center" }}>
        <Icon size={13} aria-hidden="true" /> {title}
      </h3>
      {children}
    </section>
  );
}

function Callout({ tone: t, children }: { tone: "warn" | "bad"; children: ReactNode }) {
  const colors = tone(t);
  return (
    <p role="status" style={{ margin: 0, display: "flex", gap: 8, alignItems: "flex-start", fontSize: 13, lineHeight: 1.45, padding: "9px 12px", borderRadius: 10, border: `1px solid ${colors.border}`, background: colors.soft, color: tokens.fg, overflowWrap: "anywhere" }}>
      <CircleAlert size={15} aria-hidden="true" style={{ color: colors.solid, flexShrink: 0, marginTop: 2 }} />
      <span>{children}</span>
    </p>
  );
}

const linkButton = { appearance: "none", border: "none", background: "transparent", padding: 0, font: "inherit", fontWeight: 600, color: tokens.primary, cursor: "pointer", textDecoration: "underline", textUnderlineOffset: 3 } as const;

function Muted({ children }: { children: ReactNode }) {
  return <p style={{ margin: 0, fontSize: 12.5, color: tokens.muted, lineHeight: 1.45 }}>{children}</p>;
}
