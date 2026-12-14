import { formatTick, linear, niceScale, pieSlices, type ChartModel } from "@/components/planning-canvas/nodes/chart/chart-data";

const W = 400;
const H = 240;
const PAD = { l: 40, r: 10, t: 10, b: 36 };
const MAX_LABEL = 9;
const MAX_TICKS = 5;
const CHAR_W = 7;
const SERIES_CLASS = ["fill-chart-1 stroke-chart-1", "fill-chart-2 stroke-chart-2", "fill-chart-3 stroke-chart-3", "fill-chart-4 stroke-chart-4", "fill-chart-5 stroke-chart-5"];
const BG_CLASS = ["bg-chart-1", "bg-chart-2", "bg-chart-3", "bg-chart-4", "bg-chart-5"];
const cls = (i: number) => SERIES_CLASS[i % SERIES_CLASS.length];

function Axes({ model, scale }: { model: ChartModel; scale: ReturnType<typeof niceScale> }) {
  const y = linear(scale.min, scale.max, H - PAD.b, PAD.t);
  return (
    <g className="text-muted-foreground">
      {scale.ticks.map((t) => (
        <g key={t}>
          <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} className="stroke-border" strokeWidth={1} />
          <text x={PAD.l - 4} y={y(t)} textAnchor="end" dominantBaseline="middle" className="fill-current text-xs">{formatTick(t)}</text>
        </g>
      ))}
      {model.labels.map((label, i) => {
        // At most MAX_TICKS labels, each cut to fit its slot, so neighbours never touch.
        const step = Math.ceil(model.labels.length / MAX_TICKS);
        if (i % step !== 0) return null;
        const plot = W - PAD.l - PAD.r;
        const slot = (plot / model.labels.length) * step;
        const chars = Math.max(3, Math.min(MAX_LABEL, Math.floor(slot / CHAR_W) - 1));
        const text = label.length > chars ? `${label.slice(0, chars - 1)}…` : label;
        const x = PAD.l + ((i + 0.5) / model.labels.length) * plot;
        const half = (text.length * CHAR_W) / 2;
        const anchor = x + half > W - 2 ? "end" : x - half < 2 ? "start" : "middle";
        return (
          <text key={i} x={anchor === "end" ? W - 2 : anchor === "start" ? 2 : x} y={H - PAD.b + 14} textAnchor={anchor} className="fill-current text-xs">
            {text}
            <title>{label}</title>
          </text>
        );
      })}
    </g>
  );
}

function Bars({ model }: { model: ChartModel }) {
  const scale = niceScale(model.series.flatMap((s) => s.values.filter((v): v is number => v !== null)));
  const y = linear(scale.min, scale.max, H - PAD.b, PAD.t);
  const band = (W - PAD.l - PAD.r) / model.labels.length;
  const bar = (band * 0.8) / model.series.length;
  return (
    <>
      <Axes model={model} scale={scale} />
      {model.series.map((s, si) =>
        s.values.map((v, i) => {
          if (v === null) return null;
          const x = PAD.l + i * band + band * 0.1 + si * bar;
          const top = Math.min(y(v), y(0));
          return (
            <rect key={`${si}-${i}`} x={x} y={top} width={Math.max(bar - 1, 1)} height={Math.abs(y(v) - y(0))} className={cls(si)}>
              <title>{`${model.labels[i]}: ${v}`}</title>
            </rect>
          );
        }),
      )}
    </>
  );
}

function Lines({ model }: { model: ChartModel }) {
  const scale = niceScale(model.series.flatMap((s) => s.values.filter((v): v is number => v !== null)), 4, false);
  const y = linear(scale.min, scale.max, H - PAD.b, PAD.t);
  const band = (W - PAD.l - PAD.r) / model.labels.length;
  return (
    <>
      <Axes model={model} scale={scale} />
      {model.series.map((s, si) => {
        // Points joined only across neighbours that both have a number: a skipped cell leaves a gap.
        let path = "";
        s.values.forEach((v, i) => {
          if (v === null) return;
          path += `${s.values[i - 1] === null || i === 0 ? "M" : "L"}${PAD.l + (i + 0.5) * band},${y(v)}`;
        });
        return (
          <g key={si} className={cls(si)}>
            <path d={path} fill="none" strokeWidth={2} />
            {s.values.map((v, i) => (v === null ? null : (
              <circle key={i} cx={PAD.l + (i + 0.5) * band} cy={y(v)} r={3}>
                <title>{`${model.labels[i]}: ${v}`}</title>
              </circle>
            )))}
          </g>
        );
      })}
    </>
  );
}

function Pie({ model }: { model: ChartModel }) {
  const slices = pieSlices(model);
  const cx = W / 2;
  const cy = H / 2;
  const r = H / 2 - 12;
  const pt = (a: number) => `${cx + r * Math.sin(a)},${cy - r * Math.cos(a)}`;
  if (slices.length === 0) return null;
  return (
    <>
      {slices.map((s, i) => (
        <path
          key={i}
          d={slices.length === 1 ? `M${cx},${cy - r}A${r},${r} 0 1 1 ${cx - 0.01},${cy - r}Z` : `M${cx},${cy}L${pt(s.start)}A${r},${r} 0 ${s.end - s.start > Math.PI ? 1 : 0} 1 ${pt(s.end)}Z`}
          className={`${cls(i)} stroke-background`}
          strokeWidth={1}
        >
          <title>{`${s.label}: ${s.value}`}</title>
        </path>
      ))}
    </>
  );
}

/** In-house SVG chart. Every label is an SVG text node (React escapes it); nothing sets innerHTML. */
export function ChartSvg({ type, model, title }: { type: "bar" | "line" | "pie"; model: ChartModel; title: string }) {
  return (
    <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={title} preserveAspectRatio="xMidYMid meet" className="h-full min-h-0 w-full min-w-0">
      <title>{title}</title>
      {type === "bar" ? <Bars model={model} /> : type === "line" ? <Lines model={model} /> : <Pie model={model} />}
    </svg>
  );
}

export function ChartLegend({ model, pie }: { model: ChartModel; pie: boolean }) {
  const items = pie ? pieSlices(model).map((s) => s.label) : model.series.map((s) => s.name);
  if (items.length < 2 && !pie) return null;
  return (
    <ul className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground" aria-label="Legend">
      {items.slice(0, 12).map((name, i) => (
        <li key={i} className="flex min-w-0 items-center gap-1">
          <span className={`inline-block size-2 shrink-0 rounded-sm ${BG_CLASS[i % BG_CLASS.length]}`} aria-hidden />
          <span className="truncate">{name}</span>
        </li>
      ))}
    </ul>
  );
}
