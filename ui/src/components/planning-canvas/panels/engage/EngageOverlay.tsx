import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Vote } from "lucide-react";
import {
  PLANNING_CANVAS_ENGAGE_LIMITS as E,
  PLANNING_CANVAS_REACTION_EMOJI,
  type CanvasNode,
  type PlanningCanvasReactionEmoji,
  type PlanningCanvasReactionGroup,
} from "@paperclipai/shared";
import { isEngageOff, planningCanvasEngageApi } from "@/api/planning-canvas-engage";
import { Button } from "@/components/ui/button";
import { createCanvasId } from "@/lib/planning-canvas-helpers";
import { AnonymousToggle, startPollSession } from "@/components/planning-canvas/nodes/PollNode";
import { canEditBoard } from "@/components/planning-canvas/panels/related/related-source";
import { useSessionUserId } from "@/components/planning-canvas/panels/sharing/useSessionUserId";
import { canCommentBoard, engageKeys, useEngageBoard, useEngageResults } from "@/components/planning-canvas/panels/engage/engage-hooks";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";

const VOTABLE = new Set(["sticky", "frame"]);

/** Dots on the cards of an open vote: one count per card, from the session results. */
function VoteDots({ c, sessionId, keys }: { c: CanvasController; sessionId: string; keys: string[] }) {
  const { data } = useEngageResults(c.selectedCompanyId, c.activeBoard?.id, sessionId);
  if (!data || data.session.status !== "open" || data.results?.mode !== "vote") return null;
  const counts = new Map(data.results.counts.map((x) => [x.id, x.count]));
  return (
    <>
      {keys.map((key) => {
        const node = c.nodeById.get(key);
        const n = counts.get(key) ?? 0;
        if (!node || n === 0) return null;
        return (
          <span key={key} data-testid="vote-dots" aria-label={`${n} votes`} className="pointer-events-none absolute flex items-center gap-0.5 rounded-full bg-primary px-1.5 py-0.5 text-xs font-medium text-primary-foreground shadow-sm" style={{ left: node.x + node.width, top: node.y, transform: "translate(-100%, -50%)", zIndex: node.zIndex + 1 }}>
            {n > 5 ? `● ${n}` : "●".repeat(n)}
          </span>
        );
      })}
    </>
  );
}

function ReactionChips({ node, groups }: { node: CanvasNode; groups: PlanningCanvasReactionGroup[] }) {
  return (
    <div className="pointer-events-auto absolute flex max-w-full flex-wrap gap-1" style={{ left: node.x, top: node.y + node.height + 4, width: node.width, zIndex: node.zIndex + 1 }} data-testid="reaction-chips">
      {groups.map((g) => (
        <span key={g.emoji} title={g.users.map((u) => u.name ?? "Someone").join(", ")} className="rounded-full border border-border bg-background px-1.5 py-0.5 text-xs text-foreground">
          {g.emoji} {g.users.length}
        </span>
      ))}
    </div>
  );
}

function StartVoteForm({ c, nodes, onDone }: { c: CanvasController; nodes: CanvasNode[]; onDone: () => void }) {
  const [question, setQuestion] = useState("Which of these matter most?");
  const [maxVotes, setMaxVotes] = useState<number>(E.voteMaxVotesDefault);
  const [anonymous, setAnonymous] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async () => {
    setBusy(true);
    setError(null);
    const right = Math.max(...nodes.map((n) => n.x + n.width));
    const top = Math.min(...nodes.map((n) => n.y));
    const key = createCanvasId("poll");
    const data = { mode: "vote" as const, question: question.trim(), optionKeys: nodes.map((n) => n.id) };
    c.opStore.addItem(key, { kind: "poll", data, x: right + 48, y: top, width: 320, height: 300, zIndex: c.nextZIndex, color: "slate", title: "", content: "" });
    try {
      await startPollSession(c, key, data, { anonymous, maxVotes });
      onDone();
    } catch (err) {
      setError(isEngageOff(err) ? "Polls are switched off." : "Could not start the vote. The poll card was added; open it to try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex w-72 max-w-full flex-col gap-1.5 rounded-lg border border-border bg-popover p-2 shadow-md" role="dialog" aria-label="Start vote">
      <input aria-label="Vote question" className="rounded border border-border bg-background px-1.5 py-1 text-xs" maxLength={300} value={question} onChange={(e) => setQuestion(e.target.value)} />
      <label className="flex items-center gap-1.5 text-xs">Votes per person
        <select aria-label="Votes per person" className="rounded border border-border bg-background px-1 py-0.5 text-xs" value={maxVotes} onChange={(e) => setMaxVotes(Number(e.target.value))}>
          {Array.from({ length: E.voteMaxVotesMax }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </label>
      <AnonymousToggle checked={anonymous} onChange={setAnonymous} />
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      <Button type="button" size="xs" disabled={busy || !question.trim()} onClick={() => void start()}>Start vote on {nodes.length} {nodes.length === 1 ? "card" : "cards"}</Button>
    </div>
  );
}

/** Under the selection: reactions (comment access and up) and "Start vote" (editors, stickies and frames). */
function SelectionBar({ c, nodes, groups, canReact, canVote }: { c: CanvasController; nodes: CanvasNode[]; groups: PlanningCanvasReactionGroup[]; canReact: boolean; canVote: boolean }) {
  const queryClient = useQueryClient();
  const me = useSessionUserId();
  const [voteOpen, setVoteOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const boardId = c.activeBoard!.id;
  const companyId = c.selectedCompanyId!;
  const single = nodes.length === 1 ? nodes[0]! : null;
  const mine = (emoji: PlanningCanvasReactionEmoji) => groups.some((g) => g.itemKey === single?.id && g.emoji === emoji && g.users.some((u) => u.userId === me));
  const toggle = async (emoji: PlanningCanvasReactionEmoji) => {
    if (!single) return;
    setError(null);
    try {
      await (mine(emoji) ? planningCanvasEngageApi.removeReaction : planningCanvasEngageApi.addReaction)(companyId, boardId, single.id, emoji);
      await queryClient.invalidateQueries({ queryKey: engageKeys.reactions(boardId) });
    } catch {
      setError("Could not save that reaction.");
    }
  };
  const bottom = Math.max(...nodes.map((n) => n.y + n.height));
  const left = Math.min(...nodes.map((n) => n.x));
  const hasChips = single ? groups.some((g) => g.itemKey === single.id) : false;
  return (
    <div className="pointer-events-auto absolute flex flex-col items-start gap-1" style={{ left, top: bottom + (hasChips ? 32 : 6), zIndex: 1_000 }} onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()} data-testid="engage-selection-bar">
      <div className="flex flex-wrap items-center gap-1 rounded-full border border-border bg-popover px-1.5 py-1 shadow-md">
        {canReact && single ? PLANNING_CANVAS_REACTION_EMOJI.map((emoji) => (
          <button key={emoji} type="button" aria-label={`React ${emoji}`} aria-pressed={mine(emoji)} onClick={() => void toggle(emoji)} className={`rounded-full px-1 text-sm hover:bg-accent ${mine(emoji) ? "bg-accent" : ""}`}>{emoji}</button>
        )) : null}
        {canVote ? <Button type="button" size="xs" variant="ghost" aria-expanded={voteOpen} onClick={() => setVoteOpen((o) => !o)}><Vote className="size-3" /> Start vote</Button> : null}
      </div>
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      {voteOpen && canVote ? <StartVoteForm c={c} nodes={nodes} onDone={() => setVoteOpen(false)} /> : null}
    </div>
  );
}

/**
 * The engage layer inside the world container: reaction counts under each reacted card, the selection bar,
 * and vote dots on cards of an open vote. Nothing renders while engage is switched off.
 */
export function EngageOverlay({ c }: { c: CanvasController }) {
  const board = c.activeBoard;
  const { reactions, off } = useEngageBoard(c.selectedCompanyId, board?.id);
  const byItem = useMemo(() => {
    const m = new Map<string, PlanningCanvasReactionGroup[]>();
    for (const g of reactions) m.set(g.itemKey, [...(m.get(g.itemKey) ?? []), g]);
    return m;
  }, [reactions]);
  if (off || !board || !c.selectedCompanyId) return null;

  const canReact = canCommentBoard(board);
  const canVote = canEditBoard(board);
  const selected = c.selectedNodeIds.map((id) => c.nodeById.get(id)).filter((n): n is CanvasNode => Boolean(n));
  const votePolls = c.nodes.flatMap((n) => {
    const meta = c.opStore.typedMeta.get(n.id);
    return meta?.kind === "poll" && meta.data.mode === "vote" && meta.data.sessionId ? [{ sessionId: meta.data.sessionId, keys: meta.data.optionKeys ?? [] }] : [];
  });
  const showBar = selected.length > 0 && !c.editingNodeId && ((canReact && selected.length === 1) || (canVote && selected.every((n) => VOTABLE.has(n.kind))));
  return (
    <>
      {c.nodes.flatMap((n) => (byItem.has(n.id) ? [<ReactionChips key={`r-${n.id}`} node={n} groups={byItem.get(n.id)!} />] : []))}
      {votePolls.map((p) => <VoteDots key={p.sessionId} c={c} sessionId={p.sessionId} keys={p.keys} />)}
      {showBar ? <SelectionBar c={c} nodes={selected} groups={reactions} canReact={canReact} canVote={canVote && selected.every((n) => VOTABLE.has(n.kind))} /> : null}
    </>
  );
}
