import { useId, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { Bench, Case, CurationAction } from '@fixtures/types';
import type { DataSource } from '../../data/DataSource';
import { useSession } from '../../data/context';
import { useReloadable } from '../../data/hooks';
import { Button } from '../../components/Button';
import { EmptyState, ErrorLine } from '../../components/EmptyState';
import { SkeletonRows } from '../../components/SkeletonRows';
import { CURATION_TEXT, CurateForm, CurationAuditLine, CurationList } from '../../components/review';
import { plural } from '../../lib/format';
import { caseNoOf, toCase, toCuration, toWorkload } from '../../lib/href';
import { canEdit } from '../../lib/roles';
import { useTitle } from '../../lib/useTitle';
import { reviewBenches, type BenchChoice } from './reviewBenches';
import { BenchPicker } from './BenchPicker';
import { NotForReviewers, ReviewHead } from './ReviewNav';

interface CurationData { benches: BenchChoice[]; bench: Bench | null; actions: CurationAction[]; cases: Case[]; contenderId: string | null; current: boolean }

async function loadCuration(ds: DataSource, want: string | null): Promise<CurationData> {
  const benches = await reviewBenches(ds, async (id) => (await ds.listCuration(id)).length > 0);
  const id = want ?? benches[0]?.id;
  if (!id) return { benches, bench: null, actions: [], cases: [], contenderId: null, current: false };
  const [bench, actions, snap, workloads] = await Promise.all([ds.getBench(id), ds.listCuration(id), ds.getSnapshot(), ds.getWorkloads()]);
  const contenderId = snap.runs.find((r) => r.bench_id === id)?.contender_id ?? null;
  const cases = contenderId ? await ds.listCases({ benchId: id, contenderId, filter: 'all' }) : [];
  return {
    benches: benches.some((b) => b.id === id) ? benches : [...benches, { id, workloadId: bench.workload_id, note: '' }],
    bench, actions: [...actions].sort((a, b) => b.at.localeCompare(a.at)), cases: [...cases].sort((a, b) => a.index - b.index), contenderId,
    current: workloads.some((w) => w.current_bench_id === id),
  };
}

/** `/review/curation?bench=`: Corrections. Keep the benchmark honest, for its next version (docs/12 §4). */
export default function CurationScreen() {
  return <NotForReviewers title="Corrections"><CurationView /></NotForReviewers>;
}

function CurationView() {
  const [params] = useSearchParams();
  const want = params.get('bench');
  useTitle('Corrections · Review');
  const session = useSession();
  const editable = !!session.data && canEdit(session.data.member.role);
  const res = useReloadable((ds) => loadCuration(ds, want), [want]);
  const d = res.data;
  const next = d?.bench ? d.bench.version + 1 : null;

  let body;
  if (res.status === 'error') body = <ErrorLine>{res.error?.message}</ErrorLine>;
  else if (!d) body = <div className="section"><SkeletonRows rows={4} rowH={40} label="Loading corrections" /></div>;
  else if (!d.bench) body = <EmptyState>No corrections on this benchmark.</EmptyState>;
  else {
    const b = d.bench;
    const caseHref = (caseId: string) => (d.contenderId ? toCase(b.workload_id, d.contenderId, caseNoOf(caseId)) : null);
    body = (
      <>
        <BenchPicker benches={d.benches} value={b.id} href={(id) => toCuration(id)} />
        <p className="cur-line">
          Corrections apply to the next benchmark version. v{b.version} and its results do not change.{' '}
          <Link to={toWorkload(b.workload_id)}>Propose v{next}</Link> from the workload's versions when the list is complete.
        </p>
        {d.actions.length === 0 ? <EmptyState>No corrections on this benchmark.</EmptyState> : (
          <section className="section" aria-labelledby="cur-title">
            <div className="section-head">
              <h2 className="section-title" id="cur-title">For v{next} <span className="subtle num">{d.actions.length}</span></h2>
              <span className="note">{plural(d.actions.filter((a) => a.action === 'remove').length, 'case')} out, {d.actions.filter((a) => a.action === 'baseline_wrong').length} with your current model's answer marked wrong, {d.actions.filter((a) => a.action === 'approve').length} approved.</span>
            </div>
            <CurationList actions={d.actions} caseHref={caseHref} />
            <CurationAuditLine />
          </section>
        )}
        {editable && d.cases.length > 0 && (
          <section className="section" aria-labelledby="cur-add-title">
            <h2 className="section-title" id="cur-add-title" style={{ marginBottom: 'var(--space-3)' }}>Correct a case</h2>
            <AddAction bench={b} cases={d.cases} onDone={res.reload} />
          </section>
        )}
      </>
    );
  }

  return (
    <div className="page review-page">
      <ReviewHead title="Corrections" current={3}
        meta={d?.bench ? <>benchmark v{d.bench.version}{d.current ? ' (current)' : ''}<span className="sep">·</span>corrections apply to v{next}</> : 'What should change in the next benchmark version?'}
        actions={d?.bench && editable ? <Button variant="primary" href={toWorkload(d.bench.workload_id)}>Propose next version</Button> : undefined} />
      {body}
    </div>
  );
}

function AddAction({ bench, cases, onDone }: { bench: Bench; cases: Case[]; onDone: () => void }) {
  const id = useId();
  const [caseId, setCaseId] = useState(cases[0]!.id);
  const [notice, setNotice] = useState<string | null>(null);
  return (
    <div className="cur-add">
      <div className="field">
        <label className="field-label" htmlFor={id}>Case</label>
        <select id={id} className="select" value={caseId} onChange={(e) => { setCaseId(e.target.value); setNotice(null); }}>
          {cases.map((c) => <option key={c.id} value={c.id}>{caseNoOf(c.id)} · traffic type {c.stratum}</option>)}
        </select>
        <span className="field-hint">Cases with full text on this benchmark. Any case can also be corrected from its own page.</span>
      </div>
      <CurateForm key={caseId} benchId={bench.id} caseId={caseId} nextVersion={bench.version + 1}
        onDone={(a) => { setNotice(`${caseNoOf(a.case_id)}: ${CURATION_TEXT[a.action].toLowerCase()}, for v${a.applies_to_version}. Recorded in the audit trail.`); onDone(); }} />
      {notice && <p className="note" role="status">{notice}</p>}
    </div>
  );
}
