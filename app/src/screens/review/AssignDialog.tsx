import { useEffect, useId, useState } from 'react';
import type { Member, ReviewAssignment } from '@fixtures/types';
import { useDataSource } from '../../data/context';
import { useData } from '../../data/useData';
import { Button } from '../../components/Button';
import { Dialog } from '../../components/Dialog';
import { ErrorLine } from '../../components/EmptyState';
import { SkeletonRows } from '../../components/SkeletonRows';
import { fmtCount, fmtRate } from '../../lib/format';

export interface AssignPreset { benchId: string; contenderId: string }

/** Assign cases of one bench × contender to a reviewer (spec §3.3 Queue, CLI `modelsure review assign`). */
export function AssignDialog({ open, preset, onClose, onAssigned }: {
  open: boolean;
  preset: AssignPreset | null;
  onClose: () => void;
  onAssigned: (a: ReviewAssignment) => void;
}) {
  const res = useData(async (ds) => {
    const [all, contenders, members] = await Promise.all([ds.getWorkloads(), ds.getContenders(), ds.getMembers()]);
    const workloads = all.filter((w) => w.current_bench_id);
    const benches = await Promise.all(workloads.map((w) => ds.getBench(w.current_bench_id)));
    return { workloads, contenders: contenders.filter((c) => c.role === 'contender'), members, benches };
  }, []);
  return (
    <Dialog open={open} onClose={onClose} title="Assign cases">
      {res.status === 'error' ? <ErrorLine>{res.error?.message}</ErrorLine>
        : !res.data ? <SkeletonRows rows={4} rowH={32} label="Loading benches and members" />
          : open && <AssignForm key={`${preset?.benchId}|${preset?.contenderId}`} data={res.data} preset={preset} onAssigned={onAssigned} />}
    </Dialog>
  );
}

type FormData = { workloads: { id: string; current_bench_id: string }[]; contenders: { id: string; label: string }[]; members: Member[]; benches: { id: string; workload_id: string; version: number; case_count: number }[] };

function AssignForm({ data, preset, onAssigned }: { data: FormData; preset: AssignPreset | null; onAssigned: (a: ReviewAssignment) => void }) {
  const ds = useDataSource();
  const ids = { bench: useId(), contender: useId(), reviewer: useId(), cases: useId(), due: useId(), hint: useId() };
  const reviewers = [...data.members].sort((a, b) => Number(b.role === 'reviewer') - Number(a.role === 'reviewer') || a.handle.localeCompare(b.handle));
  const [benchId, setBenchId] = useState(preset?.benchId ?? data.benches[0]?.id ?? '');
  const [contenderId, setContenderId] = useState(preset?.contenderId ?? data.contenders[0]?.id ?? '');
  const [reviewer, setReviewer] = useState(reviewers[0]?.handle ?? '');
  const bench = data.benches.find((b) => b.id === benchId);
  const [cases, setCases] = useState(String(Math.min(60, bench?.case_count ?? 60)));
  const [due, setDue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const rubric = useData((d) => (bench ? d.getRubric(bench.workload_id) : Promise.resolve(null)), [bench?.workload_id]);
  useEffect(() => { setError(null); }, [benchId, contenderId, reviewer, cases, due]);

  const n = Number(cases.replace(/,/g, ''));
  const badCases = !Number.isInteger(n) || n < 1 || (bench ? n > bench.case_count : false);
  const casesFix = `Enter a number of cases between 1 and ${fmtCount(bench?.case_count ?? 1)}.`;
  const member = data.members.find((m) => m.handle === reviewer);
  const outOfScope = member && member.workload_ids !== null && bench && !member.workload_ids.includes(bench.workload_id);

  const submit = async () => {
    if (badCases) { setError(casesFix); return; }
    setSaving(true);
    try {
      onAssigned(await ds.assign({ benchId, contenderId, reviewer, cases: n, dueOn: due || null }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="assign-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div className="field">
        <label className="field-label" htmlFor={ids.bench}>Benchmark</label>
        <select id={ids.bench} className="select" value={benchId} onChange={(e) => setBenchId(e.target.value)}>
          {data.benches.map((b) => <option key={b.id} value={b.id}>{b.workload_id} · v{b.version} · {fmtCount(b.case_count)} test cases</option>)}
        </select>
      </div>
      <div className="field">
        <label className="field-label" htmlFor={ids.contender}>Model</label>
        <select id={ids.contender} className="select" value={contenderId} onChange={(e) => setContenderId(e.target.value)}>
          {data.contenders.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
        </select>
        <span className="field-hint">The reviewer does not see this name: sides are shuffled per case.</span>
      </div>
      <div className="field">
        <label className="field-label" htmlFor={ids.reviewer}>Reviewer</label>
        <select id={ids.reviewer} className="select" value={reviewer} onChange={(e) => setReviewer(e.target.value)}>
          {reviewers.map((m) => (
            <option key={m.handle} value={m.handle}>{m.handle} · {m.role}{m.languages.length ? ` · ${m.languages.join(', ')}` : ''}{m.joined_at ? '' : ' · not joined'}</option>
          ))}
        </select>
        {outOfScope && <span className="field-hint">{reviewer} is invited for {member.workload_ids!.join(', ')}, not {bench.workload_id}.</span>}
      </div>
      <div className="assign-row">
        <div className="field">
          <label className="field-label" htmlFor={ids.cases}>Cases</label>
          <input id={ids.cases} className="input num assign-n" inputMode="numeric" value={cases} onChange={(e) => setCases(e.target.value)}
            aria-invalid={error === casesFix ? 'true' : undefined} aria-describedby={ids.hint} />
        </div>
        <div className="field">
          <label className="field-label" htmlFor={ids.due}>Due (optional)</label>
          <input id={ids.due} className="input" type="date" value={due} onChange={(e) => setDue(e.target.value)} />
        </div>
      </div>
      <p className="note" id={ids.hint}>
        Sampled cases with full text first. {rubric.data
          ? <>Review guidelines v{rubric.data.version}: {fmtRate(rubric.data.double_review_share)} of them also go to a second reviewer, for agreement only.</>
          : <>No review guidelines for this workload yet: the reviewer sees the system prompt rules.</>}
      </p>
      {error && <ErrorLine>{error}</ErrorLine>}
      <div className="settings-actions">
        <Button type="submit" variant="primary" disabled={saving || !benchId || !contenderId || !reviewer}>{saving ? 'Assigning' : `Assign ${Number.isInteger(n) && n > 0 ? fmtCount(n) : ''} cases`.replace('  ', ' ')}</Button>
      </div>
    </form>
  );
}
