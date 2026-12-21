import { MOBILE_TAP_SIZE } from "@/components/planning-canvas/canvas-constants";
import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, MessageSquareText, X } from "lucide-react";
import { assetsApi } from "@/api/assets";
import { issuesApi } from "@/api/issues";
import { MarkdownBody } from "@/components/MarkdownBody";
import type { MentionOption } from "@/components/MarkdownEditor";
import { AgentPicker } from "@/components/AgentPicker";
import { TaskChatComposer, type CommentReassignment } from "@/components/task-chat/TaskChatComposer";
import { mergeComposerRunSettings, type ComposerRunSettings } from "@/components/task-chat/composer-run-settings";
import { Button } from "@/components/ui/button";
import { canEditBoard } from "@/components/planning-canvas/panels/related/related-source";
import { SidekickPicker, useSidekicks } from "@/components/planning-canvas/panels/chat/SidekickPicker";
import { ConnectorPicker } from "@/components/planning-canvas/panels/chat/ConnectorPicker";
import {
  CLUSTER_INSTRUCTION,
  CreateChips,
  SUMMARISE_INSTRUCTION,
  withFormatPrefix,
} from "@/components/planning-canvas/panels/chat/CreateChips";
import { BOARD_TO_DOC_INSTRUCTION, DocActions } from "@/components/planning-canvas/panels/chat/DocActions";
import type { PlanningCanvasSidekickFormat } from "@paperclipai/shared";
import { personalRefusalIn } from "@/components/planning-canvas/nodes/source-errors";
import { useBoardChat } from "@/components/planning-canvas/panels/chat/useBoardChat";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";
import { timeAgo } from "@/lib/timeAgo";
import { cn } from "@/lib/utils";

/**
 * Board chat (PAR-14277): pick an agent of the company, message it, read its replies and see its run.
 * The right-hand panel; under 768 px a bottom sheet so the canvas stays in view.
 */
export function ChatPanel({ c }: { c: CanvasController }) {
  const { selectedCompanyId, activeBoard, agents } = c;
  const [open, setOpen] = useState(false);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [sidekickId, setSidekickId] = useState<string | null>(null);
  // An archived or unknown preset is dropped, so a send never names one the server would refuse.
  const sidekicks = useSidekicks(open ? (selectedCompanyId ?? null) : null);
  const liveSidekickId = sidekickId && sidekicks.some((s) => s.id === sidekickId) ? sidekickId : null;
  // Context chips (PAR-14278): keys of the nodes or the frame the ask is about.
  const [itemKeys, setItemKeys] = useState<string[]>([]);
  const [frameKey, setFrameKey] = useState<string | null>(null);
  const { chatAsk, nodeById } = c;
  // Create with AI (PAR-19777): undefined follows the sidekick's default format; null is "no format" picked by hand.
  const [formatChoice, setFormatChoice] = useState<PlanningCanvasSidekickFormat | null | undefined>(undefined);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const sidekickFormat = sidekicks.find((s) => s.id === liveSidekickId)?.defaultFormat ?? null;
  const format = formatChoice === undefined ? sidekickFormat : formatChoice;
  useEffect(() => {
    if (!chatAsk) return;
    setOpen(true);
    setItemKeys(chatAsk.itemKeys);
    setFrameKey(chatAsk.frameKey ?? null);
  }, [chatAsk]);
  // Drop chips whose node was deleted so a send never carries a stale key.
  const liveItemKeys = itemKeys.filter((k) => nodeById.has(k));
  const liveFrameKey = frameKey && nodeById.has(frameKey) ? frameKey : null;
  const chat = useBoardChat(selectedCompanyId ?? null, activeBoard?.id, agentId, open);
  const list = useRef<HTMLDivElement>(null);
  const lastId = chat.comments[chat.comments.length - 1]?.id;
  const running = Boolean(chat.liveRun);
  // Keep the newest reply and the run line in view.
  useEffect(() => {
    const el = list.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastId, running, open]);

  const stickyKeys = c.selectedNodeIds.filter((k) => nodeById.get(k)?.kind === "sticky");
  const markdownKeys = c.selectedNodeIds.filter((k) => c.opStore?.typedMeta?.get(k)?.kind === "markdown");
  // The server caps the keys of one message; a larger selection is cut, not refused.
  const contextKeys = (keys: string[]) => keys.slice(0, 50);

  const choices = useMemo(() => agents.filter((a) => a.status !== "terminated"), [agents]);
  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const agentName = useMemo(() => new Map(agents.map((a) => [a.id, a.name])), [agents]);
  const mentions = useMemo<MentionOption[]>(
    () => choices.map((a) => ({ id: `agent:${a.id}`, name: a.name, kind: "agent", agentId: a.id, agentIcon: a.icon })),
    [choices],
  );
  const selectedAgent = agentId ? agentMap.get(agentId) : undefined;

  if (!activeBoard) return null;
  if (!open) {
    return (
      <Button
        type="button"
        size="sm"
        variant="outline"
        aria-label="Open board chat"
        data-testid="canvas-chat-open"
        className="pointer-events-auto absolute right-3 bottom-20 z-30 bg-background shadow-md max-md:h-11 md:right-full md:bottom-44 md:mr-3"
        onClick={() => setOpen(true)}
      >
        <MessageSquareText className="size-3.5" />
        Chat
      </Button>
    );
  }

  const writable = canEditBoard(activeBoard);
  const handleSend = async (
    body: string,
    _reopen?: boolean,
    _reassignment?: CommentReassignment,
    _attachmentIds?: string[],
    _clientRequestId?: string,
    runSettings?: ComposerRunSettings,
  ) => {
    const context = liveFrameKey
      ? { itemKeys: [], frameKey: liveFrameKey }
      : liveItemKeys.length > 0
        ? { itemKeys: liveItemKeys }
        : undefined;
    const overrides = runSettings
      ? mergeComposerRunSettings(chat.thread?.assigneeAdapterOverrides, selectedAgent?.adapterType, runSettings)
      : undefined;
    const ok = await chat.send(withFormatPrefix(body, format), context, overrides, liveSidekickId);
    if (!ok) throw new Error("Board chat send failed");
    setItemKeys([]);
    setFrameKey(null);
    setFormatChoice(undefined);
  };

  // Cluster and Summarise: a fixed instruction with the sticky keys; one message per click.
  const sendFixed = (instruction: string) => {
    if (stickyKeys.length === 0) return;
    void chat.send(instruction, { itemKeys: contextKeys(stickyKeys) }, undefined, liveSidekickId);
  };

  // Doc actions (PAR-19778): one message each. Board to doc names the frame when one is a chip, else the whole board.
  const sendBoardToDoc = () =>
    void chat.send(BOARD_TO_DOC_INSTRUCTION, liveFrameKey ? { itemKeys: [], frameKey: liveFrameKey } : undefined, undefined, liveSidekickId);
  const sendDocWrite = (instruction: string) => {
    if (markdownKeys.length === 0) return;
    void chat.send(instruction, { itemKeys: contextKeys(markdownKeys) }, undefined, liveSidekickId);
  };

  // Upload a document: 13a's uploader, the file node goes on the board, its key rides as context (no new chat field).
  const addFileToBoard = async (file: File) => {
    const { keys, refusals } = await c.uploadFiles([file]);
    if (refusals.length) throw new Error(refusals.join(" "));
    setFrameKey(null);
    setItemKeys((p) => [...p, ...keys]);
  };
  const handleUpload = async (file: File) => {
    setUploadError(null);
    await addFileToBoard(file).catch((err: Error) => setUploadError(err.message));
  };

  const chipsList = liveItemKeys.length > 0 || liveFrameKey ? (
    <ul aria-label="Context" data-testid="canvas-chat-chips" className="mb-1 flex min-w-0 flex-wrap gap-1 px-1">
      {liveFrameKey ? (
        <Chip label={`Frame: ${chipLabel(nodeById.get(liveFrameKey))}`} onRemove={() => setFrameKey(null)} />
      ) : null}
      {liveItemKeys.map((k) => (
        <Chip key={k} label={chipLabel(nodeById.get(k))} onRemove={() => setItemKeys((p) => p.filter((x) => x !== k))} />
      ))}
    </ul>
  ) : null;
  // Under md the chip groups share one row that scrolls sideways, so the composer stays short (PAR-19777).
  const chipsHeader = (
    <>
      <div className="flex min-w-0 flex-col max-md:flex-row max-md:items-start max-md:overflow-x-auto max-md:border-b max-md:border-border">
      <CreateChips
        format={format}
        onFormat={setFormatChoice}
        disabled={chat.off || !agentId}
        canUpload={Boolean(selectedCompanyId)}
        uploading={c.filesUploading}
        onUpload={(f) => void handleUpload(f)}
        uploadError={uploadError}
        stickyCount={stickyKeys.length}
        onCluster={() => sendFixed(CLUSTER_INSTRUCTION)}
        onSummarise={() => sendFixed(SUMMARISE_INSTRUCTION)}
      />
      <DocActions
        disabled={chat.off || !agentId || chat.sending}
        markdownCount={markdownKeys.length}
        frameSelected={Boolean(liveFrameKey)}
        onBoardToDoc={sendBoardToDoc}
        onWrite={sendDocWrite}
      />
      </div>
      {chipsList}
    </>
  );

  return (
    <aside
      aria-label="Board chat"
      data-testid="canvas-chat-panel"
      className={cn(
        "pointer-events-auto z-30 flex flex-col border-border bg-background shadow-xl",
        "absolute inset-x-0 bottom-0 max-h-5/6 overflow-y-auto border-t md:overflow-visible md:static md:max-h-none md:w-96 md:shrink-0 md:border-l md:border-t-0",
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="text-xs font-semibold text-foreground">Board chat</div>
        <Button type="button" size="icon-sm" variant="ghost" className={MOBILE_TAP_SIZE} aria-label="Close board chat" onClick={() => setOpen(false)}>
          <X className="size-3.5" />
        </Button>
      </div>

      {/* Under md the agent, sidekick and connector controls share one row that scrolls sideways. */}
      <div className="flex min-w-0 flex-col max-md:flex-row max-md:items-start max-md:overflow-x-auto max-md:border-b max-md:border-border">
      <div className="border-b border-border px-3 py-2 max-md:w-48 max-md:shrink-0 max-md:border-b-0">
        <AgentPicker
          ariaLabel="Agent"
          agents={choices}
          value={agentId}
          onChange={(id) => setAgentId(id || null)}
          placeholder="Pick an agent…"
        />
      </div>

      {writable && selectedCompanyId ? <SidekickPicker companyId={selectedCompanyId} value={liveSidekickId} onChange={setSidekickId} /> : null}

      {writable && agentId && !chat.off && selectedCompanyId ? (
        <ConnectorPicker companyId={selectedCompanyId} boardId={activeBoard.id} agentId={agentId} sending={chat.sending} send={(body) => chat.send(body)} />
      ) : null}

      </div>

      {chat.off ? (
        <p role="status" data-testid="canvas-chat-off" className="border-b border-border px-3 py-2 text-xs text-muted-foreground">
          Board chat is switched off. Nothing is sent.
        </p>
      ) : null}

      <div ref={list} className="min-h-40 flex-1 overflow-y-auto p-3 md:min-h-0">
        {!agentId ? (
          <p className="text-xs text-muted-foreground">Pick an agent to start a conversation about this board.</p>
        ) : chat.loading ? (
          <p className="text-xs text-muted-foreground">Loading…</p>
        ) : chat.loadError ? (
          <p role="alert" className="text-xs text-destructive">Could not load the conversation.</p>
        ) : chat.comments.length === 0 ? (
          <p className="text-xs text-muted-foreground">No messages yet.</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {chat.comments.map((cm) => {
              const isSelf = !cm.authorAgentId && cm.authorUserId === chat.userId;
              const authorRole = cm.authorAgentId ? "agent" : isSelf ? "self" : "member";
              return (
                <li
                  key={cm.id}
                  data-author-role={authorRole}
                  className={cn(
                    "min-w-0",
                    isSelf && "rounded-r-md border-l-2 border-blue-500 bg-blue-500/5 py-1.5 pl-2.5 pr-2",
                  )}
                >
                  <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
                    <span className={cn("min-w-0 font-medium break-all", isSelf ? "text-blue-600 dark:text-blue-400" : "text-foreground")}>
                      {cm.authorAgentId ? (agentName.get(cm.authorAgentId) ?? "Agent") : isSelf ? "You" : "Member"}
                    </span>
                    <span className="text-muted-foreground">{timeAgo(cm.createdAt)}</span>
                  </div>
                  <MarkdownBody className="text-sm wrap-break-word">{cm.body}</MarkdownBody>
                  {personalRefusalIn(cm.body) ? (
                    <p role="note" data-testid="canvas-chat-personal-refused" className="mt-1 text-xs text-muted-foreground">{personalRefusalIn(cm.body)}</p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {chat.liveRun ? (
          <p role="status" data-testid="canvas-chat-run" className="mt-3 flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" />
            {chat.liveRun.status === "queued" ? "Waiting for the agent to start…" : "The agent is working…"}
          </p>
        ) : null}
      </div>

      {writable ? (
        <div
          className="flex flex-col gap-2 border-t border-border p-2"
          data-pib-voice-agent-id={agentId ?? undefined}
          data-pib-voice-issue-id={chat.threadId ?? undefined}
        >
          {chat.notice && !chat.off ? (
            <p role="alert" data-testid="canvas-chat-notice" className="px-1 text-xs text-muted-foreground">{chat.notice.message}</p>
          ) : null}
          <TaskChatComposer
            onAdd={handleSend}
            onStop={chat.liveRun ? chat.stop : undefined}
            workMode="standard"
            conversationMode
            allowModelOverride
            disabled={chat.off || !agentId}
            disabledReason={chat.off ? "Board chat is switched off" : "Pick an agent first"}
            placeholder={selectedAgent ? `Message ${selectedAgent.name}…` : "Message the agent"}
            onAttachImage={
              selectedCompanyId && chat.threadId
                ? (file) => issuesApi.uploadAttachment(selectedCompanyId, chat.threadId!, file)
                : undefined
            }
            onImageUpload={
              selectedCompanyId && !chat.threadId
                ? async (file) => (await assetsApi.uploadImage(selectedCompanyId, file, "planning-canvas-chat")).contentPath
                : undefined
            }
            // A new chat has no task to hold a PDF yet, so it goes on the board like "Upload a document".
            onAttachFile={selectedCompanyId && !chat.threadId && !chat.loading ? addFileToBoard : undefined}
            mentions={mentions}
            agentMap={agentMap}
            modelAgents={agentMap}
            companyId={selectedCompanyId}
            currentAssigneeValue={agentId ? `agent:${agentId}` : ""}
            assigneeAdapterOverrides={chat.thread?.assigneeAdapterOverrides ?? null}
            draftKey={agentId ? `planning-canvas-chat:${activeBoard.id}:${agentId}` : undefined}
            header={chipsHeader}
          />
        </div>
      ) : (
        <p data-testid="canvas-chat-readonly" className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
          You can read this chat. Sending needs edit access to the board.
        </p>
      )}
    </aside>
  );
}

function chipLabel(node: { title?: string | null; kind: string } | undefined): string {
  return node?.title?.trim() || node?.kind || "Item";
}

function Chip({ label, onRemove }: { label: string; onRemove: () => void }) {
  return (
    <li data-testid="canvas-chat-chip" className="flex min-w-0 max-w-full items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-xs">
      <span className="min-w-0 truncate">{label}</span>
      <button type="button" aria-label={`Remove ${label}`} className="shrink-0 text-muted-foreground hover:text-foreground" onClick={onRemove}>
        <X className="size-3" />
      </button>
    </li>
  );
}
