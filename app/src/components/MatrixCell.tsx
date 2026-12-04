import { Fragment, type KeyboardEventHandler } from 'react';
import type { Bench, Run } from '@fixtures/types';
import { Link } from 'react-router';
import type { Scale } from '../lib/scale';
import { fmtCount, fmtPct, runCostPct } from '../lib/format';
import { cellQualifiers, plainResult, type PlainInput } from '../lib/plain';
import { useDetail } from '../lib/detail';
import type { RetireTag } from '../lib/verdict';
import { VerdictLabel } from './VerdictLabel';
import { IntervalBar } from './IntervalBar';
import { Interval } from './Interval';
import { ProgressLine } from './ProgressLine';

export interface MatrixCellProps {
  run: Run | null;
  bench: Bench;
  scale: Scale;
  href: string;
  selected: boolean;
  /** Retirement tag on the row's recommended model. */
  tag: RetireTag | null;
  /** Everything the plain sentences need (lib/plainInput.ts builds it). */
  plain: PlainInput;
  state?: 'running' | 'error';
  progress?: { done: number; total: number };
  error?: string;
  /** Roving tab index for arrow-key navigation in the grid. */
  tabIndex?: number;
  /** Accessible names of the row and column. */
  rowName?: string;
  colName?: string;
  /** Arrow-key handler for grid navigation, on the link itself. */
  onKeyDown?: KeyboardEventHandler<HTMLAnchorElement>;
  /** No run because the testing budget is used up (spec §3.4). Shown only when `run` is null. */
  held?: { estimate_usd: number; held_at: string } | null;
  /** Early stopping is on: a run with fewer test cases than the benchmark stopped early. */
  earlyStop?: boolean;
}

/**
 * 216 × 80 result on Compare (docs/12 §3.2). Simple: answer + cost; the headline; one qualifier. Detailed: answer +
 * cost; the range bar on the shared scale; the figure with its range and test cases. The whole result is one
 * link to the test cases behind it; its accessible name carries the plain summary and the numbers.
 */
export function MatrixCell({ run, bench, scale, href, selected, tag, plain, state, progress, error, tabIndex, rowName, colName, replayLevel, onKeyDown, held, earlyStop }: MatrixCellProps & { replayLevel?: string }) {
  const { level } = useDetail();
  const where = rowName && colName ? `${rowName} × ${colName}: ` : '';
  const p = plainResult({
    ...plain, run, tag,
    running: state === 'running' && progress ? progress : null,
    held: !run && held ? held : null,
    error: state === 'error' ? (error ?? 'no result') : null,
    earlyStop,
  });
  const common = { className: 'cell-link', to: href, tabIndex, onKeyDown, dir: 'auto', 'data-cell': true } as const;

  if (state === 'running') {
    return (
      <Link {...common} aria-label={`${where}${p.summary}`}>
        <span className="cell-state">{p.cell[0]}</span>
        {progress && <ProgressLine done={progress.done} total={progress.total} />}
        <span className="cell-state-sub" aria-hidden="true">{p.cell[2]}</span>
      </Link>
    );
  }
  if (!p.verdict || !run) {
    return (
      <Link {...common} aria-label={`${where}${p.summary}`}>
        <span className="cell-state">{p.cell[0]}</span>
        {p.cell[1] && <span className="cell-state-sub" aria-hidden="true">{p.cell[1]}</span>}
        {p.cell[2] && <span className="cell-state-sub" aria-hidden="true">{p.cell[2]}</span>}
      </Link>
    );
  }
  const label = `${where}${p.word}${tag ? `, ${tag}` : ''}. ${p.summary}${p.flag ? ` ${p.flag}.` : ''}${p.speed ? ` Speed: ${p.speed}.` : ''} ${p.numbers.lines.join(' ')}`;
  const line1 = (
    <span className="c1" aria-hidden="true">
      <span className="c1-left"><VerdictLabel verdict={run.verdict} tag={tag} /></span>
      <span className="cost">{level === 'detailed' ? fmtPct(runCostPct(run)) : p.cost}</span>
    </span>
  );
  if (level !== 'detailed') {
    return (
      <Link {...common} aria-current={selected ? 'true' : undefined} aria-label={label}>
        {line1}
        <span className="c2 plain-c2" aria-hidden="true">{p.cell[1]}</span>
        <span className={`c3 plain-c3${p.flag ? ' c3-flag' : ''}`} aria-hidden="true">{p.cell[2]}</span>
      </Link>
    );
  }
  const quals = cellQualifiers(run, replayLevel);
  const partial = run.n < bench.case_count;
  if (partial && earlyStop) quals.unshift('stopped early');
  if (p.flag) quals.unshift(p.cell[2]);
  const nText = `${fmtCount(run.n)}${partial ? ` of ${fmtCount(bench.case_count)}` : ''} test cases`;
  return (
    <Link {...common} aria-current={selected ? 'true' : undefined} aria-label={label}>
      {line1}
      <span className="c2" aria-hidden="true">
        <IntervalBar low={run.ci_low} high={run.ci_high} point={run.quality_diff_pts} verdict={run.verdict} scale={scale}
          margin={run.margin_pts} noise={[bench.noise_floor.ci95_low, bench.noise_floor.ci95_high]} />
      </span>
      <span className="c3" aria-hidden="true">
        <Interval point={run.quality_diff_pts} low={run.ci_low} high={run.ci_high} />
        <span className="c3-meta">
          <span>{nText}</span>{quals.map((q) => <Fragment key={q}> <span>· {q}</span></Fragment>)}
        </span>
      </span>
    </Link>
  );
}
