// Horizontal bars on one scale from zero, one per row, the value printed at the end (docs/12 §6.2 chart rules).
// Every value is printed as text, so nothing hides behind hover; a likely range, when given, is drawn as a
// whisker over the bar end. Plain HTML, no library.
import css from './charts.module.css';

export interface BarItem {
  id: string;
  label: string;
  value: number;
  /** Likely range, drawn only when `showRange`. */
  low?: number | null;
  high?: number | null;
  /** Darker fill: the reference row (for spend, today). */
  emphasis?: boolean;
  /** Short text after the value, e.g. a signed difference. */
  note?: string | null;
}

export function BarList({ items, format, showRange = false, label }: {
  items: BarItem[]; format: (v: number) => string; showRange?: boolean; label: string;
}) {
  const max = Math.max(1, ...items.map((i) => Math.max(i.value, showRange ? (i.high ?? 0) : 0)));
  const pct = (v: number) => `${Math.max(0, Math.min(100, (v / max) * 100))}%`;
  return (
    <ul className={css.bars} aria-label={label}>
      {items.map((i) => {
        const range = showRange && i.low != null && i.high != null;
        return (
          <li key={i.id} className={css.barRow}>
            <span className={css.barLabel}>{i.label}</span>
            <span className={css.barTrack} aria-hidden="true">
              <span className={`${css.barFill}${i.emphasis ? ` ${css.barStrong}` : ''}`} style={{ width: pct(i.value) }} />
              {range && <span className={css.whisker} style={{ left: pct(i.low!), width: `calc(${pct(i.high!)} - ${pct(i.low!)})` }} />}
            </span>
            <span className={css.barValue}>
              {format(i.value)}
              {range && <span className={css.barRange}> [{format(i.low!)}, {format(i.high!)}]</span>}
              {i.note && <span className={css.barNote}>{i.note}</span>}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
