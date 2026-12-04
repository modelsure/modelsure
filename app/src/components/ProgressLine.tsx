import { fmtCount } from '../lib/format';

/** Determinate line + `148 / 150`. Never a spinner. */
export function ProgressLine({ done, total, label }: { done: number; total: number; label?: string }) {
  const pct = total > 0 ? Math.min(100, (done / total) * 100) : 0;
  return (
    <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done} aria-label={label ?? 'Progress'}>
      <span className="progress-track"><span className="progress-fill" style={{ width: `${pct}%` }} /></span>
      <span className="progress-text">{fmtCount(done)} / {fmtCount(total)}</span>
    </div>
  );
}
