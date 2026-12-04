// Pure helpers for the hand-written charts (docs/12 §8 of the brief: no chart library).

/** Ticks from 0 to a round maximum at or above `max`, about `count` steps of 1, 2, 2.5 or 5 × 10^k. */
export function niceTicks(max: number, count = 4): number[] {
  if (!(max > 0)) return [0, 1];
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  const top = Math.ceil(max / step - 1e-9) * step;
  const out: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) out.push(Math.round(v * 1e6) / 1e6);
  return out;
}

/** `fill` overrides the rank-order colour (a CSS colour, normally a `--cat-N` variable). */
export interface Series { id: string; label: string; values: number[]; fill?: string }

/** Per day, the [y0, y1] band of each series, stacked in the given order (first at the bottom). */
export function stack(series: Series[], days: number): { id: string; y0: number; y1: number }[][] {
  return Array.from({ length: days }, (_, d) => {
    let y = 0;
    return series.map((s) => {
      const v = Math.max(0, s.values[d] ?? 0);
      const band = { id: s.id, y0: y, y1: y + v };
      y += v;
      return band;
    });
  });
}

/** Column totals per day. */
export function totals(series: Series[], days: number): number[] {
  return Array.from({ length: days }, (_, d) => series.reduce((n, s) => n + Math.max(0, s.values[d] ?? 0), 0));
}

/**
 * The top `k` series by total, largest first, and the rest summed into one `other` series (docs/12 §6.2:
 * "top 5 workloads + other"). No `other` when nothing is left over.
 */
export function topK(series: Series[], k: number, otherLabel = 'Other'): Series[] {
  const sum = (s: Series) => s.values.reduce((n, v) => n + v, 0);
  const ranked = [...series].sort((a, b) => sum(b) - sum(a) || a.id.localeCompare(b.id));
  if (ranked.length <= k + 1) return ranked;
  const head = ranked.slice(0, k);
  const rest = ranked.slice(k);
  const n = Math.max(...rest.map((s) => s.values.length));
  const values = Array.from({ length: n }, (_, d) => rest.reduce((acc, s) => acc + (s.values[d] ?? 0), 0));
  return [...head, { id: 'other', label: `${otherLabel} (${rest.length})`, values }];
}

/** Indices of x labels to show so they never crowd: first, last, and evenly spaced in between. */
export function labelEvery(days: number, maxLabels: number): number[] {
  if (days <= maxLabels) return Array.from({ length: days }, (_, i) => i);
  const step = Math.ceil((days - 1) / (maxLabels - 1));
  const out: number[] = [];
  for (let i = 0; i < days; i += step) out.push(i);
  if (out.at(-1) !== days - 1) {
    if (days - 1 - out.at(-1)! < step) out.pop();
    out.push(days - 1);
  }
  return out;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** `2026-11-20` → `Nov 20`. */
export function shortDay(day: string): string {
  const [, m, d] = day.split('-').map(Number);
  return m && d ? `${MONTHS[m - 1]} ${d}` : day;
}

/** `2026-11-20` → `Fri 2026-11-20`, for the hover and the table. */
export function longDay(day: string): string {
  const t = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(t)) return day;
  return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(t).getUTCDay()]} ${day}`;
}

/** The fill for series `i` in rank order (--cat-1..6); `other` is always slate (--cat-6). At most six series. */
export function fillFor(s: Pick<Series, 'id' | 'fill'>, i: number): string {
  if (s.fill) return s.fill;
  return s.id === 'other' ? 'var(--cat-6)' : `var(--cat-${Math.min(i, 5) + 1})`;
}
