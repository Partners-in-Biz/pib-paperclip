/**
 * "Cut out onto a colour or picture" (PAR-10126 T14): in the clip inspector, for a video clip. Starts a background
 * removal (`video-edit-remove-background`) with the chosen engine (Fast or Fine, PAR-15819), follows the job's status,
 * lets you cancel while it waits or runs, then "Use cut-out" puts it on the clip (saved in the page's revision; undo is
 * Versions) or "Change background" composes the stored cut-out over another colour or picture. Logic: matte-panel.ts;
 * calls: editor-store.ts.
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { usePluginData, useHostContext } from "@paperclipai/plugin-sdk/ui";
import { Button } from "@partnersinbiz/pib-plugin-ui";
import type { MediaClip } from "../../video-edit/timeline.js";
import type { EditorStore } from "./editor-store.js";
import { clientParam } from "./AddClipDialog.js";
import { backgroundValue, DEFAULT_COLOUR, ENGINE_HINT, isFinished, isOpen, statusLine, type CutOutJob, type MatteEngineOption } from "./matte-panel.js";
import { defaultEngine } from "./reframe-panel.js";

const POLL_MS = 3000;
interface PictureAsset { id: string; name: string; kind: string; status?: string }

export function MatteButton({ store, clip }: { store: EditorStore; clip: MediaClip }) {
  const { edit, busy } = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const companyId = useHostContext().companyId ?? "";
  const client = (edit as { client?: { kind?: string | null; id?: string | null } | null } | null)?.client ?? null;
  const [mode, setMode] = useState<"colour" | "picture">("colour");
  const [colour, setColour] = useState(DEFAULT_COLOUR);
  const [pictureId, setPictureId] = useState("");
  const overview = usePluginData<{ providerOptions?: { matting?: MatteEngineOption[] } }>("overview", companyId ? { companyId } : undefined);
  const engines = overview.data?.providerOptions?.matting ?? [];
  const [engine, setEngine] = useState<string | null>(null);
  const chosen = engine ?? defaultEngine(engines);
  /** The engine the current job runs with (the choice can change after it starts). */
  const [jobEngine, setJobEngine] = useState<string | undefined>(undefined);
  const [jobId, setJobId] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [used, setUsed] = useState(false);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  useEffect(() => { setJobId(null); setUsed(false); }, [clip.id]);

  const pictures = usePluginData<{ assets: PictureAsset[] }>(
    "assets",
    useMemo(() => (companyId ? { companyId, client: clientParam(client), limit: 100, kind: "image" } : undefined), [companyId, client?.kind, client?.id]), // eslint-disable-line react-hooks/exhaustive-deps
  );
  const choices = (pictures.data?.assets ?? []).filter((a: PictureAsset) => a.kind === "image" && a.status !== "archived");
  const gens = usePluginData<{ generations: CutOutJob[] }>("generations", jobId && companyId ? { companyId, groupIds: [jobId] } : undefined);
  const job = jobId ? gens.data?.generations?.find((g: CutOutJob) => g.id === jobId) ?? null : null;
  const status = job?.status;
  const open = jobId !== null && (job === null || isOpen(status));
  const refresh = gens.refresh;
  useEffect(() => {
    if (!jobId || isFinished(status)) return;
    const timer = setInterval(() => refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [jobId, status, refresh]);

  const background = backgroundValue(mode, colour, pictureId);
  const off = busy || working;
  const act = async (call: () => Promise<boolean | string | null>) => {
    if (off) return;
    setWorking(true);
    await call();
    if (alive.current) setWorking(false);
  };
  const start = () => act(async () => {
    if (!background) return null;
    setUsed(false);
    const id = await store.startCutOut({ clipId: clip.id, background, ...(chosen ? { provider: chosen } : {}) });
    if (alive.current && id) {
      setJobId(id);
      setJobEngine(chosen || undefined);
    }
    return id;
  });
  const use = () => act(async () => {
    const ok = jobId ? await store.useCutOut({ clipId: clip.id, generationId: jobId }) : false;
    if (alive.current && ok) setUsed(true);
    return ok;
  });
  const change = () => act(async () => {
    const ok = jobId && background ? await store.changeBackground({ generationId: jobId, background }) : false;
    if (ok) { setUsed(false); refresh(); }
    return ok;
  });
  const cancel = () => act(async () => {
    const ok = jobId ? await store.cancelCutOut({ generationId: jobId }) : false;
    if (ok) refresh();
    return ok;
  });

  const ready = status === "succeeded" && Boolean(job?.assetId);
  return (
    <div data-matte style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, padding: "6px 12px", minWidth: 0, borderTop: "1px solid #8882" }}>
      <strong style={{ flex: "0 0 auto" }}>Cut out onto a colour or picture</strong>
      {engines.length > 1 ? <div data-matte-hint style={{ flex: "1 1 100%", fontSize: 12, opacity: 0.8, overflowWrap: "anywhere" }}>{ENGINE_HINT}</div> : null}
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, flex: "1 1 100%", minWidth: 0 }}>
        {engines.length > 1 ? (
          <select aria-label="Cut-out engine" data-matte-engine value={chosen} disabled={off || open} onChange={(e) => setEngine(e.target.value)} style={{ minWidth: 0, maxWidth: 200 }}>
            {engines.map((o: MatteEngineOption) => <option key={o.key} value={o.key} disabled={o.configured === false} title={o.qualityNote}>{o.label}{o.isDefault ? " (default)" : ""}{o.configured === false ? " (not set up)" : ""}</option>)}
          </select>
        ) : null}
        <select aria-label="Cut-out background" value={mode} disabled={off || open} onChange={(e) => setMode(e.target.value as "colour" | "picture")} style={{ minWidth: 0 }}>
          <option value="colour">Colour</option>
          <option value="picture">Picture</option>
        </select>
        {mode === "colour" ? (
          <input type="color" aria-label="Background colour" value={/^#[0-9A-Fa-f]{6}$/.test(colour) ? colour : DEFAULT_COLOUR} disabled={off || open} onChange={(e) => setColour(e.target.value)} />
        ) : (
          <select aria-label="Background picture" value={pictureId} disabled={off || open} onChange={(e) => setPictureId(e.target.value)} style={{ minWidth: 0, maxWidth: 200 }}>
            <option value="">{choices.length ? "Pick a picture" : "No pictures in the library"}</option>
            {choices.map((a: PictureAsset) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        )}
        {!jobId || status === "failed" || status === "cancelled" ? (
          <Button type="button" data-matte-start disabled={off || !background} onClick={() => void start()}>{status === "failed" || status === "cancelled" ? "Try again" : "Cut out"}</Button>
        ) : null}
        {open ? <Button type="button" data-matte-cancel disabled={working} onClick={() => void cancel()}>Cancel</Button> : null}
        {ready ? <Button type="button" data-matte-use disabled={off} onClick={() => void use()}>Use cut-out</Button> : null}
        {ready ? <Button type="button" data-matte-change disabled={off || !background} onClick={() => void change()}>Change background</Button> : null}
      </div>
      {jobId ? <div role="status" data-matte-status style={{ flex: "1 1 100%", fontSize: 12, opacity: 0.85, overflowWrap: "anywhere" }}>{job ? statusLine(job, jobEngine) : "Starting…"}</div> : null}
      {used ? <div role="status" data-matte-used style={{ flex: "1 1 100%", fontSize: 12, overflowWrap: "anywhere" }}>The cut-out is on the clip. Undo it from Versions.</div> : null}
    </div>
  );
}
