/**
 * The owner's outreach rules editor (W1-10, S5), on the Preferences tab. Everyone sees the rules; only the company
 * owner gets the controls. A stricter choice applies at once; a looser one shows "Waiting for your yes" and opens a
 * Cockpit card (the worker decides which is which, this only shows the answer).
 */
import { useCallback, useEffect, useState } from "react";
import { Button, Pill, Section, errorText, tokens } from "@partnersinbiz/pib-plugin-ui";
import type { RulesView } from "../outreach-editor.js";

export type RulesChange = { country: string; regime: string } | { gate: string };
export interface RulesChangeResult {
  status: "applied" | "pending";
  detail: string;
}

export const REGIME_LABEL: Record<string, string> = {
  consent_required: "Consent only",
  corporate_only: "Companies only",
  opt_out: "Until they opt out",
  blocked: "Nobody",
};
const REGIME_TONE: Record<string, "ok" | "info" | "warn" | "bad"> = { opt_out: "warn", corporate_only: "info", consent_required: "ok", blocked: "bad" };
const GATE_HELP: Record<string, string> = {
  off: "Off: campaigns email as they do today.",
  warn: "Warn: everyone still gets it; each running campaign says how many enforce would leave out.",
  enforce: "Enforce: people with no lawful basis for their country are left out.",
};
const small = { height: 28, fontSize: 12 } as const;
const select = { height: 28, fontSize: 12, maxWidth: "100%", borderRadius: 6, border: `1px solid ${tokens.border}`, background: tokens.card, color: tokens.fg } as const;

export function OutreachRulesEditor({ load, change }: { load: () => Promise<RulesView>; change: (input: RulesChange) => Promise<RulesChangeResult> }) {
  const [view, setView] = useState<RulesView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [country, setCountry] = useState("");
  const [regime, setRegime] = useState("consent_required");

  const refresh = useCallback(() => load().then(setView, (e: unknown) => setError(errorText(e))), [load]);
  useEffect(() => void refresh(), [refresh]);

  const run = async (input: RulesChange) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const out = await change(input);
      setNote(out.status === "pending" ? `${out.detail} A card is waiting in the Cockpit.` : out.detail);
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!view) return <Section title="Who campaigns may email">{error ? <p style={{ margin: 0, color: tokens.muted }}>{error}</p> : <p style={{ margin: 0, color: tokens.muted }}>Loading…</p>}</Section>;
  const edit = view.canEdit;
  return (
    <Section title="Who campaigns may email">
      <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
        <p style={{ margin: 0, fontSize: 13, color: tokens.muted }}>
          {edit
            ? "A stricter rule applies at once. A looser one waits for your yes on a Cockpit card. DE, AT and CH stay blocked."
            : "Only the company owner changes these rules."}
        </p>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <strong style={{ fontSize: 13 }}>Email gate</strong>
          {view.gate === null ? <Pill tone="warn">unknown</Pill> : null}
          {(["off", "warn", "enforce"] as const).map((g) => (
            <Button key={g} type="button" style={small} variant={view.gate === g ? "primary" : "secondary"} disabled={!edit || busy || view.gate === g} onClick={() => void run({ gate: g })} aria-pressed={view.gate === g}>{g}</Button>
          ))}
        </div>
        {view.gate ? <p style={{ margin: 0, fontSize: 12, color: tokens.muted }}>{GATE_HELP[view.gate]}</p> : null}

        <div style={{ overflowX: "auto", minWidth: 0 }}>
        <table style={{ borderCollapse: "collapse", fontSize: 13, width: "100%" }}>
          <thead>
            <tr style={{ textAlign: "left", color: tokens.muted }}>
              <th style={{ padding: "4px 6px" }}>Country</th>
              <th style={{ padding: "4px 6px" }}>Rule</th>
              <th style={{ padding: "4px 6px" }}>Default</th>
              {edit ? <th style={{ padding: "4px 6px" }}>Change</th> : null}
            </tr>
          </thead>
          <tbody>
            {view.countries.map((row) => (
              <tr key={row.country} style={{ borderTop: `1px solid ${tokens.border}` }}>
                <td style={{ padding: "6px" }}>{row.country}</td>
                <td style={{ padding: "6px" }}><Pill tone={REGIME_TONE[row.effective]}>{REGIME_LABEL[row.effective]}</Pill>{row.override ? <span style={{ marginLeft: 6, fontSize: 12, color: tokens.muted }}>your rule</span> : null}</td>
                <td style={{ padding: "6px", color: tokens.muted }}>{REGIME_LABEL[row.defaultRegime]}</td>
                {edit ? (
                  <td style={{ padding: "6px" }}>
                    {row.hardBlocked ? <span style={{ fontSize: 12, color: tokens.muted }}>always blocked</span> : (
                      <select aria-label={`Rule for ${row.country}`} style={select} disabled={busy} value={row.override ?? "default"} onChange={(e) => void run({ country: row.country, regime: e.target.value })}>
                        <option value="default">Default</option>
                        {Object.keys(REGIME_LABEL).map((r) => <option key={r} value={r}>{REGIME_LABEL[r]}</option>)}
                      </select>
                    )}
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
        </div>
        <p style={{ margin: 0, fontSize: 12, color: tokens.muted }}>Every other country is blocked until a rule is added.</p>

        {edit ? (
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <input aria-label="Country code" placeholder="FR" maxLength={2} value={country} onChange={(e) => setCountry(e.target.value.toUpperCase())} style={{ ...select, width: 56, padding: "0 8px" }} />
            <select aria-label="Rule for the new country" style={select} value={regime} onChange={(e) => setRegime(e.target.value)}>
              {Object.keys(REGIME_LABEL).map((r) => <option key={r} value={r}>{REGIME_LABEL[r]}</option>)}
            </select>
            <Button type="button" style={small} disabled={busy || !/^[A-Z]{2}$/.test(country)} onClick={() => void run({ country, regime })}>Add rule</Button>
          </div>
        ) : null}

        {view.pending.length > 0 ? (
          <div style={{ display: "grid", gap: 4 }}>
            <strong style={{ fontSize: 13 }}>Waiting for the owner's yes ({view.pending.length})</strong>
            {view.pending.map((p) => (
              <div key={p.id} style={{ fontSize: 13 }}>
                <Pill tone="warn" dot>Waiting</Pill>{" "}
                {p.change.kind === "gate" ? `Email gate ${String(p.change.from)} to ${String(p.change.to)}` : `${String(p.change.country)}: ${REGIME_LABEL[String(p.change.from)] ?? p.change.from} to ${REGIME_LABEL[String(p.change.to)] ?? p.change.to}`}
              </div>
            ))}
          </div>
        ) : null}
        {note ? <p role="status" style={{ margin: 0, fontSize: 13 }}>{note}</p> : null}
        {error ? <p role="alert" style={{ margin: 0, fontSize: 13, color: tokens.destructive }}>{error}</p> : null}
      </div>
    </Section>
  );
}
