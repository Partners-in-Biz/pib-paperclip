/**
 * The cold lane on the Mailboxes tab (PAR-22269): how each lane mailbox is doing, with pause and resume. It uses the S5-03 actions
 * and nothing here sends mail.
 */
import { useCallback, useEffect, useState } from "react";
import { Button, EmptyState, Mail, Pill, SectionCard, breakAnywhere, errorText, tokens } from "@partnersinbiz/pib-plugin-ui";
import { useMailboxAction } from "./actions.js";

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

export function ColdLanePanel({ companyId }: { companyId: string | null | undefined }) {
  const load = useMailboxAction("mailbox.cold-lane");
  const pause = useMailboxAction("mailbox.cold-lane-pause");
  const resume = useMailboxAction("mailbox.cold-lane-resume");
  const [rows, setRows] = useState<LaneMailbox[] | null>(null);
  const [loadError, setLoadError] = useState("");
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
  }, [load]);

  // Once per company: the host may hand out a new action function on every render.
  useEffect(() => {
    setRows(null);
    void refresh();
  }, [companyId]);

  const change = async (action: typeof pause, id: string) => {
    setBusy(true);
    setActionError("");
    try {
      await action({ id });
    } catch (error) {
      setActionError(errorText(error));
    }
    // Also after a refusal: it usually means the mailbox changed under us.
    await refresh();
    setBusy(false);
  };

  return (
    <SectionCard title="Cold sending lane" subtitle="Mailboxes kept apart for cold mail. A new day's count starts fresh; each send attempt counts." icon={Mail}>
      <div style={{ display: "grid", gap: 10, minWidth: 0 }}>
        {actionError ? <div role="alert" style={{ fontSize: 13, color: tokens.fg }}><Pill size="sm" tone="bad">Not changed</Pill> {actionError}</div> : null}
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
              </div>
              {row.status === "active" ? (
                <Button type="button" variant="secondary" disabled={busy} aria-label={`Pause ${row.address}`} onClick={() => void change(pause, row.id)}>Pause</Button>
              ) : (
                <Button type="button" disabled={busy} aria-label={`Resume ${row.address}`} onClick={() => void change(resume, row.id)}>Resume</Button>
              )}
            </div>
          ))
        )}
      </div>
    </SectionCard>
  );
}
