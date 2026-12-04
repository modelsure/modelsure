import { fmtSigned } from '../../lib/format';
import { largestShift, type StrataRow } from './strata';

const pct = (v: number | null) => (v === null ? '—' : `${v}%`);

/** Traffic-type shares old vs new, as a table: what the benchmark now covers that it did not. No chart. */
export function StrataDiff({ rows, fromLabel, toLabel }: { rows: StrataRow[]; fromLabel: string; toLabel: string }) {
  const max = largestShift(rows);
  return (
    <div className="tbl-wrap">
      <table className="tbl strata-diff">
        <caption className="visually-hidden">Share of live traffic per traffic type, {fromLabel} against {toLabel}</caption>
        <thead>
          <tr>
            <th scope="col">Traffic type</th>
            <th scope="col" className="num">{fromLabel}</th>
            <th scope="col" className="num">{toLabel}</th>
            <th scope="col" className="num">Change, points</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const change = (r.after ?? 0) - (r.before ?? 0);
            return (
              <tr key={r.stratum} className={max === r ? 'strata-max' : undefined}>
                <td className="mono">{r.stratum}{r.before === null ? <span className="subtle"> · new</span> : r.after === null ? <span className="subtle"> · removed</span> : null}</td>
                <td className="num">{pct(r.before)}</td>
                <td className="num">{pct(r.after)}</td>
                <td className="num">{fmtSigned(change, { digits: 0 })}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
