import { useState } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { PLANNING_CANVAS_ENGAGE_LIMITS as LIMITS, type PlanningCanvasEngageAnswerValue, type PlanningCanvasEngageSession } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";

/** Reorder `ids` by moving `from` to `to` (drag or the arrow buttons). */
export function moveItem<T>(list: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return list;
  const next = list.slice();
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return next;
}

/**
 * The answer controls of one session, for a person with comment access and up (the caller hides them from a viewer).
 * `mine` is the caller's recorded answer; `onSubmit` rejects with the server's refusal.
 */
export function EngageAnswer({
  session,
  mine,
  labelOf,
  busy,
  onSubmit,
}: {
  session: PlanningCanvasEngageSession;
  mine: PlanningCanvasEngageAnswerValue | null | undefined;
  labelOf: (id: string) => string;
  busy: boolean;
  onSubmit: (answer: PlanningCanvasEngageAnswerValue) => void;
}) {
  const ids = session.options.map((o) => o.id);
  const [picked, setPicked] = useState<string[]>(Array.isArray(mine) && session.mode === "vote" ? mine : []);
  const [order, setOrder] = useState<string[]>(Array.isArray(mine) && session.mode === "ranking" ? mine : ids);
  const [text, setText] = useState("");
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  const maxVotes = session.maxVotes ?? LIMITS.voteMaxVotesDefault;

  let body;
  if (session.mode === "poll") {
    body = (
      <ul className="flex flex-col gap-1" role="radiogroup" aria-label="Your answer">
        {session.options.map((o) => (
          <li key={o.id}>
            <Button type="button" size="xs" variant={mine === o.id ? "default" : "outline"} className="h-auto w-full justify-start whitespace-normal text-left" disabled={busy} aria-pressed={mine === o.id} onClick={() => onSubmit(o.id)}>
              {o.label}
            </Button>
          </li>
        ))}
      </ul>
    );
  } else if (session.mode === "scale") {
    const scale = Array.from({ length: session.scaleMax ?? 5 }, (_, i) => i + 1);
    body = (
      <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Your answer">
        {scale.map((n) => (
          <Button key={n} type="button" size="xs" variant={mine === n ? "default" : "outline"} disabled={busy} aria-pressed={mine === n} onClick={() => onSubmit(n)}>{n}</Button>
        ))}
      </div>
    );
  } else if (session.mode === "vote") {
    body = (
      <>
        <ul className="flex flex-col gap-1">
          {session.options.map((o) => (
            <li key={o.id} className="flex items-center gap-1.5 text-xs">
              <input
                type="checkbox"
                id={`vote-${session.id}-${o.id}`}
                checked={picked.includes(o.id)}
                disabled={busy || (!picked.includes(o.id) && picked.length >= maxVotes)}
                onChange={(e) => setPicked((p) => (e.target.checked ? [...p, o.id] : p.filter((x) => x !== o.id)))}
              />
              <label htmlFor={`vote-${session.id}-${o.id}`} className="min-w-0 truncate">{labelOf(o.id)}</label>
            </li>
          ))}
        </ul>
        <Button type="button" size="xs" disabled={busy || picked.length < 1} onClick={() => onSubmit(picked)}>Vote ({picked.length}/{maxVotes})</Button>
      </>
    );
  } else if (session.mode === "ranking") {
    body = (
      <>
        <ol className="flex flex-col gap-1" aria-label="Drag to order">
          {order.map((id, i) => (
            <li
              key={id}
              draggable
              onDragStart={() => setDragFrom(i)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={() => { if (dragFrom !== null) setOrder((o) => moveItem(o, dragFrom, i)); setDragFrom(null); }}
              className="flex min-w-0 items-center gap-1 rounded border border-border bg-background px-1.5 py-1 text-xs"
            >
              <span className="w-4 shrink-0 text-muted-foreground">{i + 1}.</span>
              <span className="min-w-0 flex-1 truncate">{labelOf(id)}</span>
              <button type="button" aria-label={`Move ${labelOf(id)} up`} className="p-0.5 hover:text-foreground disabled:opacity-30" disabled={i === 0} onClick={() => setOrder((o) => moveItem(o, i, i - 1))}><ArrowUp className="size-3" /></button>
              <button type="button" aria-label={`Move ${labelOf(id)} down`} className="p-0.5 hover:text-foreground disabled:opacity-30" disabled={i === order.length - 1} onClick={() => setOrder((o) => moveItem(o, i, i + 1))}><ArrowDown className="size-3" /></button>
            </li>
          ))}
        </ol>
        <Button type="button" size="xs" disabled={busy} onClick={() => onSubmit(order)}>Save order</Button>
      </>
    );
  } else {
    body = (
      <form className="flex min-w-0 gap-1" onSubmit={(e) => { e.preventDefault(); if (text.trim()) { onSubmit(text); setText(""); } }}>
        <input aria-label="Your word or phrase" className="min-w-0 flex-1 rounded border border-border bg-background px-1.5 py-1 text-xs" maxLength={LIMITS.wordcloudTextMaxLength} value={text} onChange={(e) => setText(e.target.value)} />
        <Button type="submit" size="xs" disabled={busy || !text.trim()}>Add</Button>
      </form>
    );
  }
  return <div className="flex min-w-0 flex-col gap-1.5" data-testid="engage-answer" onPointerDown={stop} onDoubleClick={stop}>{body}</div>;
}
