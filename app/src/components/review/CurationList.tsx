import { useId, useState } from 'react';
import { Link } from 'react-router';
import type { CurationAction } from '@fixtures/types';
import { useDataSource } from '../../data/context';
import { Button } from '../Button';
import { ErrorLine } from '../EmptyState';
import { fmtDateTime } from '../../lib/format';
import { caseNoOf, toSettings } from '../../lib/href';
import { CURATION_TEXT } from './curationText';

const HINT: Record<CurationAction['action'], string> = {
  approve: 'The case stays in the next version as it is.',
  remove: 'The case is left out of the next version.',
  baseline_wrong: "Your current model's recorded answer is not the reference to compare with; the next version marks it.",
};

/**
 * Curation actions on a bench (spec §3.3): case · action · note · who · when · for which version. Each is an
 * audit line; none of them edits the frozen bench. `caseHref` makes the case a link.
 */
export function CurationList({ actions, caseHref, showCase = true }: {
  actions: CurationAction[];
  caseHref?: (caseId: string) => string | null;
  showCase?: boolean;
}) {
  return (
    <div className="tbl-wrap">
      <table className="tbl curation-tbl">
        <thead>
          <tr>
            {showCase && <th scope="col">Case</th>}
            <th scope="col">Action</th>
            <th scope="col">Note</th>
            <th scope="col">By</th>
            <th scope="col">When</th>
            <th scope="col" className="num">For</th>
          </tr>
        </thead>
        <tbody>
          {actions.map((a) => {
            const href = caseHref?.(a.case_id) ?? null;
            return (
              <tr key={a.id}>
                {showCase && <td className="nw">{href ? <Link className="mono" to={href}>{caseNoOf(a.case_id)}</Link> : <span className="mono">{caseNoOf(a.case_id)}</span>}</td>}
                <td className="nw cur-action">{CURATION_TEXT[a.action]}</td>
                <td className="cur-note">{a.note}</td>
                <td className="mono nw">{a.by}</td>
                <td className="num">{fmtDateTime(a.at)}</td>
                <td className="num">v{a.applies_to_version}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** One line under a curation list: where the actions are kept. */
export function CurationAuditLine() {
  return <p className="note">Each action is kept in <Link to={toSettings('audit')}>Settings · Audit</Link> with who and when.</p>;
}

/**
 * Approve, remove, or flag the baseline answer as wrong, each with a note (required). Applies to the next bench
 * version; the frozen bench and its results do not change.
 */
export function CurateForm({ benchId, caseId, nextVersion, onDone }: {
  benchId: string;
  caseId: string;
  nextVersion: number;
  onDone: (a: CurationAction) => void;
}) {
  const ds = useDataSource();
  const noteId = useId();
  const hintId = useId();
  const [action, setAction] = useState<CurationAction['action']>('approve');
  const [note, setNote] = useState('');
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const empty = !note.trim();
  const NOTE_FIX = 'Write a note: what is wrong with this case, or why it stays, in one sentence.';

  const save = async () => {
    setTouched(true);
    if (empty) return;
    setSaving(true);
    setError(null);
    try {
      const a = await ds.curate({ bench_id: benchId, case_id: caseId, action, note });
      setNote('');
      setTouched(false);
      onDone(a);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="curate-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <fieldset className="curate-actions">
        <legend className="field-label">Correct <span className="mono">{caseNoOf(caseId)}</span> for v{nextVersion}</legend>
        {(Object.keys(CURATION_TEXT) as CurationAction['action'][]).map((k) => (
          <label key={k} className="check"><input type="radio" name={`curate-${caseId}`} checked={action === k} onChange={() => setAction(k)} /> {CURATION_TEXT[k]}</label>
        ))}
      </fieldset>
      <p className="note">{HINT[action]}</p>
      <div className="field">
        <label className="field-label" htmlFor={noteId}>Note</label>
        <textarea id={noteId} className="textarea" value={note} rows={2} onChange={(e) => setNote(e.target.value)}
          aria-invalid={touched && empty ? 'true' : undefined} aria-describedby={hintId}
          placeholder="Near-duplicate of c0016: same message and the same expected reply." />
        <span className="field-hint" id={hintId}>{touched && empty ? NOTE_FIX : 'Required. It goes into the audit trail.'}</span>
      </div>
      <div className="settings-actions">
        <Button type="submit" disabled={saving}>{saving ? 'Saving' : 'Save for the next version'}</Button>
      </div>
      {error && <ErrorLine>{error}</ErrorLine>}
    </form>
  );
}
