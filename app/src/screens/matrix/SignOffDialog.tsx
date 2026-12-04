import { useEffect, useId, useState } from 'react';
import type { Agreement, Contender, SignOff } from '@fixtures/types';
import { useDataSource } from '../../data/context';
import { Button } from '../../components/Button';
import { Dialog } from '../../components/Dialog';
import { ErrorLine } from '../../components/EmptyState';
import { Interval } from '../../components/Interval';
import { Proportion } from '../../components/Proportion';
import { VerdictLabel } from '../../components/VerdictLabel';
import { fmtCount } from '../../lib/format';
import { planName, type Plan } from '../../lib/plans';
import type { SignOffMove } from '../../lib/signoff';

/** The recorded decision (docs/12 §4). The config change is never applied. */
export function SignOffDialog({ open, onClose, onRecorded, plan, snapshotId, moves, contenders, format }: {
  open: boolean;
  onClose: () => void;
  onRecorded: (s: SignOff) => void;
  plan: Plan;
  snapshotId: string;
  moves: SignOffMove[];
  contenders: Contender[];
  format: 'litellm' | 'patch';
}) {
  const ds = useDataSource();
  const noteId = useId();
  const hintId = useId();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const [agreement, setAgreement] = useState<Map<string, Agreement>>(new Map());
  const C = new Map(contenders.map((c) => [c.id, c]));
  const benchKey = moves.map((m) => m.run?.bench_id ?? '').join(',');

  useEffect(() => {
    if (!open) return;
    let live = true;
    const ids = [...new Set(benchKey.split(',').filter(Boolean))];
    Promise.all(ids.map((id) => ds.getAgreement(id).catch(() => null))).then((list) => {
      if (live) setAgreement(new Map(list.filter((a): a is Agreement => !!a).map((a) => [a.bench_id, a])));
    });
    return () => { live = false; };
  }, [open, ds, benchKey]);

  useEffect(() => { if (!open) { setNote(''); setError(null); setTouched(false); setBusy(false); } }, [open]);

  const empty = !note.trim();
  const record = async () => {
    setTouched(true);
    if (empty) return;
    setBusy(true);
    setError(null);
    try {
      const so = await ds.recordSignOff({ snapshotId, planId: plan.id, note, format });
      onRecorded(so);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} title={`Record decision: ${planName(plan, (id) => C.get(id)?.label ?? id, moves.length).name}`}
      actions={<Button variant="primary" size={28} onClick={record} disabled={busy}>{busy ? 'Recording' : 'Record decision'}</Button>}>
      <div className="tbl-wrap">
        <table className="tbl signoff-moves">
          <caption className="visually-hidden">Workloads this decision moves</caption>
          <thead>
            <tr>
              <th scope="col">Workload</th><th scope="col">From → To</th><th scope="col">Answer</th>
              <th scope="col" className="num">Likely range</th><th scope="col" className="num">Test cases</th><th scope="col" className="num">Reviewer agreement</th>
            </tr>
          </thead>
          <tbody>
            {moves.map((m) => {
              const ag = m.run ? agreement.get(m.run.bench_id) : undefined;
              return (
                <tr key={m.workload_id}>
                  <td className="mono">{m.workload_id}</td>
                  <td className="mono">{C.get(m.from_contender_id)?.label ?? m.from_contender_id} → {C.get(m.to_contender_id)?.label ?? m.to_contender_id}</td>
                  <td><VerdictLabel verdict={m.verdict} lower tag={m.least_bad ? 'closest option' : null} /></td>
                  <td className="num">{m.run ? <Interval point={m.run.quality_diff_pts} low={m.run.ci_low} high={m.run.ci_high} /> : '—'}</td>
                  <td className="num">{m.run ? fmtCount(m.run.n) : '—'}</td>
                  <td className="num">{ag ? <Proportion pct={ag.pct} low={ag.ci95_low} high={ag.ci95_high} n={ag.double_reviewed} /> : <span className="subtle">none</span>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="note">Likely range: quality points compared with your current model, at the level used for every result on Compare.</p>
      <div className="field">
        <label className="field-label" htmlFor={noteId}>Note (required)</label>
        <textarea id={noteId} className="textarea" value={note} onChange={(e) => setNote(e.target.value)}
          aria-invalid={touched && empty ? 'true' : undefined} aria-describedby={hintId} required />
        <span className="field-hint" id={hintId}>
          {touched && empty ? 'Write a note for the audit trail, for example "Before the 2027-01-01 price change."' : 'Why this decision, for the audit trail.'}
        </span>
      </div>
      <p className="muted" style={{ fontSize: 'var(--text-sm)' }}>The config change is not applied. ModelSure records the decision and the change's hash.</p>
      {error && <ErrorLine>{error}</ErrorLine>}
    </Dialog>
  );
}
