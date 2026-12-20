import { memo, useEffect, useRef, useState } from "react";
import { Pause, Play, RotateCcw, Timer, Volume2, VolumeX } from "lucide-react";
import { PLANNING_CANVAS_LIMITS as L, type PlanningCanvasTimerData } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { useLatestCanvas } from "@/components/planning-canvas/nodes/canvas-context";
import { canEditBoard } from "@/components/planning-canvas/panels/related/related-source";
import { useEngageBoard } from "@/components/planning-canvas/panels/engage/engage-hooks";
import { EngagePlaceholder } from "@/components/planning-canvas/nodes/PollNode";

const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
const PRESETS_SEC = [60, 180, 300, 600, 900, 1800] as const;

/** Seconds left. Running: from `startedAt`, so everyone sees the same count. Paused: the stored remainder. */
export function timerRemainingSec(data: PlanningCanvasTimerData, nowMs: number): number {
  if (data.startedAt) {
    const started = Date.parse(data.startedAt);
    if (Number.isFinite(started)) return Math.max(0, Math.ceil(data.durationSec - (nowMs - started) / 1000));
  }
  return Math.max(0, data.pausedRemainingSec ?? data.durationSec);
}

export function formatClock(sec: number): string {
  const m = Math.floor(sec / 60);
  return `${m}:${String(sec % 60).padStart(2, "0")}`;
}

/** One soft tone; only ever called after the person turned sound on. */
function beep() {
  try {
    const Ctx = window.AudioContext;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    gain.gain.value = 0.05;
    osc.frequency.value = 660;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.3);
    osc.onended = () => void ctx.close();
  } catch {
    // No audio support: the countdown still shows.
  }
}

/**
 * A shared timer (plan D 15a). The node holds `durationSec`, `startedAt` and `pausedRemainingSec`; every viewer derives
 * the countdown from them. Editors start, pause and reset. The soft sound is off by default and local to this tab.
 */
export const TimerNode = memo(function TimerNode({ nodeKey, data }: { nodeKey: string; data: PlanningCanvasTimerData }) {
  const latest = useLatestCanvas();
  const c = latest.current;
  const canEdit = Boolean(c.activeBoard && canEditBoard(c.activeBoard));
  const { off } = useEngageBoard(c.selectedCompanyId, c.activeBoard?.id);
  const [now, setNow] = useState(() => Date.now());
  const [sound, setSound] = useState(false);
  const running = Boolean(data.startedAt);
  const left = timerRemainingSec(data, now);
  const beeped = useRef(false);
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [running, data.startedAt]);
  useEffect(() => {
    if (running && left === 0) {
      if (sound && !beeped.current) beep();
      beeped.current = true;
    } else beeped.current = false;
  }, [running, left, sound]);
  if (off) return <EngagePlaceholder label="Timer" />;

  const set = (next: PlanningCanvasTimerData) => c.opStore.setNodeData(nodeKey, next);
  const start = () => {
    const left0 = data.pausedRemainingSec && data.pausedRemainingSec > 0 ? data.pausedRemainingSec : data.durationSec;
    set({ durationSec: data.durationSec, startedAt: new Date(Date.now() - (data.durationSec - left0) * 1000).toISOString() });
  };
  const pause = () => set({ durationSec: data.durationSec, pausedRemainingSec: left });
  const reset = () => set({ durationSec: data.durationSec });
  const done = running && left === 0;

  return (
    <div className="flex h-full min-w-0 flex-col items-center justify-center gap-1.5 overflow-hidden rounded-xl p-3" data-testid="timer-node">
      <div className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground"><Timer className="size-3.5" /> Timer</div>
      <p className="text-3xl font-semibold tabular-nums text-foreground" role="timer" aria-live="off" data-testid="timer-readout">{formatClock(left)}</p>
      {done ? <p className="text-xs text-muted-foreground">Time is up</p> : null}
      <div className="flex flex-wrap items-center justify-center gap-1" onPointerDown={stop} onDoubleClick={stop}>
        {canEdit ? (
          <>
            {running && !done ? <Button type="button" size="xs" aria-label="Pause timer" onClick={pause}><Pause className="size-3" /> Pause</Button> : null}
            {!running || done ? <Button type="button" size="xs" aria-label="Start timer" disabled={done} onClick={start}><Play className="size-3" /> {data.pausedRemainingSec !== undefined ? "Resume" : "Start"}</Button> : null}
            <Button type="button" size="xs" variant="outline" aria-label="Reset timer" onClick={reset}><RotateCcw className="size-3" /> Reset</Button>
          </>
        ) : null}
        <Button type="button" size="xs" variant="ghost" aria-pressed={sound} aria-label={sound ? "Sound on" : "Sound off"} onClick={() => setSound((s) => !s)}>
          {sound ? <Volume2 className="size-3" /> : <VolumeX className="size-3" />}
        </Button>
      </div>
      {canEdit && !running ? (
        <select aria-label="Timer length" className="rounded border border-border bg-background px-1.5 py-1 text-xs" value={data.durationSec} onPointerDown={stop}
          onChange={(e) => set({ durationSec: Math.min(L.timerDurationMaxSec, Math.max(L.timerDurationMinSec, Number(e.target.value))) })}>
          {[...new Set<number>([...PRESETS_SEC, data.durationSec])].sort((a, b) => a - b).map((s) => <option key={s} value={s}>{formatClock(s)}</option>)}
        </select>
      ) : null}
    </div>
  );
});
