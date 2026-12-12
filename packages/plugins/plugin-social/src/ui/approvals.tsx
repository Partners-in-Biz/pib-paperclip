import { useEffect, useState } from "react";
import { Button, Field, Input, Pill, Select, tokens } from "@partnersinbiz/pib-plugin-ui";
import { Banner, Card, fmtDate, ignore, Muted, Row, scopeParams, SmallButton } from "./parts.js";
import type { ApprovalPolicyView, ApprovalStatus, Post, RequestedApproval, RunAction, SignoffState, Snapshot } from "./types.js";

const STAGE_LABEL = { reviewer: "The Reviewer passes it", owner: "A team member approves", client: "The client approves" } as const;
const STATE_TONE: Record<SignoffState, "ok" | "bad" | "warn" | "neutral"> = { approved: "ok", changes: "bad", stale: "warn", none: "neutral" };
const STATE_TEXT: Record<SignoffState, string> = { approved: "done", changes: "asked for changes", stale: "done for an older version", none: "not yet" };

/** Said wherever the client alone approves: the link is the approval, and an agent holds it while it drafts the email. */
export const CLIENT_ONLY_NOTE =
  "Only the client approves here, so their link is the approval. The Social agent makes the link and holds it while it drafts the email. The approval page refuses answers that come from the server itself, which stops a slip but not a determined attempt: tick \"A team member approves\" too if nobody should be able to approve without a person's click.";

/** How many posts in review the server could not re-check after a save (it logs each one). Zero or unknown: nothing to say. */
export function recheckFailed(result: unknown): number {
  const failed = (result as { failed?: unknown } | null | undefined)?.failed;
  return typeof failed === "number" && failed > 0 ? failed : 0;
}

/** Said when the re-check after a save missed posts: they keep their old routing until the next save. */
function RecheckNote({ failed }: { failed: number }) {
  if (!failed) return null;
  return <Muted style={{ color: tokens.fg }}>{failed === 1 ? "1 post in review" : `${failed} posts in review`} could not be re-checked (the server logged why). A team member can still approve them from Posts.</Muted>;
}

const checkStyle = { display: "flex", gap: 8, alignItems: "center", fontSize: 13, cursor: "pointer" } as const;

/** Who approves posts in this scope, and (for a person) a way to change it. An agent can never change it. */
export function ApprovalPolicyCard({ snapshot, run }: { snapshot: Snapshot; run: RunAction }) {
  const policy: ApprovalPolicyView | undefined = snapshot.approvalPolicy;
  const isUser = Boolean(snapshot.viewer.userId);
  const isClient = Boolean(snapshot.scope);
  const [editing, setEditing] = useState(false);
  const [reviewer, setReviewer] = useState(false);
  const [owner, setOwner] = useState(true);
  const [client, setClient] = useState(false);
  const [days, setDays] = useState("14");
  const [failed, setFailed] = useState(0);
  if (!policy) return null;
  const delegate = policy.delegate ?? null;
  const backup = delegate?.backup ?? null;
  const open = () => {
    setReviewer(policy.requireReviewer);
    setOwner(policy.requireOwner);
    setClient(policy.requireClient);
    setDays(String(policy.linkExpiryDays));
    setEditing(true);
  };
  const valid = owner || client;
  const save = () =>
    run("social.set-approval-policy", { ...scopeParams(snapshot), requireReviewer: reviewer, requireOwner: owner, requireClient: client && isClient, linkExpiryDays: Number(days) || 14 }, "Saved")
      .then((result) => {
        setFailed(recheckFailed(result));
        setEditing(false);
      })
      .catch(ignore);
  return (
    <Card style={{ gap: editing ? 10 : 6, padding: "8px 12px" }}>
      <Row style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <Row style={{ flexWrap: "wrap", gap: 8, minWidth: 0, flex: 1 }}>
          <strong style={{ fontSize: 13 }}>Who approves posts{isClient ? ` for ${snapshot.client?.name ?? "this client"}` : " (own work)"}</strong>
          {!editing ? (
            delegate && !policy.requireClient ? (
              <>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, color: tokens.muted }}>
                  Delegated:
                  <Pill size="sm" tone={delegate.active ? "ok" : "warn"} dot>{delegate.name ?? delegate.agentId}</Pill>
                </span>
                {backup ? (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, color: tokens.muted }}>
                    Backup:
                    <Pill size="sm" tone={backup.active ? "ok" : "warn"} dot>{backup.name ?? backup.agentId}</Pill>
                  </span>
                ) : null}
              </>
            ) : (
              <Muted>
                {policy.summary.charAt(0).toUpperCase() + policy.summary.slice(1)}.
                {policy.requireClient ? ` Client link open ${policy.linkExpiryDays}d.` : ""}
                {" "}Agents draft and send for review; they never click Approve.
                {policy.requireClient && !policy.requireOwner ? ` ${CLIENT_ONLY_NOTE}` : ""}
              </Muted>
            )
          ) : null}
        </Row>
        {isUser ? (
          editing ? <SmallButton onClick={() => setEditing(false)}>Done</SmallButton> : <SmallButton onClick={open}>Change</SmallButton>
        ) : null}
      </Row>
      {!editing && delegate && !delegate.active ? (
        <Muted style={{ color: tokens.fg }}>Delegated approver not acting: {delegate.inactiveReason ?? "a check failed"}. A team member approves until then.</Muted>
      ) : null}
      {!editing && backup && !backup.active ? (
        <Muted style={{ color: tokens.fg }}>Backup approver not acting: {backup.inactiveReason ?? "a check failed"}.</Muted>
      ) : null}
      {editing ? (
        <div style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", alignItems: "start" }}>
          <div style={{ display: "grid", gap: 8, minWidth: 0 }}>
            <strong style={{ fontSize: 12, color: tokens.muted }}>Approval rules</strong>
            <label style={checkStyle}><input type="checkbox" checked={owner} onChange={(e) => setOwner(e.target.checked)} /> A team member approves (clicks Approve here)</label>
            <label style={{ ...checkStyle, opacity: isClient ? 1 : 0.5 }}>
              <input type="checkbox" checked={client && isClient} disabled={!isClient} onChange={(e) => setClient(e.target.checked)} /> The client approves on a link we email them
            </label>
            <label style={checkStyle}><input type="checkbox" checked={reviewer} onChange={(e) => setReviewer(e.target.checked)} /> The Reviewer passes it first (a check, never an approval)</label>
            {client && isClient ? (
              <Field label="The client's link stays open (days)">
                <Input type="number" min={1} max={60} value={days} onChange={(e) => setDays(e.target.value)} />
              </Field>
            ) : null}
            {!valid ? <Muted style={{ color: tokens.fg }}>Someone has to approve: a team member, the client, or both.</Muted> : null}
            {!owner && client && isClient ? <Muted style={{ color: tokens.fg }}>{CLIENT_ONLY_NOTE}</Muted> : null}
            {!isClient ? <Muted>Own work has no client. Open a client's workspace from the CRM to let them approve their own posts.</Muted> : null}
            <Row>
              <Button type="button" style={{ height: 28, fontSize: 12 }} disabled={!valid} onClick={() => void save()}>Save</Button>
              <SmallButton onClick={() => setEditing(false)}>Cancel</SmallButton>
            </Row>
          </div>
          <DelegateApprover snapshot={snapshot} policy={policy} run={run} />
        </div>
      ) : null}
      <RecheckNote failed={failed} />
    </Card>
  );
}

/** The scope's delegated approver: a person picks an agent (Save) or removes it (Clear). Never shown to an agent, nor where the client approves. */
function DelegateApprover({ snapshot, policy, run }: { snapshot: Snapshot; policy: ApprovalPolicyView; run: RunAction }) {
  const delegate = policy.delegate ?? null;
  const candidates = snapshot.delegateCandidates ?? [];
  const [pick, setPick] = useState(delegate?.agentId ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState(0);
  const current = delegate?.agentId ?? "";
  useEffect(() => setPick(current), [current]);
  // scope is null on own work, which is where this matters most: the worker's empty candidates hide it where it is not allowed.
  if (!snapshot.viewer.userId || policy.requireClient) return null;
  if (candidates.length === 0 && !delegate) return null;
  const send = (agentId: string | null) => {
    setBusy(true);
    setError(null);
    setFailed(0);
    return run("social.set-approval-delegate", { ...scopeParams(snapshot), agentId }, agentId ? "Delegated approver saved" : "Delegated approver cleared")
      .then((result) => setFailed(recheckFailed(result)))
      .catch((e: unknown) => setError(e instanceof Error && e.message ? e.message : "The change was not saved."))
      .finally(() => setBusy(false));
  };
  const name = delegate ? delegate.name ?? delegate.agentId : null;
  return (
    <div style={{ display: "grid", gap: 8, minWidth: 0 }}>
      <div style={{ display: "grid", gap: 10, gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", alignItems: "start" }}>
        <div style={{ display: "grid", gap: 6, minWidth: 0 }}>
          <Row style={{ flexWrap: "wrap", gap: 6 }}>
            <strong style={{ fontSize: 13 }}>Delegated approver</strong>
            {delegate ? (
              <Pill size="sm" tone={delegate.active ? "ok" : "warn"} dot>{delegate.active ? "acting" : "not acting"}</Pill>
            ) : null}
          </Row>
          {!delegate ? <Muted>No delegated approver: a team member approves.</Muted> : null}
          {delegate && !delegate.active ? <Muted style={{ color: tokens.fg }}>Not acting: {delegate.inactiveReason ?? "a check failed"}.</Muted> : null}
          {candidates.length === 0 ? <Muted>No agent can be picked here right now.</Muted> : null}
          <Row style={{ flexWrap: "wrap", gap: 6 }}>
            {candidates.length > 0 ? (
              <Select value={pick} onChange={(e) => setPick(e.target.value)} aria-label="Delegated approver" disabled={busy} style={{ minWidth: 0, maxWidth: "100%" }}>
                <option value="">Choose an agent</option>
                {delegate && !candidates.some((c) => c.id === delegate.agentId) ? <option value={delegate.agentId}>{name}</option> : null}
                {candidates.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </Select>
            ) : null}
            {candidates.length > 0 ? (
              <Button type="button" style={{ height: 28, fontSize: 12 }} disabled={busy || !pick || pick === current} onClick={() => void send(pick)}>Save</Button>
            ) : null}
            {delegate ? <SmallButton disabled={busy} onClick={() => void send(null)}>Clear</SmallButton> : null}
          </Row>
          {error ? <Banner tone="error" title="The delegated approver was not saved">{error}</Banner> : null}
          <RecheckNote failed={failed} />
        </div>
        {delegate ? <BackupApprover snapshot={snapshot} delegate={delegate} candidates={candidates} run={run} /> : null}
      </div>
      <Muted>Only on scopes an instance admin allowed. Own brands only. The writer never approves its own post.</Muted>
    </div>
  );
}

type DelegateView = NonNullable<ApprovalPolicyView["delegate"]>;

/** The backup approver: approves the posts the delegated approver created itself, so they do not wait for a team member. */
function BackupApprover({ snapshot, delegate, candidates, run }: { snapshot: Snapshot; delegate: DelegateView; candidates: Array<{ id: string; name: string }>; run: RunAction }) {
  const backup = delegate.backup ?? null;
  const current = backup?.agentId ?? "";
  const [pick, setPick] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setPick(current), [current]);
  const options = candidates.filter((c) => c.id !== delegate.agentId);
  const send = (backupAgentId: string | null) => {
    setBusy(true);
    setError(null);
    return run("social.set-approval-delegate", { ...scopeParams(snapshot), backupAgentId }, backupAgentId ? "Backup approver saved" : "Backup approver cleared")
      .catch((e: unknown) => setError(e instanceof Error && e.message ? e.message : "The change was not saved."))
      .finally(() => setBusy(false));
  };
  const name = backup ? backup.name ?? backup.agentId : null;
  return (
    <div style={{ display: "grid", gap: 6, minWidth: 0 }}>
      <Row style={{ flexWrap: "wrap", gap: 6 }}>
        <strong style={{ fontSize: 13 }}>Backup approver</strong>
        {backup ? (
          <Pill size="sm" tone={backup.active ? "ok" : "warn"} dot>{backup.active ? "acting" : "not acting"}</Pill>
        ) : null}
      </Row>
      {!backup ? <Muted>No backup: posts the delegated approver writes itself wait for a team member.</Muted> : null}
      {backup && !backup.active ? <Muted style={{ color: tokens.fg }}>Not acting: {backup.inactiveReason ?? "a check failed"}.</Muted> : null}
      <Row style={{ flexWrap: "wrap", gap: 6 }}>
        {options.length > 0 ? (
          <Select value={pick} onChange={(e) => setPick(e.target.value)} aria-label="Backup approver" disabled={busy} style={{ minWidth: 0, maxWidth: "100%" }}>
            <option value="">Choose an agent</option>
            {backup && !options.some((c) => c.id === backup.agentId) ? <option value={backup.agentId}>{name}</option> : null}
            {options.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        ) : null}
        {options.length > 0 ? (
          <Button type="button" style={{ height: 28, fontSize: 12 }} disabled={busy || !pick || pick === current} onClick={() => void send(pick)}>Save</Button>
        ) : null}
        {backup ? <SmallButton disabled={busy} onClick={() => void send(null)}>Clear</SmallButton> : null}
      </Row>
      {error ? <Banner tone="error" title="The backup approver was not saved">{error}</Banner> : null}
    </div>
  );
}

/** One post's sign-offs, the client's links, and the buttons a person has: make the link, record the client's answer. */
export function PostApproval({ post, snapshot, run, status: externalStatus, onRefresh }: { post: Post; snapshot: Snapshot; run: RunAction; status?: ApprovalStatus | null; onRefresh?: () => void }) {
  const [internalStatus, setInternalStatus] = useState<ApprovalStatus | null>(null);
  const [link, setLink] = useState<RequestedApproval | null>(null);
  const [recording, setRecording] = useState(false);
  const [note, setNote] = useState("");
  const [by, setBy] = useState("");
  const isUser = Boolean(snapshot.viewer.userId);
  const managed = externalStatus !== undefined;
  useEffect(() => {
    if (managed || post.status !== "review") return;
    let cancelled = false;
    run("social.approval-status", { postId: post.id })
      .then((res) => {
        if (!cancelled) setInternalStatus(res as ApprovalStatus);
      })
      .catch(ignore);
    return () => {
      cancelled = true;
    };
  }, [managed, post.id, post.updatedAt, post.status, link?.approvalId]);
  const status = managed ? externalStatus : internalStatus;
  if (post.status !== "review" || !status) return null;
  const policy = status.policy;
  const stages = (["reviewer", "owner", "client"] as const).filter((stage) => (stage === "reviewer" ? policy.requireReviewer : stage === "owner" ? policy.requireOwner : policy.requireClient));
  // Nothing beyond the default (a team member approves) needs a card of its own.
  if (!policy.custom && !status.clientLinks.length) return null;
  const tz = snapshot.config.timezone;
  const makeLink = () => run("social.request-client-approval", { postId: post.id }, "Link made").then((res) => { setLink(res as RequestedApproval); onRefresh?.(); }).catch(ignore);
  const record = () =>
    run("social.record-client-approval", { postId: post.id, note, by: by || undefined }, "Client approval recorded").then(() => {
      setRecording(false);
      setNote("");
      onRefresh?.();
    }).catch(ignore);
  return (
    <Card style={{ gap: 8 }}>
      <strong style={{ fontSize: 12 }}>Approval</strong>
      <Muted>{policy.summary.charAt(0).toUpperCase() + policy.summary.slice(1)}. Sign-offs count for this version of the post: editing it starts them again.</Muted>
      {stages.map((stage) => (
        <Row key={stage} style={{ justifyContent: "space-between" }}>
          <span style={{ fontSize: 12 }}>{STAGE_LABEL[stage]}</span>
          <Pill size="sm" variant="outline" tone={STATE_TONE[status.signoffs[stage]]} dot>{STATE_TEXT[status.signoffs[stage]]}</Pill>
        </Row>
      ))}
      {status.clientLinks.slice(0, 3).map((l) => (
        <Muted key={l.approvalId}>
          Client link {l.createdAt ? `made ${fmtDate(l.createdAt, tz)}` : ""}: {l.status.replace("_", " ")}
          {l.status === "pending" && l.expiresAt ? `, open until ${fmtDate(l.expiresAt, tz)}` : ""}
          {l.answeredBy ? ` · ${l.answeredBy}` : ""}
          {l.status !== "superseded" && !l.current && l.status !== "expired" ? " · older version of the post" : ""}
          {l.note ? ` · "${l.note.slice(0, 160)}"` : ""}
        </Muted>
      ))}
      {link ? (
        <Banner tone="info" title="The client's link (shown once)">
          <div style={{ display: "grid", gap: 6 }}>
            <input readOnly value={link.url} onFocus={(e) => e.currentTarget.select()} style={{ width: "100%", fontSize: 12, padding: "6px 8px" }} />
            <Muted>Send it with this email (to {link.recipients.length ? link.recipients.map((r) => `${r.name} <${r.email}>`).join(" or ") : "the client's contact"}). Open until {fmtDate(link.expiresAt, tz)}.</Muted>
            <textarea readOnly value={`${link.email.subject}\n\n${link.email.text}`} onFocus={(e) => e.currentTarget.select()} style={{ width: "100%", minHeight: 150, fontSize: 12, padding: "6px 8px" }} />
          </div>
        </Banner>
      ) : null}
      {isUser && policy.requireClient && post.status === "review" ? (
        recording ? (
          <div style={{ display: "grid", gap: 6 }}>
            <Field label="How did the client approve? (who, when, how: kept as the record)">
              <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Sam at Acme said yes by email on 3 Oct" />
            </Field>
            <Field label="Client's name (optional)">
              <Input value={by} onChange={(e) => setBy(e.target.value)} />
            </Field>
            <Row>
              <Button type="button" style={{ height: 28, fontSize: 12 }} disabled={note.trim().length < 10} onClick={() => void record()}>Record client approval</Button>
              <SmallButton onClick={() => setRecording(false)}>Cancel</SmallButton>
            </Row>
          </div>
        ) : (
          <Row>
            <SmallButton onClick={() => void makeLink()}>Make the client's link</SmallButton>
            <SmallButton onClick={() => setRecording(true)}>Record a client approval…</SmallButton>
          </Row>
        )
      ) : null}
    </Card>
  );
}
