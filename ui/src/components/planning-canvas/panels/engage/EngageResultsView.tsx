import { PLANNING_CANVAS_ENGAGE_LIMITS as LIMITS, type PlanningCanvasEngageResults, type PlanningCanvasEngageTally } from "@paperclipai/shared";

/** Q-8: never a bare "Anonymous". Shown at session create and above the answer prompt of an anonymous session. */
export const ANONYMOUS_NOTE = "Hidden from other people on this board. The workspace operator can technically link answers to people.";

export function AnonymousNote() {
  return <p className="text-xs text-muted-foreground" data-testid="engage-anonymous-note">{ANONYMOUS_NOTE}</p>;
}

const CLOUD_SIZES = ["text-xs", "text-sm", "text-base", "text-lg", "text-xl", "text-2xl"] as const;

function Bar({ label, count, max }: { label: string; count: number; max: number }) {
  const pct = max > 0 ? Math.round((count / max) * 100) : 0;
  return (
    <li className="flex min-w-0 flex-col gap-0.5 text-xs">
      <div className="flex min-w-0 justify-between gap-2">
        <span className="min-w-0 truncate text-foreground">{label}</span>
        <span className="shrink-0 text-muted-foreground">{count}</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
        <div className="h-full rounded-full bg-primary" style={{ width: `${pct}%` }} />
      </div>
    </li>
  );
}

/** Word-cloud terms are plain text, sized by frequency bucket; React escapes them, so a `<b>` stays literal. */
export function WordCloud({ terms }: { terms: Array<{ text: string; count: number }> }) {
  const max = Math.max(1, ...terms.map((t) => t.count));
  return (
    <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1" data-testid="engage-wordcloud">
      {terms.map((t) => (
        <span key={t.text} className={`${CLOUD_SIZES[Math.min(CLOUD_SIZES.length - 1, Math.floor((t.count / max) * CLOUD_SIZES.length))]} wrap-break-word text-foreground`} title={`${t.count}`}>
          {t.text}
        </span>
      ))}
    </p>
  );
}

function Tally({ tally, labelOf }: { tally: PlanningCanvasEngageTally; labelOf: (id: string) => string }) {
  if (tally.mode === "wordcloud") return tally.terms.length ? <WordCloud terms={tally.terms} /> : <p className="text-xs text-muted-foreground">No words yet.</p>;
  if (tally.mode === "scale") {
    const max = Math.max(1, ...tally.counts.map((c) => c.count));
    return (
      <div className="flex flex-col gap-1">
        <p className="text-xs text-muted-foreground" data-testid="engage-scale-average">Average {tally.average === null ? "none yet" : tally.average.toFixed(1)}</p>
        <ul className="flex flex-col gap-1">{tally.counts.map((c) => <Bar key={c.value} label={String(c.value)} count={c.count} max={max} />)}</ul>
      </div>
    );
  }
  const rows = tally.mode === "ranking" ? tally.points.map((p) => ({ id: p.id, n: p.points })) : tally.counts.map((c) => ({ id: c.id, n: c.count }));
  rows.sort((a, b) => b.n - a.n);
  const max = Math.max(1, ...rows.map((r) => r.n));
  return <ul className="flex flex-col gap-1">{rows.map((r) => <Bar key={r.id} label={labelOf(r.id)} count={r.n} max={max} />)}</ul>;
}

/** Results of a session. Names show only when the server sent them (a named session). */
export function EngageResultsView({ data, labelOf }: { data: PlanningCanvasEngageResults; labelOf: (id: string) => string }) {
  const { session, answerCount, results, answers } = data;
  if (!results) {
    return (
      <p className="text-xs text-muted-foreground" data-testid="engage-under-min">
        {answerCount} {answerCount === 1 ? "answer" : "answers"}, results at {LIMITS.anonymousResultsMinAnswers}
      </p>
    );
  }
  const show = (v: unknown) => (Array.isArray(v) ? v.map((x) => labelOf(String(x))).join(", ") : session.mode === "poll" ? labelOf(String(v)) : String(v));
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Tally tally={results} labelOf={labelOf} />
      <p className="text-xs text-muted-foreground">{answerCount} {answerCount === 1 ? "answer" : "answers"}</p>
      {answers && !session.anonymous && session.mode !== "wordcloud" ? (
        <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground" data-testid="engage-named-answers">
          {answers.map((a) => <li key={a.userId} className="truncate">{a.name ?? "Someone"}: {show(a.answer)}</li>)}
        </ul>
      ) : null}
    </div>
  );
}
