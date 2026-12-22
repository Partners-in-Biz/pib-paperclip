/**
 * The wave 2 lead sourcing settings (W2-19, PAR-21570), on the Preferences tab beside the outreach rules (W1-10). The data
 * and every write are Prospecting's own actions, called in this person's session. Prospecting decides who may write; this
 * only shows the controls it says are allowed. A part that could not be read shows its error and no controls.
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { Button, Pill, Section, errorText, formatDate, tokens } from "@partnersinbiz/pib-plugin-ui";

type Part<T> = { ok: true; value: T } | { ok: false; error: string };
type Status = "allowed" | "limited" | "refused";
type Mode = "off" | "fixtures" | "live";

export interface SourcePolicyView {
  sourceKey: string;
  status: Status;
  globalStatus: Status;
  allowed: boolean;
  reason: string;
  minIntervalMs: number | null;
  maxPages: number | null;
  mayStoreFields: string[];
  termsCheckedOn: string | null;
  termsAgeDays: number | null;
}

export interface LeadSourcingView {
  canEdit: boolean;
  canSetCap: boolean;
  termsMaxAgeDays: number;
  maxNoticeDays: number;
  policies: Part<SourcePolicyView[]>;
  nativeDiscovery: Part<Mode>;
  noticeWindowDays: Part<number>;
  vendors: Part<Array<{ adapterKey: string; name: string; installed: boolean; enabled: boolean; capCents: number }>>;
  spend: Part<{ capCents: number; spentCents: number }>;
}

/** One Prospecting action. Rejects with the worker's message when it refuses. */
export type ProspectingRun = (action: string, params: Record<string, unknown>) => Promise<unknown>;

const RANK: Record<Status, number> = { refused: 0, limited: 1, allowed: 2 };
const STATUS_LABEL: Record<Status, string> = { allowed: "Allowed", limited: "Limited", refused: "Refused" };
const STATUS_TONE: Record<Status, "ok" | "info" | "bad"> = { allowed: "ok", limited: "info", refused: "bad" };
const MODE_LABEL: Record<Mode, string> = { off: "Off", fixtures: "Test data", live: "Live" };
const MODE_HELP: Record<Mode, string> = {
  off: "Off: no public source is called.",
  fixtures: "Test data: runs use recorded examples. Nothing is called.",
  live: "Live: allowed sources are called, within their limits.",
};
const small = { height: 28, fontSize: 12 } as const;
const field: CSSProperties = { height: 28, fontSize: 12, maxWidth: "100%", minWidth: 0, padding: "0 8px", borderRadius: 6, border: `1px solid ${tokens.border}`, background: tokens.card, color: tokens.fg };
const muted: CSSProperties = { margin: 0, fontSize: 12, color: tokens.muted, overflowWrap: "anywhere" };
const line: CSSProperties = { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", minWidth: 0 };
const item: CSSProperties = { display: "grid", gap: 4, padding: "8px 0", borderTop: `1px solid ${tokens.border}`, minWidth: 0 };

export const rand = (cents: number) => `R${(cents / 100).toLocaleString("en-ZA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Rand typed by a person to whole cents; null when it is not an amount. */
export function toCents(text: string): number | null {
  const clean = text.trim().replace(/^R/i, "").replace(/\s/g, "").replace(",", ".");
  return /^\d{1,6}(\.\d{1,2})?$/.test(clean) ? Math.round(Number(clean) * 100) : null;
}

export function termsAge(policy: Pick<SourcePolicyView, "termsCheckedOn" | "termsAgeDays">): string {
  if (!policy.termsCheckedOn || policy.termsAgeDays === null) return "Terms never checked";
  const days = policy.termsAgeDays;
  return `Terms checked ${days === 0 ? "today" : days === 1 ? "1 day ago" : `${days} days ago`} (${formatDate(policy.termsCheckedOn)})`;
}

function Group({ title, help, children }: { title: string; help?: string; children: ReactNode }) {
  return (
    <div style={{ display: "grid", gap: 8, minWidth: 0 }}>
      <strong style={{ fontSize: 13 }}>{title}</strong>
      {help ? <p style={muted}>{help}</p> : null}
      {children}
    </div>
  );
}

const Unread = ({ error }: { error: string }) => <p role="alert" style={{ ...muted, color: tokens.destructive }}>{error}</p>;

export function LeadSourcingPanel({ run }: { run: ProspectingRun }) {
  const [view, setView] = useState<LeadSourcingView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  const refresh = useCallback(
    () => run("prospecting.settings-view", {}).then((v) => setView(v as LeadSourcingView), (e: unknown) => { setView(null); setError(errorText(e)); }),
    [run],
  );
  useEffect(() => void refresh(), [refresh]);

  /** One write. A new one clears the last message, so the panel never shows more than one. */
  const save: Write["save"] = async (from, action, params, done) => {
    setBusy(true);
    setError(null);
    setResult(null);
    let refused: string | null = null;
    try {
      const out = (await run(action, params)) as { ok?: boolean; error?: string } | null;
      if (out?.ok !== true) refused = out?.error ?? "It was not saved.";
      else await refresh();
    } catch (e) {
      refused = errorText(e);
    } finally {
      setBusy(false);
    }
    setResult({ from, ok: refused === null, text: refused ?? done });
    return refused === null;
  };

  return (
    <Section title="Lead sourcing">
      <div style={{ display: "grid", gap: 16, minWidth: 0 }}>
        {view ? <Controls view={view} busy={busy} write={{ result, save }} /> : error ? null : <p style={muted}>Loading…</p>}
        {error ? <p role="alert" style={{ margin: 0, fontSize: 13, color: tokens.destructive, overflowWrap: "anywhere" }}>{error}</p> : null}
      </div>
    </Section>
  );
}

/** The last save. `from` is the message place of the control that was used. */
interface Result { from: RefObject<HTMLParagraphElement | null>; ok: boolean; text: string }
type Save = (action: string, params: Record<string, unknown>, done: string) => Promise<boolean>;
interface Write { result: Result | null; save: (from: Result["from"], ...args: Parameters<Save>) => Promise<boolean> }

/** A control's save, and its result shown under it. `save` is true only when it was saved. */
function useSave(write: Write): [Save, ReactNode] {
  const place = useRef<HTMLParagraphElement>(null);
  const result = write.result?.from === place ? write.result : null;
  // Once per result: a later render must not pull the page back here.
  useEffect(() => { if (result) place.current?.scrollIntoView?.({ block: "nearest" }); }, [result]);
  const save: Save = (...args) => write.save(place, ...args);
  const shown = result ? (
    <p ref={place} role={result.ok ? "status" : "alert"} style={{ margin: 0, fontSize: 13, overflowWrap: "anywhere", color: result.ok ? tokens.fg : tokens.destructive }}>{result.text}</p>
  ) : null;
  return [save, shown];
}

function Controls({ view, busy, write }: { view: LeadSourcingView; busy: boolean; write: Write }) {
  const { canEdit, canSetCap, nativeDiscovery: mode, spend, policies, vendors, noticeWindowDays } = view;
  const [saveMode, modeResult] = useSave(write);
  return (
    <>
      {canEdit ? null : <p style={muted}>Read only: only a signed-in person changes these.</p>}
      <Group title="Native discovery" help={mode.ok ? MODE_HELP[mode.value] : undefined}>
        {mode.ok ? (
          <div style={line}>
            {(["off", "fixtures", "live"] as const).map((m) => (
              <Button key={m} type="button" style={small} variant={mode.value === m ? "primary" : "secondary"} aria-pressed={mode.value === m} disabled={!canEdit || busy || mode.value === m}
                onClick={() => {
                  if (m === "live" && !window.confirm("Switch native discovery to live? Allowed public sources will be called.")) return;
                  void saveMode("prospecting.set-native-discovery", { mode: m }, `Native discovery is ${MODE_LABEL[m].toLowerCase()}.`);
                }}>
                {MODE_LABEL[m]}
              </Button>
            ))}
          </div>
        ) : <Unread error={mode.error} />}
        {modeResult}
      </Group>

      <Group title="Pilot spend" help="One cap for all paid lead data. Only the company owner sets it.">
        {spend.ok ? <Spend spend={spend.value} canEdit={canEdit} canSetCap={canSetCap} busy={busy} write={write} /> : <Unread error={spend.error} />}
      </Group>

      <Group title="Sources" help={`A company rule can only be stricter than the standard one. A source is refused when its terms were checked more than ${view.termsMaxAgeDays} days ago.`}>
        {policies.ok ? (
          policies.value.length === 0 ? <p style={muted}>No sources are set up.</p> : (
            <div>{policies.value.map((p) => <Source key={p.sourceKey} policy={p} maxAge={view.termsMaxAgeDays} canEdit={canEdit} busy={busy} write={write} />)}</div>
          )
        ) : <Unread error={policies.error} />}
      </Group>

      <Group title="Paid vendors" help="Off by default. A vendor runs only when it is on, has a cap above R0 and native discovery is live.">
        {vendors.ok ? (
          vendors.value.length === 0 ? <p style={muted}>No vendor is installed.</p> : (
            <div>{vendors.value.map((v) => <Vendor key={v.adapterKey} vendor={v} canEdit={canEdit} busy={busy} write={write} />)}</div>
          )
        ) : <Unread error={vendors.error} />}
      </Group>

      <Group title="Notice window" help={`Days a person with no email address is kept before we delete them. At most ${view.maxNoticeDays}.`}>
        {noticeWindowDays.ok ? <Notice days={noticeWindowDays.value} max={view.maxNoticeDays} canEdit={canEdit} busy={busy} write={write} /> : <Unread error={noticeWindowDays.error} />}
      </Group>
    </>
  );
}

function Spend({ spend, canEdit, canSetCap, busy, write }: { spend: { capCents: number; spentCents: number }; canEdit: boolean; canSetCap: boolean; busy: boolean; write: Write }) {
  const [cap, setCap] = useState("");
  const [amount, setAmount] = useState("");
  const [source, setSource] = useState("");
  const [what, setWhat] = useState("");
  const capCents = toCents(cap);
  const paid = toCents(amount);
  const [saveCap, capResult] = useSave(write);
  const [savePurchase, purchaseResult] = useSave(write);
  return (
    <>
      <p style={{ margin: 0, fontSize: 13, overflowWrap: "anywhere" }}>
        <strong>{rand(spend.spentCents)}</strong> used of a <strong>{rand(spend.capCents)}</strong> cap.{" "}
        {spend.spentCents >= spend.capCents ? <Pill tone="warn">Paid calls stopped</Pill> : null}
      </p>
      {canSetCap ? (
        <div style={line}>
          <input aria-label="New spend cap in rand" placeholder="Cap in rand" inputMode="decimal" value={cap} onChange={(e) => setCap(e.target.value)} style={{ ...field, width: 110 }} />
          <Button type="button" style={small} disabled={busy || capCents === null}
            onClick={() => {
              if (window.confirm(`Set the pilot spend cap to ${rand(capCents!)}?`)) void saveCap("prospecting.set-spend-cap", { capCents }, "Spend cap saved.").then((ok) => ok && setCap(""));
            }}>
            Set cap
          </Button>
        </div>
      ) : null}
      {capResult}
      {canEdit ? (
        <div style={line}>
          <input aria-label="Source of the purchase" placeholder="Source, e.g. native:cipc" value={source} onChange={(e) => setSource(e.target.value)} style={{ ...field, flex: "1 1 170px" }} />
          <input aria-label="What was bought" placeholder="What was bought" value={what} onChange={(e) => setWhat(e.target.value)} style={{ ...field, flex: "1 1 160px" }} />
          <input aria-label="Amount paid in rand" placeholder="Rand" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} style={{ ...field, width: 80 }} />
          <Button type="button" style={small} variant="secondary" disabled={busy || !paid || !source.trim() || !what.trim()}
            onClick={() => {
              if (window.confirm(`Record ${rand(paid!)} as already paid?`)) void savePurchase("prospecting.record-spend", { sourceKey: source.trim(), amountMinor: paid, note: what.trim() }, "Purchase recorded.").then((ok) => { if (ok) { setAmount(""); setWhat(""); } });
            }}>
            Record a purchase
          </Button>
        </div>
      ) : null}
      {purchaseResult}
    </>
  );
}

function Source({ policy, maxAge, canEdit, busy, write }: { policy: SourcePolicyView; maxAge: number; canEdit: boolean; busy: boolean; write: Write }) {
  const stale = policy.termsAgeDays === null || policy.termsAgeDays > maxAge;
  // The action stores what it is sent: the limits in force go with every change, so none of them is widened by leaving it out.
  const [send, result] = useSave(write);
  const save = (change: Record<string, unknown>, done: string) =>
    send("prospecting.set-source-policy", { sourceKey: policy.sourceKey, status: policy.status, minIntervalMs: policy.minIntervalMs, maxPages: policy.maxPages, mayStoreFields: policy.mayStoreFields, ...change }, done);
  return (
    <div style={item}>
      <div style={line}>
        <strong style={{ fontSize: 13, flex: "1 1 100%", minWidth: 0, overflowWrap: "anywhere" }}>{policy.sourceKey}</strong>
        {/* The effective state: a source whose terms lapsed is not shown as allowed. */}
        {policy.allowed || policy.status === "refused" ? <Pill tone={STATUS_TONE[policy.status]}>{STATUS_LABEL[policy.status]}</Pill> : <Pill tone="bad">Refused now</Pill>}
        {canEdit && policy.globalStatus !== "refused" ? (
          <>
            <label style={{ ...muted, display: "flex", gap: 4, alignItems: "center" }}>
              Rule
              <select aria-label={`Rule for ${policy.sourceKey}`} style={field} disabled={busy} value={policy.status} onChange={(e) => void save({ status: e.target.value }, `${policy.sourceKey} is ${e.target.value}.`)}>
                {(Object.keys(STATUS_LABEL) as Status[]).filter((s) => RANK[s] <= RANK[policy.globalStatus]).map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
              </select>
            </label>
            <Button type="button" style={small} variant="secondary" disabled={busy || policy.termsAgeDays === 0}
              onClick={() => {
                if (window.confirm(`Confirm that you read the current terms of ${policy.sourceKey} today and they still allow this use.`)) {
                  void save({ termsCheckedOn: new Date().toISOString().slice(0, 10) }, `Terms of ${policy.sourceKey} marked as checked today.`);
                }
              }}>
              I checked the terms
            </Button>
          </>
        ) : null}
      </div>
      <p style={muted}>
        <span style={stale ? { color: tokens.destructive } : undefined}>{termsAge(policy)}</span>
        {policy.allowed || policy.status === "refused" ? "" : `. ${policy.reason}`}
      </p>
      {result}
    </div>
  );
}

function Vendor({ vendor, canEdit, busy, write }: { vendor: { adapterKey: string; name: string; installed: boolean; enabled: boolean; capCents: number }; canEdit: boolean; busy: boolean; write: Write }) {
  const [cap, setCap] = useState("");
  const capCents = toCents(cap);
  const [send, result] = useSave(write);
  const save = (change: { enabled: boolean; capCents?: number }, done: string) => send("prospecting.set-adapter-setting", { adapterKey: vendor.adapterKey, ...change }, done);
  return (
    <div style={item}>
      <div style={line}>
        <strong style={{ fontSize: 13, flex: "1 1 160px", minWidth: 0, overflowWrap: "anywhere" }}>{vendor.name}</strong>
        <Pill tone={vendor.enabled ? "warn" : "info"}>{vendor.enabled ? "On" : "Off"}</Pill>
        <span style={muted}>{rand(vendor.capCents)} a run{vendor.installed ? "" : ", not installed"}</span>
      </div>
      {canEdit ? (
        <div style={line}>
          {vendor.installed || vendor.enabled ? (
            <Button type="button" style={small} variant="secondary" disabled={busy} onClick={() => void save({ enabled: !vendor.enabled }, `${vendor.name} is ${vendor.enabled ? "off" : "on"}.`)}>
              {vendor.enabled ? "Turn off" : "Turn on"}
            </Button>
          ) : null}
          {vendor.installed ? (
            <>
              <input aria-label={`Cap per run for ${vendor.name} in rand`} placeholder="Cap a run" inputMode="decimal" value={cap} onChange={(e) => setCap(e.target.value)} style={{ ...field, width: 100 }} />
              <Button type="button" style={small} variant="secondary" disabled={busy || capCents === null} onClick={() => void save({ enabled: vendor.enabled, capCents: capCents! }, "Vendor cap saved.").then((ok) => ok && setCap(""))}>
                Set cap
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
      {result}
    </div>
  );
}

function Notice({ days, max, canEdit, busy, write }: { days: number; max: number; canEdit: boolean; busy: boolean; write: Write }) {
  const [value, setValue] = useState(String(days));
  const next = Number(value);
  const valid = Number.isInteger(next) && next >= 1 && next <= max && next !== days;
  const [save, result] = useSave(write);
  if (!canEdit) return <p style={{ margin: 0, fontSize: 13 }}>{days} days</p>;
  return (
    <>
    <div style={line}>
      <input aria-label="Notice window in days" type="number" min={1} max={max} value={value} onChange={(e) => setValue(e.target.value)} style={{ ...field, width: 72 }} />
      <span style={muted}>days</span>
      <Button type="button" style={small} variant="secondary" disabled={busy || !valid}
        onClick={() => {
          if (next > days || window.confirm(`Keep people for ${next} days? Anyone already older than that is deleted at the next purge.`)) {
            void save("prospecting.set-notice-window", { days: next }, "Notice window saved.");
          }
        }}>
        Save
      </Button>
    </div>
    {result}
    </>
  );
}
