/**
 * The `studio-editor` page (PAR-8313, upgraded to Modern 3-Pane NLE Studio):
 * - Top bar: Ask Agent (1-click Paperclip issue handoff pre-filled with Edit ID), Style Lab, Brand Kit,
 *   Save Template, Remove Silences, Export shortcut, Delete.
 * - 3-pane NLE workspace:
 *     Left:   StudioToolsRail (Pixabay/Pexels Stock, Gemini & Higgsfield AI Gen, 12 Motion Cards, Media, SFX)
 *     Center: Player dark theater stage with 1-click Aspect Ratio (9:16/16:9/1:1/4:5), Fill/Fit, Auto-Reframe
 *     Right:  Tabbed Inspector (Clip Inspector | Export & Gemini QA | Versions)
 * - Bottom dock: Full-width visual multi-track Timeline (Video, Overlay, Text, Captions, Audio/Voiceover/Music/SFX).
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useHostContext, useHostLocation, useHostNavigation, usePluginData, type PluginPageProps } from "@paperclipai/plugin-sdk/ui";
import { Button, ButtonLink, EmptyState, errorText, Page, PageMessage } from "@partnersinbiz/pib-plugin-ui";
import { useStudioAction } from "../action.js";
import { issuePath } from "../GiveToAgent.js";
import { clipCount, createEditorStore, type EditorApi } from "./editor-store.js";
import { Player } from "./Player.js";
import { Timeline } from "./Timeline.js";
import { ClipInspector } from "./ClipInspector.js";
import { createKeyHistory, docLength, formatTime } from "./timeline-view.js";
import { SilenceButton } from "./SilenceDialog.js";
import { StyleLabButton } from "./StyleLabModal.js";
import { ApplyBrandKitButton } from "./ApplyBrandKit.js";
import { SaveAsTemplateButton } from "./SaveAsTemplate.js";
import { RenderPanel } from "./RenderPanel.js";
import { VersionsPanel } from "./VersionsPanel.js";
import { AskAgentButton, type EditorAgentOption } from "./GiveEditToAgent.js";
import { StudioToolsRail, type RailModel } from "./StudioToolsRail.js";
import { StudioAgentChat } from "../StudioAgentChat.js";

type RightTab = "chat" | "inspect" | "export" | "versions";

interface EditorOverview {
  agents?: EditorAgentOption[];
  models?: RailModel[];
  unavailableModels?: Array<{ id: string; label: string; kind: "image" | "video"; note: string }>;
  geminiWrite?: boolean;
  stockProviders?: { pexels: boolean; pixabay: boolean };
}

const rightTabBtn = (on: boolean) =>
  ({
    padding: "6px 8px",
    borderRadius: 7,
    border: "none",
    fontSize: 11,
    fontWeight: on ? 600 : 500,
    cursor: "pointer",
    color: on ? "#fff" : "rgba(255,255,255,0.68)",
    background: on ? "rgba(139, 92, 246, 0.38)" : "transparent",
    whiteSpace: "nowrap" as const,
  }) as const;

export function StudioEditorPage({ context }: PluginPageProps) {
  const host = useHostContext();
  const companyId = context.companyId ?? host.companyId ?? null;
  const { search } = useHostLocation();
  const editId = new URLSearchParams(search).get("edit");
  const nav = useHostNavigation();
  const getAction = useStudioAction("video-edit-get");
  const deleteAction = useStudioAction("video-edit-delete");
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [rightTab, setRightTab] = useState<RightTab>("chat");
  const [createdIssue, setCreatedIssue] = useState<{ id: string; identifier: string | null } | null>(null);
  const opsAction = useStudioAction("video-edit-apply-ops");
  const captionAction = useStudioAction("video-edit-caption");
  const reframeAction = useStudioAction("video-edit-reframe");
  const removeBgAction = useStudioAction("video-edit-remove-background");
  const useCutOutAction = useStudioAction("video-edit-use-cut-out");
  const changeBgAction = useStudioAction("video-edit-change-background");
  const cancelMatteAction = useStudioAction("video-edit-cancel-matte");
  const voiceoverAction = useStudioAction("video-edit-voiceover");
  const musicAction = useStudioAction("video-edit-music");

  const overview = usePluginData<EditorOverview>("overview", companyId ? { companyId } : undefined);

  // Actions go through refs so the store is built once per company, not once per render.
  const actions = useRef({ getAction, opsAction, captionAction, reframeAction, removeBgAction, useCutOutAction, changeBgAction, cancelMatteAction, voiceoverAction, musicAction });
  actions.current = { getAction, opsAction, captionAction, reframeAction, removeBgAction, useCutOutAction, changeBgAction, cancelMatteAction, voiceoverAction, musicAction };
  const store = useMemo(() => {
    const api: EditorApi = {
      get: (id) => actions.current.getAction({ companyId, editId: id }),
      applyOps: (p) => actions.current.opsAction({ companyId, ...p }),
      caption: (p) => actions.current.captionAction({ companyId, ...p }),
      reframe: (p) => actions.current.reframeAction({ companyId, ...p }),
      removeBackground: (p) => actions.current.removeBgAction({ companyId, ...p }),
      useCutOut: (p) => actions.current.useCutOutAction({ companyId, ...p }),
      changeBackground: (p) => actions.current.changeBgAction({ companyId, ...p }),
      cancelMatte: (p) => actions.current.cancelMatteAction({ companyId, ...p }),
      voiceover: (p) => actions.current.voiceoverAction({ companyId, ...p }),
      music: (p) => actions.current.musicAction({ companyId, ...p }),
    };
    return createEditorStore(api);
  }, [companyId]);
  // Key changes from the inspector and the timeline markers share one undo list per edit (PAR-8451).
  const keyHistory = useMemo(() => createKeyHistory(), [store, editId]);
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  useEffect(() => {
    if (companyId) void store.load(editId);
  }, [store, editId, companyId]);

  // Automatically bring the Clip Inspector to the front when a clip is selected on the timeline.
  useEffect(() => {
    if (state.selectedClipId) setRightTab("inspect");
  }, [state.selectedClipId]);

  if (!companyId) return <Page accent="studio" title="Video editor" description="Pick a company first.">{null}</Page>;
  const title = state.edit?.title || "Video editor";
  const remove = async () => {
    if (!editId || !window.confirm(`Delete "${title}"? Its timeline and saved versions are removed for everyone. Videos it already rendered stay in the library. This can't be undone.`)) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteAction({ companyId, editId });
      nav.navigate("/studio");
    } catch (err) {
      setDeleteError(errorText(err));
      setDeleting(false);
    }
  };
  const message = deleteError ?? state.toast ?? undefined;
  const metaLine = state.doc
    ? `${state.doc.project.size} · ${state.doc.project.width}×${state.doc.project.height} · ${state.doc.project.fps}fps · ${clipCount(state.doc)} clip${clipCount(state.doc) === 1 ? "" : "s"} · ${formatTime(docLength(state.doc))}`
    : "Cut, caption and polish a video, then render it.";
  const deleteButton = state.status === "ready" ? <Button variant="secondary" disabled={deleting} onClick={() => void remove()}>{deleting ? "Deleting…" : "Delete"}</Button> : null;

  return (
    <Page
      accent="studio"
      title={title}
      description={metaLine}
      message={message}
      messageTone="warning"
      actions={
        <>
          {state.status === "ready" ? (
            <>
              <Button type="button" variant="primary" onClick={() => setRightTab("chat")}>✦ Agent Chat</Button>
              <AskAgentButton store={store} agents={overview.data?.agents} onCreated={setCreatedIssue} />
              <StyleLabButton store={store} />
              <ApplyBrandKitButton store={store} />
              <SaveAsTemplateButton store={store} />
              <SilenceButton store={store} />
              <Button type="button" variant="secondary" onClick={() => setRightTab("export")}>Export</Button>
            </>
          ) : null}
          {state.toast ? <Button onClick={store.dismissToast}>Dismiss</Button> : null}
          {deleteButton}
        </>
      }
    >
      <style>{`
        [data-nle-grid] {
          display: grid;
          grid-template-columns: minmax(270px, 315px) minmax(0, 1fr) minmax(280px, 330px);
          gap: 12px;
          align-items: start;
          min-width: 0;
        }
        @media (max-width: 1160px) {
          [data-nle-grid] {
            grid-template-columns: minmax(260px, 310px) minmax(0, 1fr);
          }
          [data-nle-right] {
            grid-column: 1 / -1;
          }
        }
        @media (max-width: 820px) {
          [data-nle-grid] {
            grid-template-columns: minmax(0, 1fr);
          }
        }
      `}</style>
      {createdIssue ? (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, padding: "8px 12px", borderRadius: 8, border: "1px solid rgba(167,139,250,0.45)", background: "rgba(139,92,246,0.14)", fontSize: 12, marginBottom: 8 }}>
          <span>Handed off to agent{createdIssue.identifier ? ` (${createdIssue.identifier})` : ""}. Refresh this editor once the agent finishes to see the updated timeline.</span>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <ButtonLink {...nav.linkProps(issuePath(createdIssue))}>Open task</ButtonLink>
            <Button type="button" variant="secondary" onClick={() => setCreatedIssue(null)}>Dismiss</Button>
          </div>
        </div>
      ) : null}
      {state.status === "idle" || state.status === "loading" ? <PageMessage message="Loading the video…" /> : null}
      {state.status === "error" ? <EmptyState title="This video can't be opened" description={state.error ?? "Try again."} /> : null}
      {state.status === "ready" ? (
        <div data-editor-ready style={{ display: "grid", gap: 12, minWidth: 0 }}>
          {clipCount(state.doc) === 0 ? <PageMessage message="This edit is empty. Use Stock, AI Gen (Gemini / Higgsfield), Motion GFX, or Media on the left to add clips." /> : null}
          <div data-nle-grid>
            <StudioToolsRail
              store={store}
              models={overview.data?.models}
              unavailableModels={overview.data?.unavailableModels}
              geminiWrite={overview.data?.geminiWrite}
              stockProviders={overview.data?.stockProviders}
            />
            <div style={{ display: "grid", gap: 10, minWidth: 0 }}>
              <Player store={store} />
            </div>
            <aside data-nle-right aria-label="Agent chat, inspector and export" style={{ display: "flex", flexDirection: "column", gap: 10, background: "rgba(255,255,255,0.025)", border: "1px solid rgba(255,255,255,0.1)", borderRadius: 12, padding: 10, minWidth: 0, maxHeight: 560, overflow: "hidden" }}>
              <div role="tablist" aria-label="Inspector panels" style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 4, background: "rgba(0,0,0,0.28)", padding: 4, borderRadius: 9 }}>
                <button type="button" role="tab" aria-selected={rightTab === "chat"} data-right-tab="chat" onClick={() => setRightTab("chat")} style={rightTabBtn(rightTab === "chat")}>
                  Agent
                </button>
                <button type="button" role="tab" aria-selected={rightTab === "inspect"} data-right-tab="inspect" onClick={() => setRightTab("inspect")} style={rightTabBtn(rightTab === "inspect")}>
                  Inspect
                </button>
                <button type="button" role="tab" aria-selected={rightTab === "export"} data-right-tab="export" onClick={() => setRightTab("export")} style={rightTabBtn(rightTab === "export")}>
                  Export
                </button>
                <button type="button" role="tab" aria-selected={rightTab === "versions"} data-right-tab="versions" onClick={() => setRightTab("versions")} style={rightTabBtn(rightTab === "versions")}>
                  History
                </button>
              </div>
              <div style={{ flex: "1 1 auto", overflowY: "auto", minHeight: 0, paddingRight: 2 }}>
                <div style={{ display: rightTab === "chat" ? "block" : "none" }}>
                  {state.edit ? (
                    <StudioAgentChat
                      companyId={companyId}
                      targetKind="video_edit"
                      targetId={state.edit.id}
                      agents={overview.data?.agents}
                      currentRevision={state.revision}
                      active={rightTab === "chat"}
                      onRemoteUpdate={() => state.edit && void store.load(state.edit.id)}
                    />
                  ) : null}
                </div>
                <div style={{ display: rightTab === "inspect" ? "block" : "none" }}>
                  <ClipInspector store={store} history={keyHistory} />
                </div>
                <div style={{ display: rightTab === "export" ? "block" : "none" }}>
                  <RenderPanel store={store} />
                </div>
                <div style={{ display: rightTab === "versions" ? "block" : "none" }}>
                  <VersionsPanel store={store} />
                </div>
              </div>
            </aside>
          </div>
          <div style={{ background: "rgba(255,255,255,0.02)", borderRadius: 12, minWidth: 0 }}>
            <Timeline store={store} keyHistory={keyHistory} />
          </div>
        </div>
      ) : null}
    </Page>
  );
}
