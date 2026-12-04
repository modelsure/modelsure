import { fmtBracket, fmtSigned } from '../lib/format';

/** `−0.4 [−1.3, +0.5]`: point in --fg, bracket in --fg-muted, mono, tabular. */
export function Interval({ point, low, high, digits = 1 }: { point: number; low: number; high: number; digits?: number }) {
  return (
    <span className="interval">
      {fmtSigned(point, { digits })} <span className="bracket">[{fmtBracket(low, high, digits)}]</span>
    </span>
  );
}
