import type { ReactNode } from 'react';
import type { Formatted } from './formatOutput';
import type { Seg } from './textDiff';

/**
 * How marked words are tinted: `del` (only in the baseline, Iris tint), `ins` (only in the contender, Teal tint),
 * or `neutral` where the two sides are symmetric (Label's blinded A and B). Never a verdict colour.
 */
export type DiffTone = 'del' | 'ins' | 'neutral';

/** Output text; when `segments` is given, words not in the other output are marked. */
export function OutputText({ output, segments, label, tone = 'neutral' }: { output: Formatted; segments?: Seg[]; label?: string; tone?: DiffTone }) {
  return (
    <pre className="case-out" dir="auto" tabIndex={0} aria-label={label}>
      {output.kind === 'tool_call' && <span className="case-out-tool">tool call <b>{output.tool}</b>{'\n'}</span>}
      {segments
        ? segments.map((s, i) => (s.changed ? <mark key={i} className={`diff diff-${tone}`}>{s.text}</mark> : <span key={i}>{s.text}</span>))
        : output.text}
    </pre>
  );
}

/**
 * One side of a case: a heading, the output (wrapping mono, scrolls, never truncated), then its checks.
 * `note` sits under the heading, e.g. "identical to the baseline output".
 */
export function CaseOutputPanel({ title, sub, output, segments, tone, note, checks, meta }: {
  title: ReactNode;
  sub?: ReactNode;
  output: Formatted;
  segments?: Seg[];
  tone?: DiffTone;
  note?: ReactNode;
  checks?: ReactNode;
  meta?: ReactNode;
}) {
  return (
    <section className="case-panel">
      <header className="case-panel-head">
        <h3 className="case-panel-title">{title}</h3>
        {sub && <div className="case-panel-sub">{sub}</div>}
      </header>
      {note && <p className="case-panel-note">{note}</p>}
      <OutputText output={output} segments={segments} tone={tone} />
      {meta && <div className="case-panel-meta">{meta}</div>}
      {checks}
    </section>
  );
}
