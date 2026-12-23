/**
 * The cold lane on the Mailboxes tab (PAR-22269): how each lane mailbox is doing, with pause and resume, and for a company
 * owner or admin its mail server connection (PAR-22544). Nothing here sends mail.
 */
import { useCallback, useEffect, useState } from "react";
import { Button, EmptyState, Mail, Pill, SectionCard, breakAnywhere, errorText, tokens } from "@partnersinbiz/pib-plugin-ui";
import { useMailboxAction } from "./actions.js";
import { LaneConnectionForm, type LaneConnection, type LaneFormState } from "./lane-connection-form.js";

export interface LaneMailbox {
  id: string;
  address: string;
  status: "active" | "paused" | "removed";
  pauseReason: string | null;
  ceiling: number;
  rampCap: number;
  sendingDay: number;
  capToday: number;
  reservedToday: number;
}

export function ColdLanePanel({ companyId, isAdmin = false }: { companyId: string | null | undefined; isAdmin?: boolean }) {
  const load = useMailboxAction("mailbox.cold-lane");
  const pause = useMailboxAction("mailbox.cold-lane-pause");
  const resume = useMailboxAction("mailbox.cold-lane-resume");
  const loadConnections = useMailboxAction("mailbox.lane-connections");
  const disconnect = useMailboxAction("mailbox.disconnect");
  const remove = useMailboxAction("mailbox.delete-account");
  const [connections, setConnections] = useState<LaneConnection[] | null>(null);
  const [form, setForm] = useState<LaneFormState | null>(null);
  const [rows, setRows] = useState<LaneMailbox[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const out = (await load({})) as { mailboxes: LaneMailbox[] };
      setRows(out.mailboxes.filter((row) => row.status !== "removed"));
      setLoadError("");
    } catch (error) {
      setLoadError(errorText(error));
    }
    if (!isAdmin) return;
    try {
      setConnections(((await loadConnections({})) as { connections: LaneConnection[] }).connections);
      setConnectionError("");
    } catch (error) {
      setConnections(null);
      setConnectionError(errorText(error));
    }
  }, [load, loadConnections, isAdmin]);

  // Once per company: the host may hand out a new action function on every render.
  useEffect(() => {
    setRows(null);
    setConnections(null);
    setForm(null);
    void refresh();
  }, [companyId, isAdmin]);

  const change = async (action: typeof pause, params: Record<string, string>) => {
    setBusy(true);
    setActionError("");
    try {
      await action(params);
    } catch (error) {
      setActionError(errorText(error));
    }
    // Also after a refusal: it usually means the mailbox changed under us.
    await refresh();
    setBusy(false);
  };

  const connectionOf = (address: string) => connections?.find((item) => item.address.trim().toLowerCase() === address) ?? null;
  // A connection whose address left the lane is still shown, so its password can be taken away.
  const outside = (connections ?? []).filter((item) => !(rows ?? []).some((row) => row.address === item.address.trim().toLowerCase()));

  // Without a working sign-in there is nothing to resume: Connect or Edit comes first.
  const canResume = (address: string) => { const item = connectionOf(address); return !item || (item.connected && !item.loginStopReason); };

  const connectionLine = (item: LaneConnection) => (
    <div style={{ fontSize: 12, color: tokens.muted, ...breakAnywhere }}>
      {!item.connected ? "Disconnected: no password is stored" : item.loginStopReason ? `Sign-in stopped: ${item.loginStopReason}. Edit the connection and enter the password again.` : `Connected to ${item.smtpHost} and ${item.imapHost}`}
    </div>
  );
  const connectionButtons = (item: LaneConnection) => item.connected ? (
    <>
      <Button type="button" variant="secondary" disabled={busy} aria-label={`Edit connection of ${item.address}`} onClick={() => setForm({ edit: true, connection: item })}>Edit</Button>
      <Button type="button" variant="secondary" disabled={busy} aria-label={`Disconnect ${item.address}`} onClick={() => {
        if (window.confirm(`Disconnect ${item.address}? Its password is removed and it is paused.`)) void change(disconnect, { accountId: item.accountId });
      }}>Disconnect</Button>
    </>
  ) : (
    <>
      <Button type="button" variant="secondary" disabled={busy} aria-label={`Connect ${item.address}`} onClick={() => setForm({ edit: false, connection: item })}>Connect</Button>
      <Button type="button" variant="secondary" disabled={busy} aria-label={`Delete ${item.address}`} onClick={() => {
        if (window.confirm(`Delete ${item.address} from the Mailbox? Its synced mail is removed from Paperclip. This cannot be undone.`)) void change(remove, { accountId: item.accountId });
      }}>Delete</Button>
    </>
  );

  return (
    <SectionCard title="Cold sending lane" subtitle="Mailboxes kept apart for cold mail. A new day's count starts fresh; each send attempt counts." icon={Mail} actions={isAdmin ? <Button type="button" disabled={busy} onClick={() => setForm({ edit: false, connection: null })}>Connect mailbox</Button> : undefined}>
      <div style={{ display: "grid", gap: 10, minWidth: 0 }}>
        {actionError ? <div role="alert" style={{ fontSize: 13, color: tokens.fg }}><Pill size="sm" tone="bad">Not changed</Pill> {actionError}</div> : null}
        {connectionError ? <div role="alert" style={{ fontSize: 13, color: tokens.fg, ...breakAnywhere }}><Pill size="sm" tone="bad">Connections not loaded</Pill> {connectionError}</div> : null}
        {loadError ? (
          <div role="alert">
            <EmptyState compact icon={Mail} title="The cold lane could not load" description={loadError} action={<Button type="button" variant="secondary" onClick={() => void refresh()}>Try again</Button>} />
          </div>
        ) : null}
        {rows === null ? (
          loadError ? null : <div style={{ fontSize: 13, color: tokens.muted }}>Loading…</div>
        ) : rows.length === 0 ? (
          <EmptyState compact icon={Mail} title="No lane mailboxes" description="No mailbox is in the cold sending lane for this company." />
        ) : (
          rows.map((row) => (
            <div
              key={row.id}
              data-lane-mailbox={row.address}
              style={{ display: "flex", gap: 12, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", padding: "10px 12px", border: `1px solid ${tokens.border}`, borderRadius: 10, minWidth: 0 }}
            >
              <div style={{ display: "grid", gap: 4, minWidth: 0, flex: "1 1 240px" }}>
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", minWidth: 0 }}>
                  <strong style={{ fontSize: 13, ...breakAnywhere }}>{row.address}</strong>
                  <Pill size="sm" tone={row.status === "active" ? "good" : "warn"}>{row.status === "active" ? "Active" : "Paused"}</Pill>
                </div>
                <div style={{ fontSize: 12, color: tokens.muted }}>
                  Sent today {row.reservedToday} of {row.capToday} · Ramp day {row.sendingDay}
                  {row.ceiling < row.rampCap ? ` · limited to ${row.ceiling} a day` : ""}
                </div>
                {row.status === "paused" ? <div style={{ fontSize: 12, ...breakAnywhere }}>Why paused: {row.pauseReason || "no reason recorded"}</div> : null}
                {connectionOf(row.address) ? connectionLine(connectionOf(row.address)!) : null}
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {connectionOf(row.address) ? connectionButtons(connectionOf(row.address)!) : null}
              {row.status === "active" ? (
                <Button type="button" variant="secondary" disabled={busy} aria-label={`Pause ${row.address}`} onClick={() => void change(pause, { id: row.id })}>Pause</Button>
              ) : !canResume(row.address) ? null : (
                <Button type="button" disabled={busy} aria-label={`Resume ${row.address}`} onClick={() => void change(resume, { id: row.id })}>Resume</Button>
              )}
              </div>
            </div>
          ))
        )}
        {rows === null ? null : outside.map((item) => (
          <div
            key={item.accountId}
            data-lane-connection={item.address}
            style={{ display: "flex", gap: 12, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", padding: "10px 12px", border: `1px solid ${tokens.border}`, borderRadius: 10, minWidth: 0 }}
          >
            <div style={{ display: "grid", gap: 4, minWidth: 0, flex: "1 1 240px" }}>
              <strong style={{ fontSize: 13, ...breakAnywhere }}>{item.address}</strong>
              <div style={{ fontSize: 12, color: tokens.muted }}>Not in the lane</div>
              {connectionLine(item)}
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>{connectionButtons(item)}</div>
          </div>
        ))}
      </div>
      <LaneConnectionForm state={form} onClose={() => setForm(null)} onSaved={() => { setForm(null); void refresh(); }} />
    </SectionCard>
  );
}
