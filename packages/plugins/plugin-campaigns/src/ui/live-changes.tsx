/**
 * Proposals and undo on the campaign screen (plan PAR-9192 rev. 2, 5.3; Stage 5b PR 4).
 *
 * A running campaign's open proposals (an agent's B version) with Approve / Reject, an Undo on a B version added while
 * it runs (new people get A again; people on B finish on B), and Clear on a declared winner. The worker decides who
 * may (`campaigns.approve-change`, `reject-change`, `undo-variant`, `clear-winner`); this only draws. No host hooks.
 */
import { useState, type ReactNode } from "react";
import { Button, Input, Pill, TextArea, formatDate, tokens, tone } from "@partnersinbiz/pib-plugin-ui";
import { bodyPreview } from "../detail.js";
import type { CampaignChange } from "../db.js";

export interface LiveChangeStep { position: number; subject: string; variant?: "a" | "b"; liveFrom?: string | null; retiredAt?: string | null }

export interface LiveChangesCampaign { status: string; winnerVariant?: "a" | "b" | null; steps: LiveChangeStep[] }

export interface ApproveChangeInput { clientYesRef?: string; clientYesSeen?: boolean }

export interface LiveChangesActions {
  busy: boolean;
  onApproveChange?: (changeId: string, input: ApproveChangeInput) => void;
  onRejectChange?: (changeId: string, note: string) => void;
  onUndoVariant?: (position: number) => void;
  onClearWinner?: () => void;
}

export interface LiveB { position: number; subject: string; liveFrom: string; byAgent: boolean }

/** What the panel shows: open B-version proposals (oldest first), live B versions added while running, the winner. */
export function liveChangesView(campaign: LiveChangesCampaign, changes: CampaignChange[] | null | undefined) {
  const running = campaign.status === "active" || campaign.status === "paused";
  const rows = changes ?? [];
  const proposals = running ? rows.filter((row) => row.kind === "b_version" && row.state === "proposed").reverse() : [];
  const liveB: LiveB[] = running
    ? campaign.steps
        .filter((step) => step.variant === "b" && step.liveFrom && !step.retiredAt)
        .map((step) => {
          const added = rows.find((row) => row.kind === "b_version" && row.state === "applied" && row.detail.step === step.position);
          return { position: step.position, subject: step.subject, liveFrom: step.liveFrom!, byAgent: Boolean(added?.proposedBy.startsWith("agent:")) };
        })
        .sort((x, y) => x.position - y.position)
    : [];
  const winner = running && campaign.winnerVariant ? campaign.winnerVariant : null;
  return { proposals, liveB, winner, empty: proposals.length === 0 && liveB.length === 0 && !winner };
}

const KIND_WORDS: Record<string, string> = { number: "number", amount: "amount", date: "date", link: "link", sender: "sender" };

/** "a changed link and date" from the mechanical check kept on the proposal; null when it found nothing. */
export function checkFinding(change: CampaignChange): string | null {
  const check = change.evidence?.check as { needsPerson?: boolean; differences?: Array<{ kind?: string }> } | undefined;
  if (!check?.needsPerson) return null;
  const kinds = [...new Set((check.differences ?? []).map((d) => KIND_WORDS[d.kind ?? ""] ?? null).filter(Boolean))] as string[];
  if (!kinds.length) return "The check asks a person to decide.";
  const list = kinds.length === 1 ? kinds[0] : `${kinds.slice(0, -1).join(", ")} and ${kinds[kinds.length - 1]}`;
  return `The check found a changed ${list} against A, so a person decides.`;
}

export function LiveChanges({ campaign, changes, numbers, actions, linkFor }: {
  campaign: LiveChangesCampaign;
  changes: CampaignChange[] | null | undefined;
  numbers: Map<number, number>;
  actions: LiveChangesActions;
  linkFor: (href: string) => Record<string, unknown>;
}) {
  const view = liveChangesView(campaign, changes);
  if (view.empty) return null;
  const stepNo = (position: unknown) => numbers.get(Number(position)) ?? Number(position);
  return (
    <section aria-label="Changes on this running campaign" style={{ display: "grid", gap: 10, minWidth: 0 }}>
      {view.proposals.map((change) => (
        <Proposal key={change.id} change={change} step={stepNo(change.detail.step)} actions={actions} linkFor={linkFor} />
      ))}
      {view.liveB.map((b) => (
        <Row key={`b${b.position}`}>
          <span style={{ flex: "1 1 260px", minWidth: 0, fontSize: 13, lineHeight: 1.45, overflowWrap: "anywhere" }}>
            <strong style={{ fontWeight: 600 }}>{`Version B of step ${stepNo(b.position)} is live`}</strong>
            {` for people enrolled since ${formatDate(b.liveFrom)}${b.byAgent ? ". An agent added it." : "."}`}
            <span style={{ display: "block", color: tokens.muted, fontSize: 12.5 }}>{b.subject ? `Subject: ${b.subject}. ` : ""}Undo gives new people A again; people already on B finish on B.</span>
          </span>
          {actions.onUndoVariant ? <Button type="button" variant="secondary" style={{ height: 30, fontSize: 12.5 }} disabled={actions.busy} onClick={() => actions.onUndoVariant!(b.position)}>Undo</Button> : null}
        </Row>
      ))}
      {view.winner ? (
        <Row>
          <span style={{ flex: "1 1 260px", minWidth: 0, fontSize: 13, lineHeight: 1.45 }}>
            <strong style={{ fontWeight: 600 }}>{`Version ${view.winner.toUpperCase()} is the declared winner`}</strong>: new people get only it. Clear it to split new people between A and B again.
          </span>
          {actions.onClearWinner ? <Button type="button" variant="secondary" style={{ height: 30, fontSize: 12.5 }} disabled={actions.busy} onClick={actions.onClearWinner}>Clear winner</Button> : null}
        </Row>
      ) : null}
    </section>
  );
}

function Proposal({ change, step, actions, linkFor }: { change: CampaignChange; step: number; actions: LiveChangesActions; linkFor: (href: string) => Record<string, unknown> }) {
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState("");
  const [yesRef, setYesRef] = useState("");
  const [yesSeen, setYesSeen] = useState(false);
  const detail = change.detail;
  const needsYes = detail.clientYes === true;
  const withReviewer = detail.awaiting === "reviewer";
  const finding = checkFinding(change);
  const preview = bodyPreview(typeof detail.body === "string" ? detail.body : "", 400);
  const issueId = typeof detail.issueId === "string" ? detail.issueId : null;
  const issueLink = issueId ? linkFor(`/issues/${issueId}`) : null;
  const canApprove = !needsYes || (yesRef.trim().length > 0 && yesSeen);
  const colors = tone("warn");
  return (
    <div style={{ display: "grid", gap: 8, padding: "10px 12px", borderRadius: 10, border: `1px solid ${colors.border}`, background: colors.soft, minWidth: 0 }}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <strong style={{ fontSize: 13 }}>{`An agent proposes a new version B of step ${step}`}</strong>
        <Pill tone={withReviewer ? "info" : "warn"}>{withReviewer ? "With the Reviewer first" : "Waiting for a person"}</Pill>
      </div>
      <p style={{ margin: 0, fontSize: 12.5, color: tokens.muted, lineHeight: 1.45 }}>
        It reaches only people enrolled after it goes live, split evenly with A. People already enrolled keep their copy.
        {detail.approver === "owner" ? " Only the company owner decides on this one." : ""}
      </p>
      <dl style={{ margin: 0, display: "grid", gridTemplateColumns: "minmax(64px, auto) minmax(0, 1fr)", gap: "4px 12px", fontSize: 13, lineHeight: 1.45 }}>
        <dt style={{ color: tokens.muted }}>Why</dt>
        <dd style={{ margin: 0, minWidth: 0, overflowWrap: "anywhere" }}>{change.reason || "No reason given."}</dd>
        {typeof detail.subject === "string" && detail.subject ? (<><dt style={{ color: tokens.muted }}>Subject</dt><dd style={{ margin: 0, minWidth: 0, overflowWrap: "anywhere", fontWeight: 600 }}>{detail.subject}</dd></>) : null}
        <dt style={{ color: tokens.muted }}>Text</dt>
        <dd style={{ margin: 0, minWidth: 0, overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{preview.text || "No text."}</dd>
      </dl>
      {finding ? <p style={{ margin: 0, fontSize: 12.5, color: colors.fg }}>{finding}</p> : null}
      {issueLink ? <p style={{ margin: 0, fontSize: 12.5 }}><a {...issueLink} style={{ color: tokens.primary, fontWeight: 600 }}>Open the approval task</a></p> : null}
      {needsYes ? (
        <fieldset style={{ margin: 0, padding: 0, border: 0, display: "grid", gap: 6, minWidth: 0 }}>
          <legend style={{ fontSize: 12.5, color: tokens.muted, padding: 0, marginBottom: 4 }}>Client's yes to this new version</legend>
          <Input aria-label="Where the client said yes to this version" placeholder="Link to the comment or email where the client said yes" style={{ boxSizing: "border-box" }} value={yesRef} onChange={(event) => setYesRef(event.target.value)} />
          <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 13 }}>
            <input type="checkbox" checked={yesSeen} onChange={(event) => setYesSeen(event.target.checked)} style={{ marginTop: 3 }} />
            I have seen the client's written yes
          </label>
        </fieldset>
      ) : null}
      {rejecting ? (
        <div style={{ display: "grid", gap: 8 }}>
          <TextArea aria-label="Why reject it" placeholder="Why not? The agent sees this note." rows={2} value={note} onChange={(event) => setNote(event.target.value)} />
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <Button type="button" variant="secondary" style={{ height: 30, fontSize: 12.5 }} onClick={() => setRejecting(false)}>Cancel</Button>
            <Button type="button" style={{ height: 30, fontSize: 12.5 }} disabled={actions.busy || !note.trim() || !actions.onRejectChange} title={note.trim() ? undefined : "A note is required"} onClick={() => actions.onRejectChange?.(change.id, note.trim())}>Reject</Button>
          </div>
        </div>
      ) : (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <Button
            type="button"
            style={{ height: 30, fontSize: 12.5 }}
            disabled={actions.busy || !canApprove || !actions.onApproveChange}
            title={canApprove ? "Puts it live for people enrolled from now" : "Record the client's yes first"}
            onClick={() => actions.onApproveChange?.(change.id, needsYes ? { clientYesRef: yesRef.trim(), clientYesSeen: yesSeen } : {})}
          >
            Approve
          </Button>
          <Button type="button" variant="secondary" style={{ height: 30, fontSize: 12.5 }} disabled={actions.busy || !actions.onRejectChange} onClick={() => setRejecting(true)}>Reject</Button>
        </div>
      )}
    </div>
  );
}

function Row({ children }: { children: ReactNode }) {
  return (
    <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", padding: "9px 12px", borderRadius: 10, border: `1px solid ${tokens.border}`, minWidth: 0 }}>
      {children}
    </div>
  );
}
