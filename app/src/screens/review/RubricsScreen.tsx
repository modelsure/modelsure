import { useEffect, useId, useState } from 'react';
import { Link, useParams } from 'react-router';
import type { ActivityEntry, Bench, Rubric, Workload } from '@fixtures/types';
import type { DataSource } from '../../data/DataSource';
import { useDataSource, useSession } from '../../data/context';
import { useReloadable } from '../../data/hooks';
import { Button } from '../../components/Button';
import { EmptyState, ErrorLine } from '../../components/EmptyState';
import { Kbd } from '../../components/Kbd';
import { SkeletonRows } from '../../components/SkeletonRows';
import { promptRules } from '../../components/case';
import { fmtDateTime, fmtRate, plural } from '../../lib/format';
import { toRubrics } from '../../lib/href';
import { canEdit } from '../../lib/roles';
import { useTitle } from '../../lib/useTitle';
import { NotForReviewers, ReviewHead } from './ReviewNav';
import { MAX_CRITERIA, criterionId, parseShare, rubricHistory, rubricProblem, type RubricDraft } from './reviewModel';

interface RubricsData { workloads: Workload[]; rubrics: Map<string, Rubric | null>; activity: ActivityEntry[] }

async function loadRubrics(ds: DataSource): Promise<RubricsData> {
  const [workloads, activity] = await Promise.all([ds.getWorkloads(), ds.getActivity()]);
  const rubrics = await Promise.all(workloads.map((w) => ds.getRubric(w.id)));
  return { workloads, rubrics: new Map(workloads.map((w, i) => [w.id, rubrics[i] ?? null])), activity };
}

/** `/review/rubrics[/:workloadId]`: Guidelines. One set of review guidelines per workload, versioned (docs/12 §4). */
export default function RubricsScreen() {
  return <NotForReviewers title="Review guidelines"><Rubrics /></NotForReviewers>;
}

function Rubrics() {
  const { workloadId } = useParams();
  useTitle(workloadId ? `Review guidelines · ${workloadId}` : 'Review guidelines');
  const session = useSession();
  const editable = !!session.data && canEdit(session.data.member.role);
  const res = useReloadable((ds) => loadRubrics(ds), []);
  const d = res.data;
  const withRubric = d ? [...d.rubrics.values()].filter(Boolean).length : 0;
  const selected = d ? (d.workloads.find((w) => w.id === workloadId) ?? d.workloads.find((w) => d.rubrics.get(w.id)) ?? d.workloads[0]) : undefined;

  let body;
  if (res.status === 'error') body = <ErrorLine>{res.error?.message}</ErrorLine>;
  else if (!d) body = <div className="section"><SkeletonRows rows={5} rowH={40} label="Loading review guidelines" /></div>;
  else if (!d.workloads.length) body = <EmptyState>No workloads yet. Review guidelines belong to a workload; connect a source first.</EmptyState>;
  else if (workloadId && !d.workloads.some((w) => w.id === workloadId)) body = <ErrorLine>No workload named {workloadId}. Pick one from the list.</ErrorLine>;
  else {
    body = (
      <div className="rubrics-grid">
        <nav aria-label="Workloads">
          <ul className="wl-list">
            {[...d.workloads].sort((a, b) => a.id.localeCompare(b.id)).map((w) => {
              const r = d.rubrics.get(w.id);
              return (
                <li key={w.id}>
                  <Link to={toRubrics(w.id)} aria-current={w.id === selected?.id ? 'page' : undefined}>
                    <span className="mono">{w.id}</span>
                    <span className="subtle">{r ? `v${r.version}` : 'none yet'}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
        {selected && (
          <RubricPane key={selected.id} workload={selected} rubric={d.rubrics.get(selected.id) ?? null} editable={editable}
            history={rubricHistory(d.activity, selected.id)} onSaved={res.reload} />
        )}
      </div>
    );
  }

  return (
    <div className="page review-page">
      <ReviewHead title="Review guidelines" current={1}
        meta={d ? <>{withRubric} of {plural(d.workloads.length, 'workload')} with review guidelines<span className="sep">·</span>a new version applies to reviews given after it</> : 'What should reviewers look for on each workload?'} />
      {body}
    </div>
  );
}

function RubricPane({ workload, rubric, editable, history, onSaved }: {
  workload: Workload; rubric: Rubric | null; editable: boolean; history: ActivityEntry[]; onSaved: () => void;
}) {
  const bench = useReloadable(
    (ds) => (workload.current_bench_id ? ds.getBench(workload.current_bench_id) : Promise.reject(new Error(`${workload.id} has no benchmark yet. Write guidelines once one is built.`))),
    [workload.current_bench_id],
  );
  return (
    <section aria-labelledby="rubric-title" className="rubric-read">
      <div>
        <h2 className="section-title" id="rubric-title"><span className="mono">{workload.id}</span>{rubric && <> · v{rubric.version}</>}</h2>
        {rubric && (
          <p className="rubric-meta">
            updated {fmtDateTime(rubric.updated_at)} by <span className="mono">{rubric.updated_by}</span>
            <span className="sep"> · </span>double review {fmtRate(rubric.double_review_share)}
          </p>
        )}
      </div>
      {!rubric && <EmptyState>No review guidelines yet. Reviewers see the system prompt rules until you write them.</EmptyState>}
      {bench.status === 'error' ? <ErrorLine>{bench.error?.message}</ErrorLine>
        : !bench.data ? <SkeletonRows rows={3} rowH={32} label="Loading the benchmark" />
          : editable ? <RubricForm workload={workload} rubric={rubric} bench={bench.data} onSaved={onSaved} />
            : rubric ? <RubricView rubric={rubric} /> : null}
      <section aria-labelledby="hist-title">
        <h3 className="sub-title" id="hist-title">Versions</h3>
        {history.length ? (
          <ul className="activity">
            {history.map((a) => (
              <li key={`${a.at}|${a.summary}`}><span className="when num">{fmtDateTime(a.at)}</span><span className="who mono">{a.actor}</span><span>{a.summary}</span></li>
            ))}
          </ul>
        ) : <p className="note">No versions yet.</p>}
      </section>
    </section>
  );
}

function RubricView({ rubric }: { rubric: Rubric }) {
  return (
    <>
      <p className="rubric-guidance">{rubric.guidance}</p>
      <ol className="rubric-criteria">
        {rubric.criteria.map((c, i) => (
          <li key={c.id}><Kbd>{i + 1}</Kbd><span>{c.question}{c.from_check_id && <span className="subtle"> · from <span className="mono">{c.from_check_id}</span></span>}</span></li>
        ))}
      </ol>
      <p className="note">An editor changes the review guidelines. You can read them here.</p>
    </>
  );
}

function RubricForm({ workload, rubric, bench, onSaved }: { workload: Workload; rubric: Rubric | null; bench: Bench; onSaved: () => void }) {
  const ds = useDataSource();
  const gId = useId();
  const sId = useId();
  const rules = promptRules(bench.system_prompt);
  const fromRubric = (): RubricDraft => ({
    guidance: rubric?.guidance ?? '',
    criteria: rubric?.criteria.map((c) => ({ ...c })) ?? [],
    share: rubric ? String(Math.round(rubric.double_review_share * 100)) : '20',
  });
  const [draft, setDraft] = useState<RubricDraft>(fromRubric);
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  useEffect(() => { setSaved(null); setError(null); }, [draft]);

  const problem = rubricProblem(draft);
  const dirty = JSON.stringify(draft) !== JSON.stringify(fromRubric());
  const set = (patch: Partial<RubricDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const setCrit = (i: number, patch: Partial<RubricDraft['criteria'][number]>) =>
    set({ criteria: draft.criteria.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
  const add = (question = '') => set({ criteria: [...draft.criteria, { id: criterionId(question || `criterion ${draft.criteria.length + 1}`, draft.criteria.map((c) => c.id)), question, from_check_id: null }] });
  const fromRules = () => {
    const taken: string[] = [];
    set({
      criteria: rules.slice(0, MAX_CRITERIA).map((r) => {
        const q = r.replace(/^(R\d+\.|-)\s*/, '');
        const id = criterionId(q, taken);
        taken.push(id);
        return { id, question: q, from_check_id: null };
      }),
    });
  };

  const save = async () => {
    setTouched(true);
    if (problem) return;
    setSaving(true);
    try {
      const r = await ds.saveRubric({
        workload_id: workload.id, guidance: draft.guidance.trim(), double_review_share: parseShare(draft.share),
        criteria: draft.criteria.map((c) => ({ ...c, question: c.question.trim() })),
      });
      setSaved(`Saved as v${r.version}. Reviews given from now on use it.`);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="rubric-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <div className="field">
        <label className="field-label" htmlFor={gId}>Guidance</label>
        <textarea id={gId} className="textarea" value={draft.guidance} onChange={(e) => set({ guidance: e.target.value })}
          aria-invalid={touched && !draft.guidance.trim() ? 'true' : undefined}
          placeholder="Read the customer message, then both replies. Pick the reply a careful agent would send." />
        <span className="field-hint">Plain text. Reviewers read it above the first case.</span>
      </div>

      <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="field-label">Criteria</legend>
        <span className="field-hint">Each a yes or no question. Reviewers tick the one that decided a case with the keys 1 to {MAX_CRITERIA}. Optionally tied to a check on the benchmark.</span>
        {draft.criteria.length > 0 && (
          <ol className="crit-list">
            {draft.criteria.map((c, i) => (
              <li key={c.id} className="crit-row">
                <Kbd>{i + 1}</Kbd>
                <input className="input" aria-label={`Criterion ${i + 1}`} value={c.question} onChange={(e) => setCrit(i, { question: e.target.value })}
                  aria-invalid={touched && !c.question.trim() ? 'true' : undefined} placeholder="States the interest rate disclosure" />
                <select className="select" aria-label={`Check for criterion ${i + 1}`} value={c.from_check_id ?? ''} onChange={(e) => setCrit(i, { from_check_id: e.target.value || null })}>
                  <option value="">no check</option>
                  {bench.checks.map((k) => <option key={k.id} value={k.id}>{k.id} ({k.kind})</option>)}
                </select>
                <Button variant="ghost" size={28} onClick={() => set({ criteria: draft.criteria.filter((_, j) => j !== i) })} aria-label={`Remove criterion ${i + 1}`}>Remove</Button>
              </li>
            ))}
          </ol>
        )}
        <div className="page-actions" style={{ flexWrap: 'wrap' }}>
          <Button size={28} onClick={() => add()} disabled={draft.criteria.length >= MAX_CRITERIA}>Add criterion</Button>
          {!draft.criteria.length && rules.length > 0 && (
            <Button size={28} variant="ghost" onClick={fromRules}>Start from the {plural(Math.min(rules.length, MAX_CRITERIA), 'system prompt rule')}</Button>
          )}
        </div>
      </fieldset>

      <div className="field">
        <label className="field-label" htmlFor={sId}>Double-review share (%)</label>
        <input id={sId} className="input num share-input" inputMode="decimal" value={draft.share} onChange={(e) => set({ share: e.target.value })}
          aria-invalid={touched && Number.isNaN(parseShare(draft.share)) ? 'true' : undefined} />
        <span className="field-hint">Share of assigned cases a second reviewer also reviews. Used for agreement only, never to correct the AI judge. Default 20.</span>
      </div>

      <div className="settings-actions">
        <Button type="submit" variant="primary" disabled={saving || (!dirty && !!rubric)}>{saving ? 'Saving' : rubric ? `Save as v${rubric.version + 1}` : 'Save as v1'}</Button>
        {dirty && <Button variant="ghost" onClick={() => { setDraft(fromRubric()); setTouched(false); }}>Discard changes</Button>}
        <span className="note" role="status">{saved ?? ''}</span>
      </div>
      {touched && problem && <ErrorLine>{problem}</ErrorLine>}
      {error && <ErrorLine>{error}</ErrorLine>}
    </form>
  );
}
