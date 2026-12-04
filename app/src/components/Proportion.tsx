import { fmtCount, fmtProportionParts } from '../lib/format';
import { useDetail } from '../lib/detail';

/**
 * How often two reviewers agreed (docs/12 §4). Simple: `agreed on 10 of 12`. Detailed: `83% [55, 95] · 12 reviewed
 * twice`, point in --fg, range in --fg-muted, mono, tabular. Inputs are percentages (Agreement.pct, ci95_low, ci95_high).
 * `agreed` defaults to the share of `n`, rounded.
 */
export function Proportion({ pct, low, high, n, agreed }: { pct: number; low: number; high: number; n: number; agreed?: number }) {
  const { level } = useDetail();
  const k = agreed ?? Math.round((pct / 100) * n);
  if (level !== 'detailed') return <span className="proportion-plain">agreed on {fmtCount(k)} of {fmtCount(n)}</span>;
  const p = fmtProportionParts(pct, low, high, n);
  return (
    <span className="proportion" aria-label={`${p.point}, likely between ${p.bracket.replace(', ', ' and ')}, ${fmtCount(n)} reviewed twice`}>
      <span aria-hidden="true">{p.point} <span className="bracket">[{p.bracket}]</span> <span className="n">· {fmtCount(n)} reviewed twice</span></span>
    </span>
  );
}
