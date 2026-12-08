/**
 * 1-click "Ask Agent" handoff right inside the Video Editor.
 * Opens Paperclip's native New Issue dialog pre-filled with the Edit ID, timeline summary,
 * chosen quick-action brief (or custom instructions), and pre-selected Creative Producer agent.
 */
import { useMemo, useState, useSyncExternalStore } from "react";
import { useHostNewIssue } from "@paperclipai/plugin-sdk/ui";
import { Button, Field, Modal, PageMessage, Select } from "@partnersinbiz/pib-plugin-ui";
import type { EditDoc } from "../../video-edit/timeline.js";
import { clipCount, type EditorStore } from "./editor-store.js";
import { docLength, formatTime } from "./timeline-view.js";

export interface EditorAgentOption {
  id: string;
  name: string;
  title?: string | null;
}

export interface AgentBriefPreset {
  id: string;
  label: string;
  instruction: string;
}

export const AGENT_BRIEF_PRESETS: readonly AgentBriefPreset[] = [
  {
    id: "pro-polish",
    label: "Full Pro Polish",
    instruction:
      "Polish this edit to broadcast quality: fill/reframe any letterboxed clips to match the canvas, add punchy captions, add fitting Gemini Lyria background music with duckUnderSpeech=true, place subtle SFX on key cuts, render, and run studio-qa-asset on the finished video.",
  },
  {
    id: "motion-gfx",
    label: "Add Motion GFX & Hook",
    instruction:
      "Add a 1080p parametric Motion Card intro (hook-stat or chapter-title) using our Brand Kit Style Lab theme, plus a lower-third or KPI callout where it reinforces the message, then render.",
  },
  {
    id: "stock-broll",
    label: "Add Stock B-Roll",
    instruction:
      "Search Pixabay/Pexels with studio-search-stock for 2-3 high-impact matching B-roll clips, import them at 0 credits with studio-import-stock, intercut them cleanly with transitions and subtle whoosh SFX, and render.",
  },
  {
    id: "gemini-broll",
    label: "Generate Gemini B-Roll",
    instruction:
      "Use Google Gemini (gemini-omni-1.2-flash for video with sound or gemini-nano-banana-3 for stills, transparent PNG overlays, and 4K art) to generate bespoke B-roll scenes that elevate this video, add them onto the timeline, polish audio & captions, and render.",
  },
  {
    id: "tighten-cuts",
    label: "Tighten & Cut Silences",
    instruction:
      "Inspect the transcript with video-edit-transcript, cut filler/dead air using video-edit-cut-ranges and video-edit-cut-silences, tighten pacing to crisp 3-5 second beats, add captions, and render.",
  },
];

/** Pick the best default agent for video editing (Creative Producer / video / designer first). */
export function pickDefaultVideoAgent(agents: readonly EditorAgentOption[]): string {
  const score = (a: EditorAgentOption) => {
    const t = `${a.name} ${a.title ?? ""}`.toLowerCase();
    if (t.includes("creative producer")) return 5;
    if (t.includes("video")) return 4;
    if (t.includes("content") || t.includes("social")) return 3;
    if (t.includes("designer")) return 2;
    return 1;
  };
  const sorted = [...agents].sort((a, b) => score(b) - score(a) || a.name.localeCompare(b.name));
  return sorted[0]?.id ?? "";
}

/** Build a clear, actionable markdown brief for an agent working on a Studio video edit. */
export function buildAgentEditBrief(input: {
  editId: string;
  title: string;
  doc: EditDoc | null;
  instructions: string;
}): { title: string; description: string } {
  const size = input.doc?.project.size ?? "9:16";
  const dims = input.doc ? `${input.doc.project.width}x${input.doc.project.height} @ ${input.doc.project.fps}fps` : "unknown";
  const tracks = input.doc?.tracks.length ?? 0;
  const clips = clipCount(input.doc);
  const length = formatTime(docLength(input.doc));
  const body = input.instructions.trim() || AGENT_BRIEF_PRESETS[0]!.instruction;
  return {
    title: `Video Edit: ${input.title || input.editId.slice(0, 8)}`,
    description: [
      `Please edit Studio video **${input.title || "Untitled"}** using the \`video-editor\` skill and \`video-edit-*\` tools.`,
      "",
      `- **Edit ID:** \`${input.editId}\``,
      `- **Editor link:** \`/studio-editor?edit=${input.editId}\``,
      `- **Current timeline:** ${size} (${dims}) · ${tracks} tracks · ${clips} clips · ${length}`,
      "",
      "### Requested Changes",
      body,
      "",
      "### Notes",
      "- Prefer Google Gemini (`gemini-omni-1.2-flash`, `gemini-nano-banana-3`, Gemini 3.8 TTS, Gemini Lyria) or Pixabay/Pexels stock (`studio-search-stock` / `studio-import-stock`) alongside Higgsfield where appropriate.",
      "- Save a version snapshot (`video-edit-version-save`) before major structural edits, render the final MP4, and run `studio-qa-asset` (`video-qa`) before reporting back.",
    ].join("\n"),
  };
}

const chip = (active: boolean) =>
  ({
    padding: "5px 10px",
    borderRadius: 999,
    fontSize: 12,
    cursor: "pointer",
    color: "inherit",
    background: active ? "rgba(139, 92, 246, 0.22)" : "rgba(255,255,255,0.04)",
    border: active ? "1px solid rgba(167, 139, 250, 0.8)" : "1px solid rgba(255,255,255,0.14)",
    fontWeight: active ? 600 : 400,
    whiteSpace: "nowrap",
  }) as const;

export function AskAgentButton({
  store,
  agents = [],
  onCreated,
}: {
  store: EditorStore;
  agents?: readonly EditorAgentOption[];
  onCreated?: (issue: { id: string; identifier: string | null }) => void;
}) {
  const newIssue = useHostNewIssue();
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const [open, setOpen] = useState(false);
  const [presetId, setPresetId] = useState<string>(AGENT_BRIEF_PRESETS[0]!.id);
  const [instructions, setInstructions] = useState<string>(AGENT_BRIEF_PRESETS[0]!.instruction);
  const defaultAgentId = useMemo(() => pickDefaultVideoAgent(agents), [agents]);
  const [agentId, setAgentId] = useState<string>("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedAgent = agentId || defaultAgentId;

  const choosePreset = (p: AgentBriefPreset) => {
    setPresetId(p.id);
    setInstructions(p.instruction);
  };

  const launch = async () => {
    if (!state.edit || sending) return;
    setSending(true);
    setError(null);
    try {
      const brief = buildAgentEditBrief({
        editId: state.edit.id,
        title: state.edit.title ?? "Untitled video",
        doc: state.doc,
        instructions,
      });
      const created = await newIssue.open({
        title: brief.title,
        description: brief.description,
        ...(selectedAgent ? { assigneeAgentId: selectedAgent } : {}),
      });
      if (created) {
        onCreated?.(created);
        setOpen(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not open the New Task dialog.");
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      <Button type="button" variant="secondary" disabled={!state.edit} onClick={() => setOpen(true)}>
        New Task
      </Button>
      {open && state.edit ? (
        <Modal
          open
          width={620}
          title="Ask an Agent to Edit This Video"
          description="Pick a quick preset or describe what you want changed. This opens Paperclip's task dialog pre-filled with this Edit ID and timeline details."
          onClose={() => !sending && setOpen(false)}
          footer={
            <>
              <Button type="button" variant="secondary" disabled={sending} onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button type="button" disabled={sending || !instructions.trim()} onClick={() => void launch()}>
                {sending ? "Opening task…" : "Create Agent Task"}
              </Button>
            </>
          }
        >
          <div style={{ display: "grid", gap: 12 }}>
            <div>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6, opacity: 0.85 }}>Quick presets</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {AGENT_BRIEF_PRESETS.map((p) => (
                  <button key={p.id} type="button" style={chip(presetId === p.id)} onClick={() => choosePreset(p)}>
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
            {agents.length > 0 ? (
              <Field label="Assign to agent">
                <Select aria-label="Assign video edit to agent" value={selectedAgent} onChange={(e) => setAgentId(e.target.value)}>
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}{a.title ? ` — ${a.title}` : ""}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            <Field label="What should the agent do?">
              <textarea
                aria-label="Agent edit instructions"
                rows={5}
                value={instructions}
                onChange={(e) => {
                  setPresetId("custom");
                  setInstructions(e.target.value);
                }}
                style={{
                  width: "100%",
                  boxSizing: "border-box",
                  padding: "8px 10px",
                  borderRadius: 8,
                  border: "1px solid rgba(255,255,255,0.18)",
                  background: "rgba(0,0,0,0.25)",
                  color: "inherit",
                  font: "inherit",
                  fontSize: 13,
                  resize: "vertical",
                }}
              />
            </Field>
            {error ? <PageMessage tone="danger" message={error} /> : null}
          </div>
        </Modal>
      ) : null}
    </>
  );
}
