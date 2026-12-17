/**
 * "Generate in Studio" (PAR-20665 plan (b), T4b): a person writes a prompt, sees the price and the cap, confirms, and
 * Studio makes the file and links it to this book or pen name. Flow: Estimate, then credits and what is left of the
 * cap, then Confirm, then queued. No polling: the file shows under "Linked here" after Refresh.
 *
 * One Confirm makes one request id, and every retry of that Confirm reuses it, so Studio replays the first result
 * instead of charging twice (Q12). A new id only follows a new estimate. `expectedCredits` is the estimate's price.
 * The panel is hidden until the worker says `studioGenerateFromBooks` is on.
 */
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Button, Modal, Select, TextArea, errorText } from "@partnersinbiz/pib-plugin-ui";
import { useBooksAction } from "./actions.js";
import type { StudioTarget } from "./StudioAssetPicker.js";

interface ModelRow { id: string; label: string }
interface Estimate { creditsEach: number; creditsTotal: number; monthlyCap: number | null; usedThisMonth: number; remaining: number | null }
interface Generated { groupId: string; replayed: boolean; creditsReserved: number }
export interface PenVoice { styleNotes?: string; voiceGuide?: string }

const PART_MAX = 1500;
const muted: CSSProperties = { fontSize: 12, color: "var(--muted-foreground)" };
const row: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", minWidth: 0 };

/** The book's own prompt plus the pen name's style notes and voice guide, each only when written. */
export function composePrompt(base: string, pen?: PenVoice | null): string {
  const part = (label: string, text?: string) => (text?.trim() ? `\n\n${label}: ${text.trim().slice(0, PART_MAX)}` : "");
  return `${base.trim()}${part("Pen name style notes", pen?.styleNotes)}${part("Pen name voice and tone", pen?.voiceGuide)}`;
}

/** One request id per Confirm: `forConfirm` hands out the same id until `reset` (a new estimate) is called. */
export function makeRequestIds(uuid: () => string = () => crypto.randomUUID()) {
  let id: string | null = null;
  return { forConfirm: () => (id ??= uuid()), reset: () => { id = null; } };
}

/** What a person reads for each typed failure. Timeout is "still working", never "Studio is off". */
export function generateErrorText(err: unknown, phase: "estimate" | "confirm" = "confirm"): string {
  const code = (err as { code?: string } | null)?.code ?? "";
  const fallback = errorText(err).replace(/^[a-z_]+:\s*/, "");
  switch (code) {
    case "no_ack": return phase === "estimate" ? "Studio didn't answer in time. Nothing was charged. Press Estimate again in a moment." : "Studio is still working on it. Press Refresh in a moment. Pressing Confirm again will not charge twice.";
    case "cap_exceeded": return `This is over the Studio credit cap. ${fallback}`;
    case "estimate_changed": return "The price changed since the estimate. Press Estimate again to see the new price.";
    case "wrong_client": return "That file belongs to other work than this book or pen name.";
    case "forbidden": case "viewer": return "You can look at Studio from here but not generate. Ask a company owner for member access.";
    case "restricted": return "Your access is restricted to some clients, and this one is not on your list.";
    case "restriction_unknown": case "MEMBER_RESTRICTION_UNAVAILABLE": return "Paperclip couldn't check your access just now, so Studio stays closed. Try again in a moment.";
    case "STUDIO_GENERATE_OFF": return "Generating in Studio from Books is switched off for now. Use the Studio page.";
    case "STUDIO_PERSON_ONLY": return "The Studio panel is for people. Agents use the studio-* tools.";
    case "not_found": return "That book or pen name was not found in this company.";
    case "bad_request": return fallback || "Pick a model and write a prompt first.";
    default: return fallback || "Studio couldn't answer just now. Try again in a moment.";
  }
}

const modelCache = new Map<string, Promise<{ models: ModelRow[]; generateEnabled: boolean }>>();

/** The model list and the switch, read once per company a minute at most. A failure is not cached. */
function useStudioModels(companyId: string) {
  const call = useBooksAction("studio.models");
  const [state, setState] = useState<{ models: ModelRow[]; generateEnabled: boolean } | null>(null);
  useEffect(() => {
    let alive = true;
    let p = modelCache.get(companyId);
    if (!p) {
      p = (call({ companyId }) as Promise<{ models?: ModelRow[]; generateEnabled?: boolean }>)
        .then((o) => ({ models: o.models ?? [], generateEnabled: o.generateEnabled === true }));
      modelCache.set(companyId, p);
      const drop = () => modelCache.delete(companyId);
      void p.then(() => setTimeout(drop, 60_000), drop);
    }
    p.then((v) => { if (alive) setState(v); }).catch(() => { if (alive) setState(null); });
    return () => { alive = false; };
  }, [companyId]);
  return state;
}

export function StudioGenerateButton({ companyId, target, label, basePrompt, pen, name, disabled, onRefresh }: {
  companyId: string; target: StudioTarget; label: string; basePrompt: string; pen?: PenVoice | null; name: string; disabled?: boolean; onRefresh?: () => void;
}) {
  const studio = useStudioModels(companyId);
  const [open, setOpen] = useState(false);
  if (!studio?.generateEnabled || !studio.models.length) return null;
  return (
    <>
      <Button variant="secondary" disabled={disabled} onClick={() => setOpen(true)}>Generate in Studio</Button>
      {open ? <StudioGeneratePanel companyId={companyId} target={target} label={label} basePrompt={basePrompt} pen={pen} name={name} models={studio.models} onRefresh={onRefresh} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function StudioGeneratePanel({ companyId, target, label, basePrompt, pen, name, models, onRefresh, onClose }: {
  companyId: string; target: StudioTarget; label: string; basePrompt: string; pen?: PenVoice | null; name: string; models: ModelRow[]; onRefresh?: () => void; onClose: () => void;
}) {
  const estimateCall = useBooksAction("studio.estimate");
  const generateCall = useBooksAction("studio.generate");
  const [model, setModel] = useState(models[0]!.id);
  const [prompt, setPrompt] = useState(() => composePrompt(basePrompt, pen));
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [done, setDone] = useState<Generated | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"" | "estimate" | "confirm">("");
  const ids = useRef(makeRequestIds()).current;
  const inFlight = useRef(false);
  const request = { model, prompt: prompt.trim(), batchSize: 1, name };

  const edit = <T,>(set: (v: T) => void) => (v: T) => { set(v); setEstimate(null); ids.reset(); setError(""); };

  async function runEstimate() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy("estimate"); setError(""); setEstimate(null); ids.reset();
    try { setEstimate((await estimateCall({ companyId, target, request })) as Estimate); }
    catch (e) { setError(generateErrorText(e, "estimate")); }
    finally { inFlight.current = false; setBusy(""); }
  }

  async function confirm() {
    if (!estimate || inFlight.current) return; // a second press while the first is running does nothing
    inFlight.current = true;
    setBusy("confirm"); setError("");
    try {
      setDone((await generateCall({ companyId, target, request, requestId: ids.forConfirm(), expectedCredits: estimate.creditsTotal })) as Generated);
      ids.reset();
    } catch (e) {
      const code = (e as { code?: string } | null)?.code;
      if (code === "estimate_changed") { setEstimate(null); ids.reset(); }
      setError(generateErrorText(e));
    } finally { inFlight.current = false; setBusy(""); }
  }

  const ready = Boolean(prompt.trim());
  return (
    <Modal open title={`Generate: ${label}`} description="Studio makes the image and links it to this record. It costs Studio credits." onClose={onClose} width={640}
      footer={
        <div style={{ ...row, justifyContent: "space-between" }}>
          <Button variant="secondary" onClick={onClose}>{done ? "Close" : "Cancel"}</Button>
          {done ? <Button onClick={() => onRefresh?.()}>Refresh</Button>
            : estimate ? <Button disabled={busy !== ""} onClick={() => void confirm()}>{busy === "confirm" ? "Sending…" : `Confirm (${estimate.creditsTotal} credits)`}</Button>
            : <Button disabled={!ready || busy !== ""} onClick={() => void runEstimate()}>{busy === "estimate" ? "Estimating…" : "Estimate"}</Button>}
        </div>
      }>
      <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
        {done ? (
          <div role="status" style={{ display: "grid", gap: 6 }}>
            <strong>Queued in Studio.</strong>
            <span style={muted}>{done.replayed ? "This was already sent, so nothing more was charged. " : `${done.creditsReserved} credits reserved. `}Press Refresh in a moment, then find the file under Linked here.</span>
          </div>
        ) : (
          <>
            <label style={{ display: "grid", gap: 4 }}><span style={muted}>Model</span>
              <Select aria-label="Model" value={model} disabled={busy !== ""} onChange={(e) => edit(setModel)(e.target.value)}>
                {models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
              </Select>
            </label>
            <label style={{ display: "grid", gap: 4 }}><span style={muted}>Prompt</span>
              <TextArea aria-label="Prompt" rows={9} value={prompt} disabled={busy !== ""} onChange={(e) => edit(setPrompt)(e.target.value)} />
            </label>
            {estimate ? (
              <div role="status" style={{ display: "grid", gap: 2 }}>
                <strong>{estimate.creditsTotal} credits</strong>
                <span style={muted}>
                  {estimate.remaining === null ? "No monthly cap is set." : `${estimate.remaining} of ${estimate.monthlyCap ?? "?"} credits left this month (${estimate.usedThisMonth} used).`}
                </span>
              </div>
            ) : null}
          </>
        )}
        {error ? <div role="alert" style={{ color: "var(--destructive)", fontSize: 13 }}>{error}</div> : null}
        {error && !done && estimate ? <div style={muted}>Confirm again to retry. It is the same request, so Studio will not charge twice.</div> : null}
      </div>
    </Modal>
  );
}
