/**
 * Render panel (PAR-8316): pick the aspect, render, watch progress, cancel, and open the result.
 * The controller is plain TypeScript with injected actions so polling is tested without React. Every change goes
 * through the editor store (`setProject` ops batch); the UI never builds ffmpeg arguments.
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useHostContext, useHostNavigation } from "@paperclipai/plugin-sdk/ui";
import { Button, ButtonLink, errorText } from "@partnersinbiz/pib-plugin-ui";
import { useStudioAction } from "../action.js";
import type { EditorStore } from "./editor-store.js";
import { ASPECTS, createRenderController, isActive, previewUrl } from "./render-controller.js";

const LABEL: Record<string, string> = { queued: "Waiting in the queue…", rendering: "Rendering…", succeeded: "Done", failed: "Render failed", cancelled: "Cancelled" };
const wrap = { overflowWrap: "anywhere" } as const;

interface QaView {
  verdict: string;
  summary: string;
  flagged: string[];
}

export function RenderPanel({ store }: { store: EditorStore }) {
  const host = useHostContext();
  const nav = useHostNavigation();
  const companyId = host.companyId ?? null;
  const renderAction = useStudioAction("video-edit-render");
  const statusAction = useStudioAction("video-edit-render-status");
  const cancelAction = useStudioAction("video-edit-cancel-render");
  const qaAction = useStudioAction("studio-qa-asset");
  const [qaBusy, setQaBusy] = useState(false);
  const [qaResult, setQaResult] = useState<QaView | null>(null);
  const [qaError, setQaError] = useState<string | null>(null);
  const actions = useRef({ renderAction, statusAction, cancelAction });
  actions.current = { renderAction, statusAction, cancelAction };
  const controller = useMemo(
    () =>
      createRenderController({
        render: (p) => actions.current.renderAction({ companyId, ...p }),
        status: (p) => actions.current.statusAction({ companyId, ...p }),
        cancel: (p) => actions.current.cancelAction({ companyId, ...p }),
      }),
    [companyId],
  );
  useEffect(() => () => controller.dispose(), [controller]);
  const render = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const editor = useSyncExternalStore(store.subscribe, store.getState, store.getState);

  useEffect(() => {
    setQaResult(null);
    setQaError(null);
  }, [render.job?.assetId]);

  const runGeminiQa = async () => {
    const assetId = render.job?.assetId;
    if (!companyId || !assetId || qaBusy) return;
    setQaBusy(true);
    setQaError(null);
    try {
      const out = (await qaAction({ companyId, assetId, preset: "video-qa" })) as {
        qa?: { verdict?: string; summary?: string; failed?: string[]; warned?: string[] };
      };
      setQaResult({
        verdict: String(out.qa?.verdict ?? "done").toUpperCase(),
        summary: String(out.qa?.summary ?? "Gemini Decisions QA finished."),
        flagged: [...(out.qa?.failed ?? []), ...(out.qa?.warned ?? [])],
      });
    } catch (e) {
      setQaError(errorText(e));
    } finally {
      setQaBusy(false);
    }
  };

  const { doc, edit, revision, busy } = editor;
  const active = isActive(render.job?.status);
  const preview = previewUrl(render.job);
  const size = doc?.project.size ?? "9:16";
  return (
    <section aria-label="Render" data-editor-panel="render" style={{ display: "grid", gap: 10, minWidth: 0, border: "1px solid rgba(255,255,255,0.12)", borderRadius: 10, padding: 14, background: "rgba(255,255,255,0.02)" }}>
      <div style={{ fontSize: 12, fontWeight: 600, opacity: 0.85 }}>Export Aspect &amp; Render</div>
      <div role="group" aria-label="Aspect" style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {ASPECTS.map((a) => (
          <Button key={a} aria-pressed={a === size} disabled={busy || active || a === size} onClick={() => void store.applyOps([{ op: "setProject", size: a }])}>
            {a}
          </Button>
        ))}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", minWidth: 0 }}>
        <Button disabled={!edit || revision === null || busy || render.starting || active} onClick={() => edit && revision !== null && void controller.start(edit.id, revision)}>
          {render.starting ? "Starting…" : "Render"}
        </Button>
        {active ? <Button onClick={() => void controller.cancel()}>Cancel</Button> : null}
        {render.job ? <span role="status" style={wrap}>{LABEL[render.job.status] ?? render.job.status}</span> : null}
      </div>
      {render.error ? <div role="alert" style={wrap}>{render.error}</div> : null}
      {render.job?.status === "failed" ? <div role="alert" style={wrap}>{render.job.error || "The render failed."}</div> : null}
      {render.job?.status === "succeeded" ? (
        <div style={{ display: "grid", gap: 8, minWidth: 0 }}>
          {preview ? <video src={preview} controls playsInline style={{ maxWidth: "100%", maxHeight: 320, borderRadius: 8 }} /> : null}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
            {render.job.assetId ? <ButtonLink {...nav.linkProps(`/studio?asset=${encodeURIComponent(render.job.assetId)}`)}>Open in Library</ButtonLink> : null}
            {render.job.assetId ? (
              <Button type="button" variant="secondary" disabled={qaBusy} onClick={() => void runGeminiQa()}>
                {qaBusy ? "Running Gemini QA…" : "✦ Run Gemini QA"}
              </Button>
            ) : null}
          </div>
          {qaError ? <div role="alert" style={{ ...wrap, fontSize: 12, color: "#f87171" }}>{qaError}</div> : null}
          {qaResult ? (
            <div data-render-qa style={{ padding: 10, borderRadius: 8, border: "1px solid rgba(255,255,255,0.14)", background: "rgba(0,0,0,0.28)", fontSize: 12, display: "grid", gap: 4 }}>
              <div>
                <strong>Gemini QA: </strong>
                <span style={{ color: qaResult.verdict === "PASS" ? "#4ade80" : qaResult.verdict === "FAIL" ? "#f87171" : "#fbbf24", fontWeight: 700 }}>
                  {qaResult.verdict}
                </span>
              </div>
              <div style={wrap}>{qaResult.summary}</div>
              {qaResult.flagged.length > 0 ? <div style={{ opacity: 0.8 }}>Flagged: {qaResult.flagged.join(", ")}</div> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
