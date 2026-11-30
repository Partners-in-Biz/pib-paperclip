/**
 * "Reframe" (PAR-10126 T7): in the clip inspector, for a video or overlay clip. Fits the clip to the edit's frame and
 * follows the main face through `video-edit-reframe`, saved in the page's revision like any edit; undo is the Versions list.
 * Logic: reframe-panel.ts.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { usePluginData, useHostContext } from "@paperclipai/plugin-sdk/ui";
import { Button } from "@partnersinbiz/pib-plugin-ui";
import type { MediaClip } from "../../video-edit/timeline.js";
import type { EditorStore } from "./editor-store.js";
import { defaultEngine, frameLabel, hasPositionKeys, type ReframeEngineOption } from "./reframe-panel.js";

export function ReframeButton({ store, clip }: { store: EditorStore; clip: MediaClip }) {
  const { doc, busy } = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const companyId = useHostContext().companyId ?? "";
  const overview = usePluginData<{ providerOptions?: { reframe?: ReframeEngineOption[] } }>("overview", companyId ? { companyId } : undefined);
  const options = overview.data?.providerOptions?.reframe ?? [];
  const [engine, setEngine] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  useEffect(() => setResult(null), [clip.id]);

  const chosen = engine ?? defaultEngine(options);
  const frame = frameLabel(doc);
  const off = busy || working;
  const run = async () => {
    if (off) return;
    setWorking(true);
    setResult(null);
    const out = await store.reframe({ clipId: clip.id, ...(chosen ? { provider: chosen } : {}) });
    if (!alive.current) return;
    setWorking(false);
    // A failure's reason is already the page toast.
    setResult(out.ok ? { ok: true, text: `${out.message ?? "Reframed."} Undo it from Versions.` } : null);
  };
  return (
    <div data-reframe style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, padding: "6px 12px", minWidth: 0, borderTop: "1px solid #8882" }}>
      <strong style={{ flex: "0 0 auto" }}>Reframe</strong>
      <span data-reframe-frame style={{ fontSize: 12, opacity: 0.75, overflowWrap: "anywhere" }}>{frame ? `to ${frame}` : "to the edit's frame"}</span>
      {options.length ? (
        <select aria-label="Reframe engine" value={chosen} disabled={off} onChange={(e) => setEngine(e.target.value)} style={{ minWidth: 0, maxWidth: 160 }}>
          {options.map((o: ReframeEngineOption) => <option key={o.key} value={o.key} disabled={o.configured === false}>{o.label}{o.isDefault ? " (default)" : ""}{o.configured === false ? " (not set up)" : ""}</option>)}
        </select>
      ) : null}
      <Button type="button" data-reframe-run disabled={off} onClick={() => void run()}>{working ? "Reframing…" : "Reframe"}</Button>
      {hasPositionKeys(clip) ? <div data-reframe-replaces style={{ flex: "1 1 100%", fontSize: 12, opacity: 0.8, overflowWrap: "anywhere" }}>Replaces this clip's position animation</div> : null}
      {working ? <div role="status" style={{ flex: "1 1 100%", fontSize: 12, opacity: 0.8 }}>Finding the face. This can take a minute.</div> : null}
      {result ? <div role="status" data-reframe-result style={{ flex: "1 1 100%", fontSize: 12, overflowWrap: "anywhere" }}>{result.text}</div> : null}
    </div>
  );
}
