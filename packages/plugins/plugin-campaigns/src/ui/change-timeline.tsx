/**
 * The timeline of changes in the Results tab (plan PAR-9192 rev. 2, 5.4; Stage 6): one line per `campaign_changes` row,
 * oldest first, with who, what, why and the numbers it rested on. `campaigns.changes` answers newest first; this reads it
 * the other way. No host hooks.
 */
import { useEffect, useState } from "react";
import { Pill, formatDate, tokens } from "@partnersinbiz/pib-plugin-ui";
import type { CampaignChange } from "../db.js";

export interface ChangesPayload { changes: CampaignChange[] }

const MODE_LABELS: Record<string, string> = { off: "Off", safe: "Safe", full: "Auto" };

function who(proposedBy: string): string {
  if (proposedBy.startsWith("agent:")) return "agent";
  if (proposedBy.startsWith("user:")) return "a person";
  if (proposedBy === "auto") return "automatic pause";
  return "someone";
}

function rate(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const percent = value * 100;
  return `${(percent < 1 && percent > 0 ? percent.toFixed(2) : percent.toFixed(1)).replace(/\.0+$/, "")}%`;
}

function variant(value: unknown): "A" | "B" | null {
  return value === "a" || value === "A" ? "A" : value === "b" || value === "B" ? "B" : null;
}

/** "reply rate 4.1% against 2.6%" for a winner row whose evidence holds both reply rates; null when it does not. */
export function changeNumbers(change: CampaignChange): string | null {
  const rates = change.evidence?.replyRate as { a?: unknown; b?: unknown } | undefined;
  const winner = variant(change.detail.winner);
  if (!rates || !winner) return null;
  const mine = rate(winner === "A" ? rates.a : rates.b);
  const other = rate(winner === "A" ? rates.b : rates.a);
  return mine && other ? `reply rate ${mine} against ${other}` : null;
}

/** One sentence for a change row, without the date. */
export function describeChange(change: CampaignChange): string {
  const actor = who(change.proposedBy);
  const detail = change.detail;
  const step = typeof detail.step === "number" ? ` of step ${detail.step}` : "";
  const label = (value: unknown) => (typeof value === "string" ? MODE_LABELS[value] ?? value : "?");
  let text: string;
  switch (change.kind) {
    case "b_version":
      // The undo writes its own row (Stage 5b): `undoes` names the B version it removed.
      if ("undoes" in detail) return `${actor} undid the B version${step}: new people get A again${change.reason ? `. ${change.reason}` : ""}`;
      text = `${actor} ${change.state === "proposed" ? "proposed" : "added"} a B version${step}`;
      break;
    case "winner":
      text = detail.winner == null ? `${actor} cleared the winner (was version ${variant(detail.before) ?? "?"})` : `${actor} declared version ${variant(detail.winner) ?? "?"} the winner`;
      break;
    case "pause": text = `${actor === "automatic pause" ? "campaign paused (automatic pause)" : `${actor} paused the campaign`}`; break;
    case "resume": text = `${actor} resumed the campaign`; break;
    case "complete": text = `${actor} completed the campaign`; break;
    case "mode": text = `${actor} changed the agent mode from ${label(detail.from)} to ${label(detail.to)}`; break;
    default: text = `${actor} changed the campaign`;
  }
  if (change.state === "rejected") text += " (rejected)";
  else if (change.state === "undone") text += " (undone)";
  const numbers = changeNumbers(change);
  return `${text}${change.reason ? `: ${change.reason}` : ""}${numbers ? `. ${numbers.charAt(0).toUpperCase()}${numbers.slice(1)}` : ""}`;
}

export function ChangeTimeline({ changes }: { changes: CampaignChange[] }) {
  const ordered = [...changes].sort((x, y) => (x.createdAt ?? "").localeCompare(y.createdAt ?? "") || x.id.localeCompare(y.id));
  return (
    <div style={{ display: "grid", gap: 6, minWidth: 0 }}>
      <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
        <strong style={{ fontSize: 13 }}>Changes</strong>
        <Pill tone="neutral">{ordered.length}</Pill>
      </span>
      {ordered.length === 0 ? (
        <p style={{ margin: 0, fontSize: 13, color: tokens.muted, lineHeight: 1.5 }}>No changes yet. Pauses, mode changes, B versions and winners show here.</p>
      ) : (
        <ol aria-label="Timeline of changes" style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}>
          {ordered.map((change) => (
            <li key={change.id} style={{ border: `1px solid ${tokens.border}`, borderRadius: 10, padding: "8px 10px", minWidth: 0 }}>
              <span style={{ display: "block", fontSize: 12, color: tokens.muted }}>{change.createdAt ? formatDate(change.createdAt) : "Date unknown"}</span>
              <span style={{ display: "block", fontSize: 13, overflowWrap: "anywhere" }}>{describeChange(change)}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** Reads the changes once when the tab opens; a failed read says so and leaves the rest of Results alone. */
export function ChangeTimelineLoader({ load }: { load: () => Promise<ChangesPayload> }) {
  const [state, setState] = useState<{ changes: CampaignChange[] } | "failed" | null>(null);
  useEffect(() => {
    let live = true;
    load().then((payload) => { if (live) setState({ changes: payload.changes ?? [] }); }).catch(() => { if (live) setState("failed"); });
    return () => { live = false; };
    // Read once per mount; `load` is a fresh closure on every render of the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (state === "failed") return <p style={{ margin: 0, fontSize: 13, color: tokens.muted }}>The changes could not be read just now.</p>;
  if (!state) return <p style={{ margin: 0, fontSize: 13, color: tokens.muted }}>Reading the changes…</p>;
  return <ChangeTimeline changes={state.changes} />;
}
