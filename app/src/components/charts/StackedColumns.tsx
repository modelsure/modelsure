// Stacked columns per day (docs/12 §6.2 chart rules): the title is a question, one caption sentence, a labelled
// y axis with units, a legend naming every series, --cat-1..6 in rank order (never verdict colours), tabular
// figures, a visually hidden table with the same numbers, and the day's values on hover or arrow keys.
// Hand-written SVG; no lines, pies, gauges, sparklines or animation.
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { fillFor, labelEvery, longDay, niceTicks, shortDay, stack, totals, type Series } from './chartMath';
import css from './charts.module.css';

export interface StackedColumnsProps {
  /** The question the chart answers, e.g. "Where does your model spend go?" */
  title: string;
  /** One sentence: what is drawn and how to read it. */
  caption: string;
  /** Oldest first, `YYYY-MM-DD`. */
  days: string[];
  /** Rank order, largest first: drawn bottom-up and coloured --cat-1, --cat-2, … The series with id `other` takes --cat-6. */
  series: Series[];
  /** Axis title with its unit, e.g. "Dollars a day". */
  yLabel: string;
  /** Formats a value for the axis, the hover and the table, e.g. `$42` or `1,204`. */
  format: (v: number) => string;
  /** Short axis tick format (defaults to `format`). */
  formatTick?: (v: number) => string;
  /** Label for the totals row and the hover's total line. Omit to hide the total. */
  totalLabel?: string;
  /** Heading level of the title inside its panel. */
  as?: 'h2' | 'h3';
  height?: number;
  /** Keep the title and caption for assistive tech only, when the panel around the chart already says them. */
  hideHead?: boolean;
  /** Smaller type and margins, for a chart inside a tile. */
  compact?: boolean;
}

const MIN_DAYS = 3;
const MFULL = { top: 8, right: 4, bottom: 22, left: 48 };
const MC = { top: 6, right: 2, bottom: 20, left: 40 };
const GAP = 2;
const R = 3;

/** A column segment; the top one gets rounded data-end corners, square at the baseline. */
function segPath(x: number, y: number, w: number, h: number, round: boolean): string {
  if (!round) return `M${x},${y}h${w}v${h}h${-w}Z`;
  const r = Math.min(R, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => setW(Math.round(entries[0]!.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

export function StackedColumns({
  title, caption, days, series, yLabel, format, formatTick = format, totalLabel, as: H = 'h3', height = 184, hideHead = false, compact = false,
}: StackedColumnsProps) {
  const M = compact ? MC : MFULL;
  const id = useId();
  const [box, width] = useWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const [pinned, setPinned] = useState(false);
  useEffect(() => { setActive(null); }, [days.length]);

  const head = (
    <>
      <H className={hideHead ? 'visually-hidden' : css.title} id={`${id}-t`}>{title}</H>
      <p className={hideHead ? 'visually-hidden' : css.caption} id={`${id}-c`}>{caption}</p>
    </>
  );

  if (days.length < MIN_DAYS) {
    return (
      <figure className={css.figure} aria-labelledby={`${id}-t`}>
        {head}
        <p className={css.empty}>Charts appear after {MIN_DAYS} days of traffic.</p>
      </figure>
    );
  }

  const tot = totals(series, days.length);
  const ticks = niceTicks(Math.max(...tot));
  const top = ticks.at(-1)!;
  const plotW = Math.max(0, width - M.left - M.right);
  const plotH = height - M.top - M.bottom;
  const band = plotW / days.length;
  const colW = Math.max(3, Math.min(24, band * 0.62));
  const y = (v: number) => M.top + plotH - (v / top) * plotH;
  const x = (d: number) => M.left + band * d + (band - colW) / 2;
  const bands = stack(series, days.length);
  const shown = labelEvery(days.length, Math.max(2, Math.floor(plotW / (compact ? 72 : 64))));
  const tickTs = compact ? [ticks[0]!, top] : ticks;

  const onKey = (e: KeyboardEvent<SVGSVGElement>) => {
    const last = days.length - 1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      setActive((a) => (a === null ? last : Math.max(0, Math.min(last, a + (e.key === 'ArrowRight' ? 1 : -1)))));
    } else if (e.key === 'Home') { e.preventDefault(); setActive(0); }
    else if (e.key === 'End') { e.preventDefault(); setActive(last); }
    else if (e.key === 'Escape') setActive(null);
  };

  // The readout sits beside the hovered column, never on top of it: right of it, or left when there is no room.
  const TIP_W = 196;
  const tipRight = active !== null && x(active) + colW + 10 + TIP_W <= width;
  const tipLeft = active === null ? 0 : tipRight ? x(active) + colW + 10 : Math.max(0, x(active) - 10 - TIP_W);

  return (
    <figure className={`${css.figure}${compact ? ` ${css.compact}` : ''}`} aria-labelledby={`${id}-t`}>
      {head}
      <ul className={css.legend} aria-label="Legend">
        {series.map((s, i) => (
          <li key={s.id} className={css.legendItem}>
            <span className={css.swatch} style={{ background: fillFor(s, i) }} aria-hidden="true" />
            <span className={s.id === 'other' ? undefined : 'mono'}>{s.label}</span>
          </li>
        ))}
      </ul>
      {!compact && <p className={css.yLabel} aria-hidden="true">{yLabel}</p>}
      <div className={css.plot} ref={box} onMouseLeave={() => { if (!pinned) setActive(null); }}>
        {width > 0 && (
          <svg
            width={width} height={height} className={css.svg} tabIndex={0} role="img"
            aria-label={`${title} ${caption} The same numbers are in the table below. Use the left and right arrow keys to read each day.`}
            onKeyDown={onKey} onFocus={() => setPinned(true)} onBlur={() => { setPinned(false); setActive(null); }}
          >
            {tickTs.map((t) => (
              <g key={t} aria-hidden="true">
                <line x1={M.left} x2={M.left + plotW} y1={y(t)} y2={y(t)} className={t === 0 ? css.baseline : css.grid} />
                <text x={M.left - 6} y={y(t)} dy="0.32em" textAnchor="end" className={css.tick}>{formatTick(t)}</text>
              </g>
            ))}
            {active !== null && (
              <rect x={M.left + band * active} y={M.top} width={band} height={plotH} className={css.hoverBand} aria-hidden="true" />
            )}
            {bands.map((col, d) => {
              const topI = col.reduce((t, b, i) => (b.y1 > b.y0 ? i : t), -1);
              return (
                <g key={days[d]} aria-hidden="true" className={active !== null && active !== d ? css.dim : undefined}>
                  {col.map((b, i) => {
                    const y0 = y(b.y0);
                    const y1 = y(b.y1);
                    const gap = i > 0 && y0 - y1 > GAP + 1 ? GAP : 0;
                    const h = Math.max(0, y0 - y1 - gap);
                    if (h <= 0) return null;
                    return <path key={b.id} d={segPath(x(d), y1, colW, h, i === topI)} style={{ fill: fillFor(series[i]!, i) }} />;
                  })}
                </g>
              );
            })}
            {shown.map((d) => (
              <text key={d} x={x(d) + colW / 2} y={height - 6} textAnchor={d === 0 && band < 40 ? 'start' : d === days.length - 1 && band < 40 ? 'end' : 'middle'} className={css.tick} aria-hidden="true">
                {shortDay(days[d]!)}
              </text>
            ))}
            {days.map((day, d) => (
              <rect key={day} x={M.left + band * d} y={M.top} width={band} height={plotH} fill="transparent" onMouseEnter={() => setActive(d)} aria-hidden="true" />
            ))}
          </svg>
        )}
        {active !== null && (
          <div className={css.tip} style={{ left: tipLeft, width: TIP_W }} role="status">
            <div className={css.tipDay}>{longDay(days[active]!)}</div>
            <table className={css.tipTable}>
              <tbody>
                {totalLabel && (
                  <tr className={css.tipTotal}><td className="num">{format(tot[active]!)}</td><td>{totalLabel}</td></tr>
                )}
                {[...series].map((s, i) => ({ s, i })).reverse().map(({ s, i }) => (
                  <tr key={s.id}>
                    <td className="num">{format(s.values[active] ?? 0)}</td>
                    <td><span className={css.key} style={{ background: fillFor(s, i) }} aria-hidden="true" /><span className={s.id === 'other' ? undefined : 'mono'}>{s.label}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <div className="visually-hidden">
      <table>
        <caption>{title} {yLabel}.</caption>
        <thead>
          <tr><th scope="col">Day</th>{series.map((s) => <th key={s.id} scope="col">{s.label}</th>)}{totalLabel && <th scope="col">{totalLabel}</th>}</tr>
        </thead>
        <tbody>
          {days.map((day, d) => (
            <tr key={day}>
              <th scope="row">{longDay(day)}</th>
              {series.map((s) => <td key={s.id}>{format(s.values[d] ?? 0)}</td>)}
              {totalLabel && <td>{format(tot[d]!)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </figure>
  );
}
