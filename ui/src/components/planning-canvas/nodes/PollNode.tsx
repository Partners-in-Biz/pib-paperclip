import { memo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { BarChart3 } from "lucide-react";
import {
  PLANNING_CANVAS_LIMITS as L,
  PLANNING_CANVAS_POLL_MODES,
  type CreatePlanningCanvasEngageSession,
  type PlanningCanvasEngageAnswerValue,
  type PlanningCanvasPollData,
  type PlanningCanvasPollMode,
} from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { isEngageOff, planningCanvasEngageApi } from "@/api/planning-canvas-engage";
import { Button } from "@/components/ui/button";
import { useLatestCanvas } from "@/components/planning-canvas/nodes/canvas-context";
import { RefCard } from "@/components/planning-canvas/nodes/RefCard";
import { canEditBoard } from "@/components/planning-canvas/panels/related/related-source";
import { canCommentBoard, engageKeys, useEngageBoard, useEngageResults } from "@/components/planning-canvas/panels/engage/engage-hooks";
import { AnonymousNote, EngageResultsView } from "@/components/planning-canvas/panels/engage/EngageResultsView";
import { EngageAnswer } from "@/components/planning-canvas/panels/engage/EngageAnswer";

const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
const FIELD = "min-w-0 rounded border border-border bg-background px-1.5 py-1 text-xs text-foreground";
const MODE_LABEL: Record<PlanningCanvasPollMode, string> = { vote: "Vote on cards", poll: "Poll", scale: "Scale", ranking: "Ranking", wordcloud: "Word cloud" };
const optionLines = (data: PlanningCanvasPollData) => (data.options ?? []).map((o) => o.label).join("\n");

/** Draws in place of a poll or timer while engage is switched off (the data stays on the board). */
export function EngagePlaceholder({ label }: { label: string }) {
  return (
    <RefCard label={label} icon={<BarChart3 className="size-3.5" />}>
      <p className="text-xs text-muted-foreground" data-testid="engage-off">Switched off</p>
    </RefCard>
  );
}

/** Start a session from the node's current config, then link it on the node (`sessionId`). */
export async function startPollSession(
  c: ReturnType<typeof useLatestCanvas>["current"],
  nodeKey: string,
  data: PlanningCanvasPollData,
  opts: { anonymous: boolean; maxVotes?: number },
) {
  const board = c.activeBoard;
  if (!board || !c.selectedCompanyId) return;
  const base = { itemKey: nodeKey, mode: data.mode, anonymous: opts.anonymous, question: data.question.trim() };
  const body: CreatePlanningCanvasEngageSession =
    data.mode === "vote" ? { ...base, optionKeys: data.optionKeys ?? [], maxVotes: opts.maxVotes }
    : data.mode === "scale" ? { ...base, scaleMax: data.scaleMax ?? 5 }
    : data.mode === "wordcloud" ? base
    : { ...base, options: (data.options ?? []).filter((o) => o.label.trim()).map((o) => ({ id: o.id, label: o.label.trim() })) };
  // The server checks the node exists, so send pending edits first.
  await c.opStore.flush();
  const { session } = await planningCanvasEngageApi.createSession(c.selectedCompanyId, board.id, body);
  c.opStore.setNodeData(nodeKey, { ...data, sessionId: session.id });
}

/** Anonymous toggle with the Q-8 wording; shared by the poll node and the "Start vote" form. */
export function AnonymousToggle({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex flex-col gap-0.5">
      <label className="flex items-center gap-1.5 text-xs">
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} /> Answers hidden from other people
      </label>
      {checked ? <AnonymousNote /> : <p className="text-xs text-muted-foreground">Named: people on the board see who answered what.</p>}
    </div>
  );
}

function PollEditor({ nodeKey, data }: { nodeKey: string; data: PlanningCanvasPollData }) {
  const latest = useLatestCanvas();
  const [anonymous, setAnonymous] = useState(false);
  const [text, setText] = useState(optionLines(data));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const c = latest.current;
  const edit = (next: Partial<PlanningCanvasPollData>) => c.opStore.setNodeData(nodeKey, { ...data, ...next });
  const parseOptions = () =>
    text.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, L.pollOptionsMax)
      .map((label, i) => ({ id: data.options?.[i]?.id ?? `o${i + 1}-${Math.random().toString(36).slice(2, 7)}`, label: label.slice(0, L.pollOptionLabelMaxLength) }));
  const commitOptions = () => edit({ options: parseOptions() });
  const wantsOptions = data.mode === "poll" || data.mode === "ranking";
  const ready = data.question.trim().length > 0 && (data.mode === "vote" ? (data.optionKeys?.length ?? 0) > 0 : !wantsOptions || text.split("\n").filter((l) => l.trim()).length >= 2);
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      await startPollSession(c, nodeKey, wantsOptions ? { ...data, options: parseOptions() } : data, { anonymous });
    } catch (err) {
      setError(isEngageOff(err) ? "Polls are switched off." : err instanceof ApiError ? err.message : "Could not start the session.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex min-w-0 flex-col gap-1.5" onPointerDown={stop} onDoubleClick={stop}>
      <select aria-label="Poll type" className={FIELD} value={data.mode} disabled={data.mode === "vote"} onChange={(e) => edit({ mode: e.target.value as PlanningCanvasPollMode, scaleMax: e.target.value === "scale" ? (data.scaleMax ?? 5) : undefined })}>
        {PLANNING_CANVAS_POLL_MODES.filter((m) => m !== "vote" || data.mode === "vote").map((m) => <option key={m} value={m}>{MODE_LABEL[m]}</option>)}
      </select>
      <input aria-label="Question" className={FIELD} placeholder="Question" maxLength={L.pollQuestionMaxLength} value={data.question} onChange={(e) => edit({ question: e.target.value })} />
      {wantsOptions ? (
        <textarea aria-label="Options, one per line" className={`${FIELD} min-h-12 resize-none`} placeholder="One option per line" value={text} onChange={(e) => setText(e.target.value)} onBlur={commitOptions} />
      ) : null}
      {data.mode === "scale" ? (
        <label className="flex items-center gap-1.5 text-xs">1 to
          <select aria-label="Scale top" className={FIELD} value={data.scaleMax ?? 5} onChange={(e) => edit({ scaleMax: Number(e.target.value) })}>
            {Array.from({ length: L.pollScaleMax - L.pollScaleMin + 1 }, (_, i) => L.pollScaleMin + i).map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
      ) : null}
      {data.mode === "vote" ? <p className="text-xs text-muted-foreground">{data.optionKeys?.length ?? 0} cards</p> : null}
      <AnonymousToggle checked={anonymous} onChange={setAnonymous} />
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      <Button type="button" size="xs" disabled={!ready || busy} onClick={() => void start()}>Start session</Button>
    </div>
  );
}

/**
 * A poll node (plan D 15a). Display config lives on the node; once a session exists the question and options come from
 * the session row. Editors start and close sessions; comment access and up answer; a viewer sees results only.
 * Results refetch on `engage.changed` (see `useCanvasRealtime`), never by polling.
 */
export const PollNode = memo(function PollNode({ nodeKey, data }: { nodeKey: string; data: PlanningCanvasPollData }) {
  const latest = useLatestCanvas();
  const queryClient = useQueryClient();
  const c = latest.current;
  const board = c.activeBoard;
  const companyId = c.selectedCompanyId;
  const canEdit = Boolean(board && canEditBoard(board));
  const canAnswer = Boolean(board && canCommentBoard(board));
  const { off, ready } = useEngageBoard(companyId, board?.id);
  const results = useEngageResults(companyId, board?.id, ready ? data.sessionId : undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (off) return <EngagePlaceholder label="Poll" />;

  const session = results.data?.session;
  const labelOf = (id: string) => {
    if (session?.mode === "vote") {
      const n = c.nodeById.get(id);
      return n ? (n.title || n.content || "Card").slice(0, 60) : "Removed card";
    }
    return session?.options.find((o) => o.id === id)?.label ?? id;
  };
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      if (board && data.sessionId) await queryClient.invalidateQueries({ queryKey: engageKeys.results(board.id, data.sessionId) });
    } catch (err) {
      setError(isEngageOff(err) ? "Polls are switched off." : err instanceof ApiError ? err.message : "That did not go through.");
    } finally {
      setBusy(false);
    }
  };
  const answer = (value: PlanningCanvasEngageAnswerValue) => run(() => planningCanvasEngageApi.answer(companyId!, board!.id, data.sessionId!, value));
  const close = () => run(() => planningCanvasEngageApi.closeSession(companyId!, board!.id, data.sessionId!));

  let body;
  if (!data.sessionId) {
    body = canEdit ? <PollEditor nodeKey={nodeKey} data={data} /> : <p className="text-xs text-muted-foreground">No session running.</p>;
  } else if (results.isPending) {
    body = <p className="text-xs text-muted-foreground">Loading…</p>;
  } else if (!results.data) {
    body = <p className="text-xs text-muted-foreground">Results are not available.</p>;
  } else {
    const open = results.data.session.status === "open";
    body = (
      <div className="flex min-w-0 flex-col gap-2" onPointerDown={stop} onDoubleClick={stop}>
        <p className="wrap-break-word text-sm font-medium text-foreground">{results.data.session.question}</p>
        {open && canAnswer ? (
          <div className="flex flex-col gap-1">
            {results.data.session.anonymous ? <AnonymousNote /> : null}
            <EngageAnswer key={results.data.session.id} session={results.data.session} mine={results.data.mine} labelOf={labelOf} busy={busy} onSubmit={(v) => void answer(v)} />
          </div>
        ) : null}
        <EngageResultsView data={results.data} labelOf={labelOf} />
        {!open ? <p className="text-xs text-muted-foreground">Closed</p> : null}
        {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
        {canEdit ? (
          <div className="flex gap-1">
            {open ? <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => void close()}>Close</Button> : null}
            {!open ? <Button type="button" size="xs" variant="outline" onClick={() => { const { sessionId: _ended, ...rest } = data; c.opStore.setNodeData(nodeKey, rest); }}>New session</Button> : null}
          </div>
        ) : null}
      </div>
    );
  }
  return (
    <RefCard label={MODE_LABEL[data.mode]} icon={<BarChart3 className="size-3.5" />}>
      <div className="min-h-0 flex-1 overflow-auto" data-canvas-scroll="" onPointerDown={stop}>{body}</div>
    </RefCard>
  );
});
