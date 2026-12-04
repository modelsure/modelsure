// The status of one workload as shape + word (+ a quiet treatment). Never a verdict colour: green and red are kept
// for the three answers. Shapes avoid the answer marks (disc, cross, ring).
import type { WorkloadStatus } from '@fixtures/types';
import { statusLabel } from '../../lib/plain';
import css from './home.module.css';

type Kind = WorkloadStatus['kind'];

/** 10 px shapes: hourglass (retires), down arrow (cheaper), dots (waiting on you), check (recorded), equals (stay), dash (none). */
export function StatusShape({ kind }: { kind: Kind }) {
  const p = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" focusable="false" className={css.shape}>
      {kind === 'retiring' && <path d="M2 1h6L2 9h6Z" {...p} />}
      {kind === 'better_option' && <path d="M5 1v7.5M1.75 5.5 5 8.5l3.25-3" {...p} />}
      {kind === 'needs_review' && <g fill="currentColor"><circle cx="1.5" cy="5" r="1.1" /><circle cx="5" cy="5" r="1.1" /><circle cx="8.5" cy="5" r="1.1" /></g>}
      {kind === 'decided' && <path d="M1.5 5.25 4 7.75 8.5 2.25" {...p} />}
      {kind === 'right_model' && <path d="M1.5 3.5h7M1.5 6.5h7" {...p} />}
      {kind === 'no_results' && <path d="M2 5h6" {...p} strokeDasharray="1.5 1.5" />}
    </svg>
  );
}

const TONE: Record<Kind, string> = {
  retiring: css.toneCaution!, better_option: css.toneAccent!, needs_review: css.toneInk!, decided: css.toneQuiet!, right_model: css.toneQuiet!, no_results: css.toneNone!,
};

export function StatusChip({ s }: { s: WorkloadStatus }) {
  return <span className={`${css.chip} ${TONE[s.kind]}`}><StatusShape kind={s.kind} />{statusLabel(s)}</span>;
}

/** The same treatment for a count in the list header: "3 Retire in 55 days". */
export function StatusCount({ kind, n, label }: { kind: Kind; n: number; label: string }) {
  return <span className={`${css.chip} ${css.chipCount} ${TONE[kind]}`}><StatusShape kind={kind} /><span className="num">{n}</span> {label}</span>;
}
