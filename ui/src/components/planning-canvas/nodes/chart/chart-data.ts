import type { PlanningCanvasChartData, PlanningCanvasTableData } from "@paperclipai/shared";

export interface ChartSeries {
  name: string;
  /** One value per point; `null` where the cell is not a number (skipped, not drawn as 0). */
  values: Array<number | null>;
}

export interface ChartModel {
  labels: string[];
  series: ChartSeries[];
  /** Cells that were not numbers and were skipped. */
  skipped: number;
}

/** Why a chart has nothing to draw. */
export type ChartEmpty = "no-table" | "no-column" | "no-numbers";

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Reads the points of a chart out of its table. Value cells that are not numbers are skipped;
 * a row with no number in any chosen column is dropped. Labels are plain strings.
 */
export function buildChartModel(
  table: PlanningCanvasTableData | undefined,
  spec: Pick<PlanningCanvasChartData, "labelColumnId" | "valueColumnIds">,
): ChartModel | ChartEmpty {
  if (!table) return "no-table";
  const labelCol = table.columns.find((c) => c.id === spec.labelColumnId);
  const valueCols = spec.valueColumnIds.map((id) => table.columns.find((c) => c.id === id)).filter((c) => !!c);
  if (!labelCol || valueCols.length === 0) return "no-column";
  const labels: string[] = [];
  const series: ChartSeries[] = valueCols.map((c) => ({ name: c.name, values: [] }));
  let skipped = 0;
  for (const row of table.rows) {
    const cells = valueCols.map((c) => row.cells[c.id]);
    if (!cells.some(isNum)) {
      skipped += cells.filter((v) => v !== null && v !== undefined && v !== "").length;
      continue;
    }
    const label = row.cells[labelCol.id];
    labels.push(label === null || label === undefined ? "" : String(label));
    cells.forEach((v, i) => {
      if (isNum(v)) series[i].values.push(v);
      else {
        if (v !== null && v !== undefined && v !== "") skipped += 1;
        series[i].values.push(null);
      }
    });
  }
  if (labels.length === 0) return "no-numbers";
  return { labels, series, skipped };
}

export interface Scale {
  min: number;
  max: number;
  ticks: number[];
}

/** A "nice" linear scale that always includes 0 for bars and spans the data. */
export function niceScale(values: number[], tickCount = 4, includeZero = true): Scale {
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  if (!values.length) {
    lo = 0;
    hi = 1;
  }
  if (includeZero) {
    lo = Math.min(lo, 0);
    hi = Math.max(hi, 0);
  }
  if (lo === hi) hi = lo + 1;
  const rough = (hi - lo) / tickCount;
  const mag = 10 ** Math.floor(Math.log10(rough));
  const norm = rough / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
  const min = Math.floor(lo / step) * step;
  const max = Math.ceil(hi / step) * step;
  const ticks: number[] = [];
  for (let t = min, i = 0; t <= max + step / 2 && i < 100; t += step, i += 1) ticks.push(Number(t.toPrecision(12)));
  return { min: ticks[0], max: ticks[ticks.length - 1], ticks };
}

/** Maps a value in [min, max] onto [from, to]. */
export function linear(min: number, max: number, from: number, to: number) {
  const span = max - min || 1;
  return (v: number) => from + ((v - min) / span) * (to - from);
}

export interface PieSlice {
  label: string;
  value: number;
  start: number;
  end: number;
}

/** Slices of the first series; zero and negative values have no area and are skipped. Angles are radians from 12 o'clock. */
export function pieSlices(model: ChartModel): PieSlice[] {
  const first = model.series[0];
  const items = model.labels.map((label, i) => ({ label, value: first.values[i] })).filter((s): s is { label: string; value: number } => s.value !== null && s.value > 0);
  const total = items.reduce((sum, s) => sum + s.value, 0);
  let angle = 0;
  return items.map((s) => {
    const start = angle;
    angle += (s.value / total) * Math.PI * 2;
    return { ...s, start, end: angle };
  });
}

export function formatTick(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${Number((v / 1e9).toPrecision(3))}B`;
  if (abs >= 1e6) return `${Number((v / 1e6).toPrecision(3))}M`;
  if (abs >= 1e4) return `${Number((v / 1e3).toPrecision(3))}k`;
  return String(Number(v.toPrecision(4)));
}
