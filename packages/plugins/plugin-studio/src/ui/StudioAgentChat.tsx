/**
 * Reusable embedded Live Agent Chat panel for Studio Video Editor and Studio Canvas.
 * Talks to `studio-chat-get`, `studio-chat-send`, and `studio-chat-reset` (backed by a real Paperclip issue
 * and comments), auto-polls for agent replies, and triggers `onRemoteUpdate` the moment the agent saves
 * a new revision to the video edit or canvas board.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHostNavigation } from "@paperclipai/plugin-sdk/ui";
import { errorText, PageMessage } from "@partnersinbiz/pib-plugin-ui";
import { useStudioAction } from "./action.js";
import { issuePath } from "./GiveToAgent.js";
import { AGENT_BRIEF_PRESETS, pickDefaultVideoAgent, type EditorAgentOption } from "./editor/GiveEditToAgent.js";
import { RAIL_STYLES } from "./StudioAssetBrowser.js";

export type StudioChatKind = "video_edit" | "canvas";

interface ChatMessage {
  id: string;
  role: "user" | "agent" | "system";
  authorName: string;
  body: string;
  createdAt: string;
}

interface ChatThread {
  issueId: string;
  identifier: string | null;
  title: string;
  status: string;
  assigneeAgentId: string | null;
  assigneeName: string | null;
  messages: ChatMessage[];
}

interface ChatResponse {
  targetKind: StudioChatKind;
  targetId: string;
  targetRevision: string | number | null;
  thread: ChatThread | null;
}

const CANVAS_PRESETS = [
  { id: "campaign-pack", label: "Campaign Visuals", instruction: "Use Gemini (Nano Banana 2.1 / Gemini Omni) and Pixabay stock to source 3 cohesive hero visual references for this board, and share asset IDs + prompt recommendations." },
  { id: "write-copy", label: "Write Card Copy", instruction: "Draft concise, punchy headlines and body copy for the Text cards on this canvas using canvas-write-text." },
  { id: "stock-mood", label: "Stock Moodboard", instruction: "Search Pixabay/Pexels with studio-search-stock for 4 matching visual references and import the best picks into this scope's Library at 0 credits." },
] as const;

function fmtClock(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function StudioAgentChat({
  companyId,
  targetKind,
  targetId,
  agents = [],
  currentRevision,
  active = true,
  onRemoteUpdate,
}: {
  companyId: string;
  targetKind: StudioChatKind;
  targetId: string;
  agents?: readonly EditorAgentOption[];
  currentRevision?: string | number | null;
  /** Pause background polling when hidden in an inactive tab. */
  active?: boolean;
  onRemoteUpdate?: (nextRevision: string | number) => void;
}) {
  const nav = useHostNavigation();
  const getChat = useStudioAction("studio-chat-get");
  const sendChat = useStudioAction("studio-chat-send");
  const resetChat = useStudioAction("studio-chat-reset");

  const defaultAgentId = useMemo(() => pickDefaultVideoAgent(agents), [agents]);
  const [agentId, setAgentId] = useState("");
  const [thread, setThread] = useState<ChatThread | null>(null);
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [syncedNotice, setSyncedNotice] = useState<string | null>(null);

  const listRef = useRef<HTMLDivElement | null>(null);
  const lastRevRef = useRef<string | number | null>(currentRevision ?? null);
  const onRemoteRef = useRef(onRemoteUpdate);
  onRemoteRef.current = onRemoteUpdate;

  useEffect(() => {
    if (currentRevision !== undefined && currentRevision !== null) {
      lastRevRef.current = currentRevision;
    }
  }, [currentRevision]);

  const applyResponse = useCallback((res: ChatResponse) => {
    setThread(res.thread);
    if (res.thread?.assigneeAgentId) setAgentId((prev) => prev || res.thread!.assigneeAgentId!);
    if (res.targetRevision !== null && res.targetRevision !== undefined) {
      const prev = lastRevRef.current;
      const changed =
        prev !== null &&
        prev !== undefined &&
        (typeof res.targetRevision === "number" && typeof prev === "number"
          ? res.targetRevision > prev
          : String(res.targetRevision) !== String(prev));
      lastRevRef.current = res.targetRevision;
      if (changed) {
        setSyncedNotice(targetKind === "video_edit" ? "✦ Timeline updated live by agent!" : "✦ Board updated live by agent!");
        onRemoteRef.current?.(res.targetRevision);
      }
    }
  }, [targetKind]);

  const refresh = useCallback(async (quiet = false) => {
    if (!companyId || !targetId) return;
    if (!quiet) setLoading(true);
    try {
      const res = (await getChat({ companyId, targetKind, targetId })) as ChatResponse;
      applyResponse(res);
      setError(null);
    } catch (e) {
      if (!quiet) setError(errorText(e));
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [companyId, targetKind, targetId, getChat, applyResponse]);

  // Initial load on target change.
  useEffect(() => {
    setThread(null);
    setSyncedNotice(null);
    setError(null);
    void refresh(false);
  }, [companyId, targetKind, targetId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Live polling every 4s while chat is visible and a thread is active.
  useEffect(() => {
    if (!active || !thread || thread.status === "done" || thread.status === "cancelled") return;
    const timer = setInterval(() => void refresh(true), 4000);
    return () => clearInterval(timer);
  }, [active, thread?.issueId, thread?.status, refresh]);

  // Auto-scroll to latest message.
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [thread?.messages.length]);

  const selectedAgent = agentId || thread?.assigneeAgentId || defaultAgentId;

  const send = async (textOverride?: string) => {
    const msg = (textOverride ?? draft).trim();
    if (!msg || !companyId || !targetId || sending) return;
    if (!thread && !selectedAgent) {
      setError("Pick an agent to chat with first.");
      return;
    }
    setSending(true);
    setError(null);
    setSyncedNotice(null);
    try {
      const res = (await sendChat({
        companyId,
        targetKind,
        targetId,
        message: msg,
        ...(selectedAgent ? { assigneeAgentId: selectedAgent } : {}),
      })) as ChatResponse;
      applyResponse(res);
      if (!textOverride) setDraft("");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSending(false);
    }
  };

  const startNew = async () => {
    if (!companyId || !targetId || sending) return;
    setError(null);
    setSyncedNotice(null);
    try {
      await resetChat({ companyId, targetKind, targetId });
      setThread(null);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const presets = targetKind === "video_edit" ? AGENT_BRIEF_PRESETS : CANVAS_PRESETS;
  const openIssue = () => {
    if (!thread) return;
    nav.navigate(issuePath({ id: thread.issueId, identifier: thread.identifier }));
  };

  return (
    <div data-studio-agent-chat={targetKind} style={{ display: "flex", flexDirection: "column", gap: 8, height: "100%", minHeight: 360, minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <select
          aria-label="Chat agent"
          data-chat-agent
          value={selectedAgent}
          disabled={Boolean(thread && thread.status !== "done" && thread.status !== "cancelled")}
          onChange={(e) => setAgentId(e.target.value)}
          style={{ ...RAIL_STYLES.input, flex: "1 1 130px", padding: "4px 7px", fontSize: 11 }}
        >
          {agents.length === 0 ? <option value="">No agents available</option> : null}
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}{a.title ? ` · ${a.title}` : ""}
            </option>
          ))}
        </select>
        {thread ? (
          <>
            <button type="button" onClick={openIssue} title="Open linked Paperclip issue" style={RAIL_STYLES.smallBtn(false)}>
              {thread.identifier ?? "Task"} · {thread.status}
            </button>
            <button type="button" onClick={() => void startNew()} title="Start a fresh chat thread" style={RAIL_STYLES.smallBtn(false)}>
              New
            </button>
          </>
        ) : null}
        <button type="button" disabled={loading} onClick={() => void refresh(false)} title="Refresh messages" style={RAIL_STYLES.smallBtn(false, loading)}>
          ↻
        </button>
      </div>

      {syncedNotice ? (
        <div data-chat-synced style={{ fontSize: 11, color: "#4ade80", background: "rgba(34,197,94,0.12)", border: "1px solid rgba(74,222,128,0.35)", borderRadius: 7, padding: "5px 8px" }}>
          {syncedNotice}
        </div>
      ) : null}
      {error ? <PageMessage tone="danger" message={error} /> : null}

      <div
        ref={listRef}
        data-chat-messages
        style={{
          flex: "1 1 auto",
          minHeight: 160,
          maxHeight: 320,
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: 7,
          padding: 8,
          borderRadius: 8,
          background: "rgba(0,0,0,0.28)",
          border: "1px solid rgba(255,255,255,0.08)",
        }}
      >
        {!thread && !loading ? (
          <div style={{ display: "grid", gap: 8, fontSize: 12, opacity: 0.85 }}>
            <div>
              Chat directly with <strong>{agents.find((a) => a.id === selectedAgent)?.name ?? "your Creative Agent"}</strong>. They operate the{" "}
              {targetKind === "video_edit" ? "video timeline (cuts, Motion Cards, Pixabay/Gemini B-roll, SFX, captions, render & QA)" : "Studio Canvas & Library"} directly — changes sync live here.
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
              {presets.map((p) => (
                <button key={p.id} type="button" style={RAIL_STYLES.pill(false)} onClick={() => setDraft(p.instruction)}>
                  {p.label}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {loading && !thread ? <div style={{ fontSize: 12, opacity: 0.65 }}>Loading agent thread…</div> : null}

        {thread?.messages.map((m) => {
          const isUser = m.role === "user";
          return (
            <div
              key={m.id}
              data-chat-role={m.role}
              style={{
                alignSelf: isUser ? "flex-end" : "flex-start",
                maxWidth: "92%",
                padding: "7px 10px",
                borderRadius: 9,
                fontSize: 12,
                lineHeight: 1.4,
                whiteSpace: "pre-wrap",
                overflowWrap: "anywhere",
                background: isUser ? "rgba(139,92,246,0.28)" : "rgba(255,255,255,0.06)",
                border: isUser ? "1px solid rgba(167,139,250,0.45)" : "1px solid rgba(255,255,255,0.1)",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 10, opacity: 0.72, marginBottom: 3 }}>
                <strong>{m.authorName}</strong>
                <span>{fmtClock(m.createdAt)}</span>
              </div>
              <div>{m.body}</div>
            </div>
          );
        })}

        {thread && thread.status !== "done" && thread.status !== "cancelled" && thread.messages.length > 0 && thread.messages[thread.messages.length - 1]?.role === "user" ? (
          <div style={{ fontSize: 11, opacity: 0.68, fontStyle: "italic", padding: "2px 4px" }}>
            Waiting for {thread.assigneeName ?? "agent"}… (auto-syncing timeline)
          </div>
        ) : null}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
        style={{ display: "grid", gap: 6 }}
      >
        <textarea
          aria-label="Message studio agent"
          data-chat-input
          rows={2}
          placeholder={targetKind === "video_edit" ? "Tell the agent what to edit (e.g. fill 9:16, add Hook Stat intro, Pixabay B-roll & Lyria music)…" : "Ask the agent to draft visuals, copy, or source stock for this canvas…"}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          style={{ ...RAIL_STYLES.input, font: "inherit", resize: "vertical" }}
        />
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
          <span style={{ fontSize: 10, opacity: 0.6 }}>Enter to send · Shift+Enter for new line</span>
          <button type="submit" disabled={!draft.trim() || sending} style={RAIL_STYLES.smallBtn(true, !draft.trim() || sending)}>
            {sending ? "Sending…" : thread ? "Send" : "Start Chat"}
          </button>
        </div>
      </form>
    </div>
  );
}
