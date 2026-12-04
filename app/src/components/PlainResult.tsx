import type { ReactNode } from 'react';
import { Fragment } from 'react';
import { plainResult, type PlainInput, type PlainText } from '../lib/plain';
import { useDetail } from '../lib/detail';
import { STATISTICS_OVERVIEW } from '../lib/terms';
import { fmtCount, sentence } from '../lib/format';
import { VerdictLabel } from './VerdictLabel';
import { Interval } from './Interval';
import { ShowNumbers } from './ShowNumbers';
import { ProgressLine } from './ProgressLine';

export interface PlainResultProps { input: PlainInput; variant: 'cell' | 'summary' | 'line'; numbers?: 'auto' | 'closed' | 'open';
  /** Summary variant only: a chart or breakdown shown inside the same "Show the numbers" block. */
  extra?: ReactNode }

/**
 * One result in plain words (docs/12 §3). `cell`: the three lines of a Compare result (§3.2; the range bar is
 * the caller's, Detailed only). `summary`: headline, sentences and the numbers one step away (§3.3). `line`: one
 * line for lists. Every word comes from lib/plain.ts.
 */
export function PlainResult({ input, variant, numbers = 'auto', extra }: PlainResultProps) {
  const p = plainResult(input);
  const { level } = useDetail();
  const open = numbers === 'auto' ? undefined : numbers === 'open';
  if (variant === 'cell') return <PlainCell p={p} input={input} detailed={level === 'detailed'} />;
  if (variant === 'line') {
    return (
      <span className="plain-line" dir="auto">
        <Word p={p} />
        <span className="plain-line-text">{p.verdict ? p.headline : p.cell[1] || p.cell[2]}</span>
        {p.cost && <span className="plain-cost">{p.speed ? `${p.cost} · ${p.speed}` : p.cost}</span>}
        {numbers !== 'auto' && <Numbers p={p} open={open} />}
      </span>
    );
  }
  return (
    <div className="plain-summary" dir="auto">
      <p className="plain-head"><Word p={p} /><span className="plain-headline">{p.headline}</span></p>
      <p className="plain-sentences">{p.summary.startsWith(`${p.headline}.`) ? p.summary.slice(p.headline.length + 1).trim() : p.summary}</p>
      {(p.money || p.speed) && <p className="plain-money">{[p.money && sentence(p.money), p.speed && (p.money ? p.speed : sentence(p.speed))].filter(Boolean).join(' · ')}.</p>}
      {p.flag && <p className="plain-flag">{p.flag}.</p>}
      <Numbers p={p} open={open} extra={extra} />
    </div>
  );
}

function Word({ p }: { p: PlainText }) {
  if (p.verdict) return <VerdictLabel verdict={p.verdict} tag={p.tag as 'best available' | 'closest option' | null} />;
  return <span className="cell-state">{p.word}</span>;
}

/** ShowNumbers content (§3.3): the lines, then "How this was measured". */
export function Numbers({ p, open, extra }: { p: PlainText; open?: boolean; extra?: ReactNode }) {
  return (
    <ShowNumbers open={open}>
      {p.why.length > 0 && (
        <ul className="numbers-why">
          {p.why.map((l) => <li key={l}>{l}</li>)}
        </ul>
      )}
      <ul className="numbers-list">
        {p.numbers.lines.map((l) => <li key={l}>{l}</li>)}
      </ul>
      <p className="numbers-measured">
        <strong>How this was measured:</strong> {p.numbers.measured} <a href={STATISTICS_OVERVIEW} target="_blank" rel="noreferrer">Read more</a>
      </p>
      {extra}
    </ShowNumbers>
  );
}

function PlainCell({ p, input, detailed }: { p: PlainText; input: PlainInput; detailed: boolean }) {
  const run = input.run;
  if (!p.verdict) {
    return (
      <>
        <span className="cell-state">{p.cell[0]}</span>
        {input.running ? <ProgressLine done={input.running.done} total={input.running.total} /> : p.cell[1] && <span className="cell-state-sub">{p.cell[1]}</span>}
        {p.cell[2] && <span className="cell-state-sub">{p.cell[2]}</span>}
      </>
    );
  }
  const line1 = (
    <span className="c1">
      <span className="c1-left"><Word p={p} /></span>
      <span className="cost">{p.cost}</span>
    </span>
  );
  if (detailed && run) {
    const partial = run.n < input.bench.case_count;
    const quals = p.limits.map((l) => l.split(':')[0]!);
    return (
      <>
        {line1}
        <span className="c3">
          <Interval point={run.quality_diff_pts} low={run.ci_low} high={run.ci_high} />
          <span className="c3-meta">
            <span>{fmtCount(run.n)}{partial ? ` of ${fmtCount(input.bench.case_count)}` : ''} test cases</span>
            {p.speed && <> <span className={p.flag ? 'c3-flag' : undefined}>· {p.speed}</span></>}
            {quals.map((q) => <Fragment key={q}> <span>· {q}</span></Fragment>)}
          </span>
        </span>
      </>
    );
  }
  return (
    <>
      {line1}
      <span className="c2 plain-c2">{p.cell[1]}</span>
      <span className={`c3 plain-c3${p.flag ? ' c3-flag' : ''}`}>{p.cell[2]}</span>
    </>
  );
}
