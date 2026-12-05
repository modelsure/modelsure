import { useCallback, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import type { CloudCommit, Contender, Model, Run, SignOff } from '@fixtures/types';
import { useSession } from '../../data/context';
import { useMembers } from '../../data/hooks';
import { Button } from '../../components/Button';
import { approverOf, canSignOff } from '../../lib/roles';
import { signOffMoves, signOffProblem } from '../../lib/signoff';
import { SignOffDialog } from './SignOffDialog';
import { useData } from '../../data/useData';
import { CodeBlock } from '../../components/CodeBlock';
import { CopyButton } from '../../components/CopyButton';
import { EmptyState, ErrorLine } from '../../components/EmptyState';
import { Money } from '../../components/Money';
import { SegmentedControl } from '../../components/SegmentedControl';
import { SkeletonRows } from '../../components/SkeletonRows';
import { VerdictLabel } from '../../components/VerdictLabel';
import { fmtCount, fmtDate, fmtDollars, fmtPct, plural, runCostPct } from '../../lib/format';
import { build, toCost, toWorkload } from '../../lib/href';
import { planAssignments, planBill, planName, type Plan } from '../../lib/plans';
import { plainWords, speedFlagShort, tokenCountSentence } from '../../lib/plain';
import { RecordedDecision } from '../../components/RecordedDecision';
import { SavingsHints } from '../../components/SavingsHints';
import { Detailed } from '../../components/Detailed';
import { Term } from '../../components/Term';
import { useTitle } from '../../lib/useTitle';
import { MatrixHeader } from './MatrixHeader';
import { buildMatrix, loadMatrix, type MatrixData } from './model';

type DiffFormat = 'litellm' | 'patch';

const COMMIT_NAMES: Record<Exclude<CloudCommit, 'none'>, string> = { aws_edp: 'AWS', azure_macc: 'Azure', gcp_cud: 'Google Cloud' };

/** Whether a model's spend counts toward one of the org's cloud commitments, from where it is served. */
export function coveredByCommit(c: Contender | undefined, commits: CloudCommit[]): boolean {
  if (!c) return false;
  return commits.some((k) => (k === 'aws_edp' && (c.provider === 'aws_bedrock' || c.endpoint_kind === 'bedrock-converse'))
    || (k === 'azure_macc' && c.provider === 'azure_foundry')
    || (k === 'gcp_cud' && (c.provider === 'gcp_vertex' || c.endpoint_kind === 'vertex')));
}

export default function CostScreen() {
  useTitle('Cost · Compare models');
  const [params] = useSearchParams();
  const at = params.get('at') ?? undefined;
  const res = useData(async (ds) => {
    const [m, models] = await Promise.all([loadMatrix(ds, at), ds.getModels()]);
    return { ...m, models };
  }, [at]);

  if (res.status === 'error') return <div className="page"><MatrixHeader /><ErrorLine>{res.error?.message}</ErrorLine></div>;
  if (!res.data) {
    return (
      <div className="page">
        <MatrixHeader meta="Loading cost" />
        <div className="section"><SkeletonRows rows={6} rowH={48} label="Loading cost" /></div>
      </div>
    );
  }
  return <div className="page"><Cost data={res.data} /></div>;
}

function Cost({ data }: { data: MatrixData & { models: Model[] } }) {
  const [params] = useSearchParams();
  const { snapshot, contenders, sources } = data;
  const cp = snapshot.cost_projection;
  const m = useMemo(() => buildMatrix(data), [data]);
  const plans = cp.plans;
  const planId = params.get('plan');
  const selected: Plan | undefined = plans.find((p) => p.id === planId) ?? plans.find((p) => p.id === 'recommended') ?? plans[0];
  const defaultFormat: DiffFormat = sources.some((s) => s.kind === 'litellm-callback') ? 'litellm' : 'patch';
  const fmtParam = params.get('format');
  const format: DiffFormat = fmtParam === 'litellm' || fmtParam === 'patch' ? fmtParam : defaultFormat;

  const rows = m.rows.map((r) => r.workload);
  const C = new Map(contenders.map((c) => [c.id, c]));
  const commits = (cp.cloud_commits ?? []).filter((k): k is Exclude<CloudCommit, 'none'> => k !== 'none');
  const scope = commits.length && params.get('scope') === 'commit' ? 'commit' : 'all';
  const includeSlow = params.get('slow') === '1';
  const names = (id: string) => C.get(id)?.label ?? id;
  const assignments = useMemo(
    () => new Map(plans.map((p) => [p.id, new Map(planAssignments(p, snapshot, rows).map((a) => [a.workloadId, a]))])),
    [plans, snapshot, rows],
  );
  const byW = new Map(cp.by_workload.map((b) => [b.workload_id, b]));
  const runOf = (workloadId: string, contenderId: string) => m.rows.find((r) => r.workload.id === workloadId)?.runs.get(contenderId);
  const wOf = new Map(rows.map((w) => [w.id, w]));
  /** Why a move is left out of a plan's total: over a limit (unless included) or outside the cloud commitment. */
  const leftOut = (workloadId: string, contenderId: string, run: Run | undefined): string | null => {
    const w = wOf.get(workloadId);
    // Only a move that passes on quality is flagged; a what-if move that does not pass is already marked by its answer.
    const flag = run && w && !includeSlow ? speedFlagShort(run, w) : null;
    if (flag) return flag;
    if (scope === 'commit' && !coveredByCommit(C.get(contenderId), commits)) return 'not covered by your cloud commitment';
    return null;
  };
  /** The plan's total with left-out moves back on the current model. */
  const adjusted = (p: Plan) => {
    let back = 0;
    for (const a of assignments.get(p.id)?.values() ?? []) {
      if (!a.moved) continue;
      if (leftOut(a.workloadId, a.contenderId, runOf(a.workloadId, a.contenderId))) back += (byW.get(a.workloadId)?.baseline_monthly_usd ?? 0) - a.monthlyUsd;
    }
    return back;
  };
  const visiblePlans = plans.filter((p) => scope === 'all' || !p.contender_id || coveredByCommit(C.get(p.contender_id), commits));
  const slowCount = selected ? [...(assignments.get(selected.id)?.values() ?? [])].filter((a) => { const r = runOf(a.workloadId, a.contenderId); const w = wOf.get(a.workloadId); return a.moved && !!r && !!w && !!speedFlagShort(r, w); }).length : 0;
  const caching = (cp.optimizations ?? []).filter((h) => h.kind === 'prompt_caching' && (h.estimated_monthly_saving_usd ?? 0) >= 1);
  const cachingUsd = caching.reduce((n, h) => n + (h.estimated_monthly_saving_usd ?? 0), 0);
  const tokenNotes = selected ? [...(assignments.get(selected.id)?.values() ?? [])].flatMap((a) => {
    const run = a.moved ? runOf(a.workloadId, a.contenderId) : undefined;
    const model = C.get(a.contenderId);
    const cur = C.get(wOf.get(a.workloadId)?.baseline_contender_id ?? '');
    const t = run && model && cur ? tokenCountSentence(run.token_ratio_vs_baseline, runCostPct(run), model, cur) : null;
    return t ? [`${model!.label} on ${a.workloadId}: ${t}`] : [];
  }) : [];

  const diff = useData((ds) => (selected ? ds.exportDiff(selected.id, format) : Promise.resolve('')), [selected?.id, format, snapshot]);

  if (!snapshot.runs.length || !plans.length) {
    return (
      <>
        <MatrixHeader snapshots={data.snapshots} currentId={snapshot.id} />
        <EmptyState>Cost needs at least one test run. Run <code>modelsure run &lt;workload&gt; --model &lt;model&gt;</code> first.</EmptyState>
      </>
    );
  }

  // Known future price changes of a current model, at today's volume. Per workload: its share of that model's bill.
  const scheduled = cp.scheduled.map((s) => {
    const on = rows.filter((w) => C.get(w.baseline_contender_id)?.model_id === s.model_id);
    const today = on.reduce((n, w) => n + (byW.get(w.id)?.baseline_monthly_usd ?? 0), 0);
    const other = cp.current_monthly_usd - today;
    const factor = today ? (s.monthly_usd - other) / today : 1;
    const perW = new Map(on.map((w) => [w.id, (byW.get(w.id)?.baseline_monthly_usd ?? 0) * factor]));
    return { ...s, perW };
  });

  const meta = (
    <>
      Monthly cost in USD at today's volume<span className="sep">·</span>prices as of <span className="num">{fmtDate(cp.as_of)}</span>
      {data.snapshots.length > 1 ? <><span className="sep">·</span>{snapshot.label}</> : null}
    </>
  );

  const actions = selected && (
    <>
      <SegmentedControl
        label="Config change format"
        current={format === 'litellm' ? 0 : 1}
        items={[
          { label: 'LiteLLM config', href: build('/matrix/cost', { at: params.get('at'), plan: selected.id, format: 'litellm' }) },
          { label: 'Code patch', href: build('/matrix/cost', { at: params.get('at'), plan: selected.id, format: 'patch' }) },
        ]}
      />
      <CopyButton variant="primary" size={32} label="Copy config change" text={() => Promise.resolve(diff.data ?? '')} />
    </>
  );

  return (
    <>
      <MatrixHeader meta={meta} actions={actions} snapshots={data.snapshots} currentId={snapshot.id}>
        <p className="page-meta" style={{ marginTop: 'var(--space-4)', color: 'var(--fg-muted)', maxWidth: 'var(--prose-max)' }}>
          What would you pay a month if you moved? A plan puts each workload on one <Term id="model" />. Workloads a plan does not move
          stay on <Term id="current_model" /> and are shown in grey. Select a plan to copy its config change.
          <Detailed> Per-workload figures are point estimates; each plan's range is in the foot.</Detailed>
        </p>
        {selected && <Decision data={data} plan={selected} format={format} rows={rows} />}
      </MatrixHeader>

      <SavingsHints hints={cp.optimizations} id="cost-hints" />

      {(commits.length > 0 || slowCount > 0) && (
        <div className="cost-scope">
          {commits.length > 0 && (
            <SegmentedControl
              label="Which models"
              current={scope === 'commit' ? 1 : 0}
              items={[
                { label: 'All models', href: build('/matrix/cost', { at: params.get('at'), plan: selected?.id, format: fmtParam, slow: includeSlow ? '1' : null }) },
                { label: `Covered by my ${commits.map((k) => COMMIT_NAMES[k]).join(' / ')} commitment`, href: build('/matrix/cost', { at: params.get('at'), plan: selected?.id, format: fmtParam, slow: includeSlow ? '1' : null, scope: 'commit' }) },
              ]}
            />
          )}
          {slowCount > 0 && (
            <span className="note">
              {includeSlow
                ? <>{plural(slowCount, 'move')} over a speed or rate limit {slowCount === 1 ? 'is' : 'are'} counted in the total. <Link to={build('/matrix/cost', { at: params.get('at'), plan: selected?.id, format: fmtParam, scope: scope === 'commit' ? 'commit' : null })}>Leave {slowCount === 1 ? 'it' : 'them'} out</Link></>
                : <>{plural(slowCount, 'move')} left out of the total: good enough on quality, but over a speed or rate limit. <Link to={build('/matrix/cost', { at: params.get('at'), plan: selected?.id, format: fmtParam, scope: scope === 'commit' ? 'commit' : null, slow: '1' })}>Include {slowCount === 1 ? 'it' : 'them'}</Link></>}
            </span>
          )}
        </div>
      )}

      <div className="mx-box" role="region" aria-label="Monthly cost by workload and plan" tabIndex={-1} style={{ marginTop: 'var(--space-5)' }}>
        <table className="mx cost fixed" style={{ '--cols': 1 + scheduled.length + visiblePlans.length, '--vol-w': '112px' } as React.CSSProperties}>
          <caption className="visually-hidden">Monthly cost per workload today, after known price changes, and under each plan.</caption>
          <thead>
            <tr>
              <th className="wl" scope="col">Workload<span className="sub">test cases</span></th>
              <th className="pc vol" scope="col"><span className="plan-name">Requests</span><span className="sub">a month</span></th>
              <th className="pc" scope="col"><span className="plan-name">Today</span><span className="sub">your current model, measured</span></th>
              {scheduled.map((s) => (
                <th className="pc" scope="col" key={`${s.model_id}-${s.effective_on}`}>
                  <span className="plan-name">Today from {fmtDate(s.effective_on)}</span>
                  <span className="sub">{s.model_id} reprices</span>
                </th>
              ))}
              {visiblePlans.map((p) => {
                const isSel = p.id === selected?.id;
                return (
                  <th className={`pc${isSel ? ' sel-col' : ''}`} scope="col" key={p.id} aria-current={isSel ? 'true' : undefined}>
                    <Link to={toCost({ plan: p.id, at: params.get('at') ?? undefined })} aria-label={`${planName(p, names, rows.length).name}${isSel ? ', selected' : ''}`}>
                      <span className="plan-name">{planName(p, names, rows.length).name}</span>
                      {planName(p, names, rows.length).note && <span className="sub">{planName(p, names, rows.length).note}</span>}
                      <span className="sub">moves {p.workloads_moved.length} of {rows.length}</span>
                    </Link>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rows.map((w) => {
              const bw = byW.get(w.id);
              const row = m.rows.find((r) => r.workload.id === w.id)!;
              return (
                <tr key={w.id}>
                  <th className="wl" scope="row">
                    <Link className="wl-name" to={toWorkload(w.id)}>{w.id}</Link>
                    <div className="wl-meta"><span className="num">{fmtCount(row.bench.case_count)}</span> test cases</div>
                  </th>
                  <td className="vol"><span className="num">{fmtCount(w.monthly_volume)}</span></td>
                  <td><Money usd={bw?.baseline_monthly_usd ?? w.monthly_cost_usd} /></td>
                  {scheduled.map((s) => {
                    const v = s.perW.get(w.id);
                    return (
                      <td key={`${s.model_id}-${s.effective_on}`} className={v === undefined ? 'stay' : undefined}>
                        <span className={v === undefined ? 'stay' : undefined}><Money usd={v ?? bw?.baseline_monthly_usd ?? 0} /></span>
                      </td>
                    );
                  })}
                  {visiblePlans.map((p) => {
                    const a = assignments.get(p.id)?.get(w.id);
                    const isSel = p.id === selected?.id;
                    if (!a) return <td key={p.id}><span className="visually-hidden">not in this plan</span></td>;
                    const run = a.moved ? runOf(w.id, a.contenderId) : undefined;
                    const out = a.moved ? leftOut(w.id, a.contenderId, run) : null;
                    return (
                      <td key={p.id} className={isSel ? 'sel-col' : undefined}>
                        <span className={a.moved && !out ? undefined : 'stay'}>
                          <Money usd={a.monthlyUsd} />
                          <span className={`to${out ? ' c3-flag' : ''}`}>
                            {out ? <>{p.contender_id ? null : <>{C.get(a.contenderId)?.label ?? a.contenderId} · </>}{out}</> : a.moved ? (
                              <>
                                {p.contender_id ? null : <>{C.get(a.contenderId)?.label ?? a.contenderId} · </>}
                                {run ? <VerdictLabel verdict={run.verdict} lower tag={row.recommended?.id === a.contenderId ? row.recommended.tag : null} /> : 'not tested'}
                              </>
                            ) : 'stays on current model'}
                          </span>
                        </span>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr>
              <th className="wl" scope="row">Total per month<div className="bill-sub">{plural(rows.length, 'workload')}</div></th>
              <td className="vol"><span className="num">{fmtCount(rows.reduce((n, w) => n + w.monthly_volume, 0))}</span></td>
              <td>
                <Money usd={cp.current_monthly_usd} /><div className="bill-sub">measured</div>
                {cachingUsd >= 1 && <div className="bill-sub">With prompt caching: about <span className="num">{fmtDollars(cp.current_monthly_usd - cachingUsd)}</span></div>}
              </td>
              {scheduled.map((s) => (
                <td key={`${s.model_id}-${s.effective_on}`}>
                  <Money usd={s.monthly_usd} />
                  <div className="bill-sub">{fmtPct(((s.monthly_usd - cp.current_monthly_usd) / (cp.current_monthly_usd || 1)) * 100)} vs today</div>
                </td>
              ))}
              {visiblePlans.map((p) => {
                const back = adjusted(p);
                const raw = planBill(p, cp.current_monthly_usd);
                const b = back ? { ...raw, usd: raw.usd + back, low: raw.low + back, high: raw.high + back, changeUsd: raw.changeUsd + back,
                  changeLow: raw.changeLow + back, changeHigh: raw.changeHigh + back,
                  changePct: cp.current_monthly_usd ? ((raw.changeUsd + back) / cp.current_monthly_usd) * 100 : 0 } : raw;
                return (
                  <td key={p.id} className={p.id === selected?.id ? 'sel-col' : undefined}>
                    <Money usd={b.usd} low={b.low} high={b.high} />
                    <div className="bill-sub"><Money usd={b.changeUsd} low={b.changeLow} high={b.changeHigh} signed /></div>
                    <div className="bill-sub">{fmtPct(b.changePct)} vs today</div>
                  </td>
                );
              })}
            </tr>
          </tfoot>
        </table>
      </div>

      <div className="notes">
        {[cp.basis, ...cp.notes, cp.caching.note, ...cp.reasoning.map((r) => `${C.get(r.contender_id)?.label ?? r.contender_id}: ${r.note}`)]
          .filter(Boolean)
          .map((n) => <p className="note" key={n}>{plainWords(n)}</p>)}
        {tokenNotes.map((n) => <p className="note" key={n}>{n}</p>)}
      </div>

      {selected && (
        <section className="section" aria-labelledby="diff-title">
          <div className="section-head">
            <h2 className="section-title" id="diff-title">Config change for “{planName(selected, names, rows.length).name}”</h2>
            <span className="note">ModelSure produces the change and never applies it. You review it and merge it in your own repository.</span>
          </div>
          {diff.status === 'error' ? <ErrorLine>{diff.error?.message}</ErrorLine>
            : diff.data !== undefined ? <CodeBlock title={format === 'litellm' ? 'config.yaml' : 'patch'} code={diff.data} />
              : <SkeletonRows rows={4} rowH={20} label="Building the config change" />}
        </section>
      )}
    </>
  );
}

// ---------------------------------------------------------------- recorded decision (docs/12 §4)

function Decision({ data, plan, format, rows }: { data: MatrixData; plan: Plan; format: DiffFormat; rows: MatrixData['workloads'] }) {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const session = useSession();
  const members = useMembers();
  const [recorded, setRecorded] = useState<SignOff[]>([]);
  const [refused, setRefused] = useState<string | null>(null);
  const { snapshot } = data;
  const benchW = useMemo(() => new Map(data.benches.map((b) => [b.id, b.workload_id])), [data.benches]);
  const moves = useMemo(() => signOffMoves(plan, snapshot, rows, benchW), [plan, snapshot, rows, benchW]);
  const problem = signOffProblem(plan, moves);
  const open = params.get('signoff') === '1';
  const at = params.get('at') ?? undefined;
  const close = useCallback(() => navigate(toCost({ plan: plan.id, at }), { replace: true }), [navigate, plan.id, at]);

  const all = [...recorded, ...data.signOffs];
  const done = all.filter((s) => s.plan_id === plan.id);
  const me = session.data?.member;
  const may = !!me && canSignOff(me.role);
  const approver = approverOf(members.data ?? []);
  const showRefusal = refused === plan.id || (open && !!problem);

  const start = () => {
    if (problem) { setRefused(plan.id); return; }
    navigate(toCost({ plan: plan.id, at, signoff: true }));
  };

  return (
    <>
      <div className="signoff-bar">
        <span>Selected: <span className="plan">{planName(plan, (id) => data.contenders.find((c) => c.id === id)?.label ?? id, rows.length).name}</span></span>
        {may ? (
          <Button onClick={start}>Record decision</Button>
        ) : session.data ? (
          <span>An approver records this decision{approver ? <>: <span className="mono">{approver.handle}</span></> : ''}.</span>
        ) : null}
      </div>
      {showRefusal && problem && <ErrorLine>{problem}</ErrorLine>}
      {done.length > 0 && (
        <div className="signoff-done">
          {done.map((s) => (
            <RecordedDecision key={s.id} signOff={s} contenders={data.contenders} snapshot={snapshot} benches={data.benches} workloads={data.workloads} asOf={data.asOf} />
          ))}
        </div>
      )}
      {may && !problem && (
        <SignOffDialog
          open={open} onClose={close} plan={plan} snapshotId={snapshot.id} moves={moves} contenders={data.contenders} format={format}
          onRecorded={(so) => { setRecorded((r) => [so, ...r]); close(); }}
        />
      )}
    </>
  );
}
