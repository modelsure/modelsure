import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import type { ActivityEntry, Bench, BenchDiff, Contender, Source, Workload } from '@fixtures/types';
import type { DataSource } from '../../data/DataSource';
import { useDataSource } from '../../data/context';
import { useData } from '../../data/useData';
import { CategoryBar, CatSwatch } from '../../components/CategoryBar';
import { categorySlots } from '../../lib/categories';
import { Button } from '../../components/Button';
import { EmptyState, ErrorLine } from '../../components/EmptyState';
import { Interval } from '../../components/Interval';
import { Money } from '../../components/Money';
import { SkeletonRows } from '../../components/SkeletonRows';
import { Detailed } from '../../components/Detailed';
import { ShowNumbers } from '../../components/ShowNumbers';
import { Term } from '../../components/Term';
import { plainWords } from '../../lib/plain';
import { BenchContext, StrataDiff, largestShift, strataRows, stratumWeight } from '../../components/case';
import { fmtCount, fmtDate, fmtDateTime, plural } from '../../lib/format';
import { toMatrix, toSources, toWorkload } from '../../lib/href';
import { notTestable } from '../../lib/modality';
import { useTitle } from '../../lib/useTitle';
import { activityFor, diffInto, parseDiffParam, versionState } from './sourcesModel';
import './sources.css';

interface WorkloadData {
  workload: Workload;
  versions: Bench[];
  current: Bench;
  diffs: BenchDiff[];
  source: Source | undefined;
  gaps: Source['replay_gaps'];
  baseline: Contender | undefined;
  activity: ActivityEntry[];
  acceptBench: boolean;
}

async function loadWorkload(ds: DataSource, id: string): Promise<WorkloadData> {
  const [workloads, sources, contenders, activity] = await Promise.all([ds.getWorkloads(), ds.getSources(), ds.getContenders(), ds.getActivity()]);
  const workload = workloads.find((w) => w.id === id);
  if (!workload) throw new Error(`No workload named ${id}. Open Sources to see the workloads found.`);
  const versions = await ds.listBenches(id);
  if (!workload.current_bench_id && !versions.length) {
    throw new Error(`${id} has no benchmark yet. One is built once enough of its requests are kept in full.`);
  }
  const current = versions.find((b) => b.id === workload.current_bench_id) ?? await ds.getBench(workload.current_bench_id);
  const pairs = versions.slice(0, -1).map((b, i) => [versions[i + 1]!, b] as const);
  const diffs = (await Promise.all(pairs.map(([a, b]) => ds.getBenchDiff(a.id, b.id)))).filter((d): d is BenchDiff => !!d);
  const source = sources.find((s) => s.id === workload.source_id);
  return {
    workload, versions: versions.length ? versions : [current], current, diffs, source,
    gaps: sources.flatMap((s) => s.replay_gaps).filter((g) => g.workload_ids.includes(id)),
    baseline: contenders.find((c) => c.id === current.baseline_contender_id),
    activity: activityFor(activity, workload, versions),
    acceptBench: ds.capabilities().acceptBench,
  };
}

export default function WorkloadScreen() {
  const { workloadId = '' } = useParams();
  useTitle(`${workloadId} · Traffic`);
  const [rev, setRev] = useState(0);
  const res = useData((ds) => loadWorkload(ds, workloadId), [workloadId, rev]);

  const back = <Link to={toSources()} className="crumb">Sources</Link>;
  if (res.status === 'error') return <div className="page">{back}<h1 className="page-title mono">{workloadId}</h1><ErrorLine>{res.error?.message}</ErrorLine></div>;
  if (!res.data) return <div className="page">{back}<h1 className="page-title mono">{workloadId}</h1><div className="section"><SkeletonRows rows={6} rowH={40} label="Loading benchmark versions" /></div></div>;
  return <WorkloadView data={res.data} back={back} onAccepted={() => setRev((r) => r + 1)} />;
}

function WorkloadView({ data, back, onAccepted }: { data: WorkloadData; back: React.ReactNode; onAccepted: () => void }) {
  const { workload: w, current, versions } = data;
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const ds = useDataSource();
  const [accepting, setAccepting] = useState<string | null>(null);
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const [accepted, setAccepted] = useState<Bench | null>(null);

  const into = diffInto(data.diffs, current.id);
  const fallback = versions.length > 1 ? { from: versions.find((b) => b.version < current.version) ?? versions[1]!, to: current } : null;
  const asked = parseDiffParam(params.get('diff'), versions);
  const pair = asked ?? (into ? { from: versions.find((b) => b.id === into.from_bench_id)!, to: current } : fallback);
  const proposed = versions.find((b) => versionState(b, current) === 'proposed') ?? null;

  const accept = async (b: Bench) => {
    setAccepting(b.id);
    setAcceptError(null);
    try {
      await ds.acceptBench(w.id, b.id);
      setAccepted(b);
      onAccepted();
    } catch (e) {
      setAcceptError(e instanceof Error ? e.message : String(e));
    } finally {
      setAccepting(null);
    }
  };

  const unsupported = notTestable(w);
  const intoShift = into ? largestShift(into.strata_shift.map((s) => ({ stratum: s.stratum, before: s.share_before_pct, after: s.share_after_pct }))) : null;

  return (
    <div className="page workload-page">
      {back}
      <header className="page-head">
        <div>
          <h1 className="page-title mono">{w.id}</h1>
          <p className="page-question">{w.description} What is this workload's benchmark, and does it still match your traffic?</p>
          <p className="page-meta">
            {w.task_type}{w.replay_level === 'step-level' && <><span className="sep">·</span><Term id="one_step" /></>}<span className="sep">·</span>source {data.source?.name ?? w.source_id}
            {data.baseline && <><span className="sep">·</span><Term id="current_model" /> <span className="mono">{data.baseline.label}</span></>}
            {w.baseline_retires_on && <><span className="sep">·</span>retires <span className="num">{fmtDate(w.baseline_retires_on)}</span></>}
            {w.critical && <><span className="sep">·</span><Term id="strict" />, allowed drop {current.margin_pts} points</>}
          </p>
        </div>
        {unsupported ? <p className="note page-actions">{unsupported}</p> : (
          <div className="page-actions">
            <Button href={toMatrix()}>Compare models</Button>
            {proposed && data.acceptBench && (
              <Button variant="primary" onClick={() => void accept(proposed)} disabled={!!accepting}>Accept v{proposed.version}</Button>
            )}
          </div>
        )}
      </header>

      <dl className="facts">
        <div><dt>Share of spend</dt><dd className="num">{w.share_of_spend_pct}%</dd></div>
        <div><dt>Requests per month</dt><dd className="num">{fmtCount(w.monthly_volume)}</dd></div>
        <div><dt>Monthly cost today</dt><dd><Money usd={w.monthly_cost_usd} /></dd></div>
        <div><dt>Benchmark in use</dt><dd className="num">v{current.version} · {fmtCount(current.case_count)} test cases</dd></div>
      </dl>

      <section className="section drift" aria-labelledby="drift-title">
        <h2 className="section-title" id="drift-title">Does it <Term id="matches_traffic">still match your traffic</Term>?</h2>
        {proposed ? (
          <p>
            Today's traffic no longer matches v{current.version}. v{proposed.version} is suggested; review the difference below, then accept it.
            Models are tested again on its new test cases only.
          </p>
        ) : into ? (
          <p>
            {intoShift ? <><span className="mono">{intoShift.stratum}</span> went from <span className="num">{intoShift.before ?? 0}%</span> to <span className="num">{intoShift.after ?? 0}%</span> of traffic. </> : null}
            {into.reason} v{current.version} was built <span className="num">{fmtDateTime(into.created_at)}</span> and is in use;
            the benchmark now matches today's traffic.
          </p>
        ) : (
          <p>Matches. v{current.version} was built <span className="num">{fmtDateTime(current.created_at)}</span> and matches today's traffic.</p>
        )}
        {accepted && (
          <p className="accepted" role="status">
            v{accepted.version} accepted and frozen. Models are tested again on its new test cases only; Compare reads benchmark v{accepted.version} when they finish.
            Runs start from your terminal with <code className="mono">modelsure run</code>.
          </p>
        )}
        {acceptError && <ErrorLine>{acceptError}</ErrorLine>}
      </section>

      <section className="section" aria-labelledby="ver-title">
        <div className="section-head">
          <h2 className="section-title" id="ver-title">Benchmark versions</h2>
          <span className="note">A version is frozen once built: its test cases, checks and lock hash never change.</span>
        </div>
        <div className="tbl-wrap">
          <table className="tbl versions">
            <thead>
              <tr>
                <th scope="col">Version</th>
                <th scope="col">Built</th>
                <th scope="col" className="num">Test cases</th>
                <th scope="col" className="num"><Term id="traffic_types">Traffic types</Term></th>
                <th scope="col" className="num"><Term id="allowed_drop">Allowed drop</Term></th>
                <th scope="col" className="num"><Term id="variation">Normal run-to-run variation</Term></th>
                <th scope="col" className="num">Reviews</th>
                <Detailed><th scope="col">Lock hash</th></Detailed>
                <th scope="col"><span className="visually-hidden">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {versions.map((b) => {
                const state = versionState(b, current);
                const prev = versions.find((x) => x.version < b.version);
                const nf = b.noise_floor;
                return (
                  <tr key={b.id} className={state === 'current' ? 'is-current' : undefined}>
                    <td className="nw">
                      <span className="num ver">v{b.version}</span> <span className={`tag${state === 'superseded' ? ' tag-quiet' : ''}`}>{state === 'current' ? 'in use' : state === 'proposed' ? 'suggested' : 'replaced'}</span>
                    </td>
                    <td className="num nw">{fmtDateTime(b.created_at)}</td>
                    <td className="num">{fmtCount(b.case_count)}</td>
                    <td className="num">{b.strata.length}</td>
                    <td className="num">{b.margin_pts} points</td>
                    <td className="num">
                      {nf.cases ? (
                        <>
                          <span className="nw">{nf.disagreement_pct}% of answers differ</span>
                          <Detailed><div><Interval point={nf.diff_pts} low={nf.ci95_low} high={nf.ci95_high} /></div></Detailed>
                          <div className="subtle">run twice on {nf.cases} test cases</div>
                        </>
                      ) : <span className="subtle">not measured</span>}
                    </td>
                    <td className="num">{fmtCount(b.labels.length)}</td>
                    <Detailed><td className="mono hash">{b.lock_hash}</td></Detailed>
                    <td className="nw">
                      {prev && <Link to={toWorkload(w.id, { from: prev.id, to: b.id })}>Compare with v{prev.version}</Link>}
                      {state === 'proposed' && data.acceptBench && (
                        <Button size={28} variant="secondary" onClick={() => void accept(b)} disabled={!!accepting} className="ver-accept">Accept</Button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="section" aria-labelledby="diff-title">
        <div className="section-head">
          <h2 className="section-title" id="diff-title">Difference between versions</h2>
          {versions.length > 1 && pair && (
            <div className="diff-pick">
              <label className="field-inline">
                <span>From</span>
                <select value={pair.from.id} onChange={(e) => navigate(toWorkload(w.id, { from: e.target.value, to: pair.to.id }), { replace: true })}>
                  {versions.map((b) => <option key={b.id} value={b.id}>v{b.version}</option>)}
                </select>
              </label>
              <label className="field-inline">
                <span>To</span>
                <select value={pair.to.id} onChange={(e) => navigate(toWorkload(w.id, { from: pair.from.id, to: e.target.value }), { replace: true })}>
                  {versions.map((b) => <option key={b.id} value={b.id}>v{b.version}</option>)}
                </select>
              </label>
            </div>
          )}
        </div>
        {pair ? <VersionDiff from={pair.from} to={pair.to} diff={data.diffs.find((d) => d.from_bench_id === pair.from.id && d.to_bench_id === pair.to.id) ?? null} /> : (
          <EmptyState>One version so far. When today's traffic stops matching it, a new version is suggested here with what changed.</EmptyState>
        )}
      </section>

      <CurrentBench bench={current} gaps={data.gaps} />

      {data.activity.length > 0 && (
        <section className="section" aria-labelledby="act-title">
          <h2 className="section-title" id="act-title" style={{ marginBottom: 'var(--space-3)' }}>Activity</h2>
          <ol className="activity">
            {data.activity.map((a, i) => (
              <li key={i}>
                <span className="num when">{fmtDateTime(a.at)}</span>
                <span className="mono who">{a.actor}</span>
                <span>{a.summary.replace(/(^|[\s([,])-(?=\d)/g, '$1−')}</span>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}

function VersionDiff({ from, to, diff }: { from: Bench; to: Bench; diff: BenchDiff | null }) {
  if (from.id === to.id) return <p className="muted">Pick two different versions.</p>;
  const rows = diff
    ? diff.strata_shift.map((s) => ({ stratum: s.stratum, before: s.share_before_pct, after: s.share_after_pct }))
    : strataRows(from.strata, to.strata);
  const checksAdded = to.checks.filter((c) => !from.checks.some((x) => x.id === c.id)).map((c) => c.id);
  const checksRemoved = from.checks.filter((c) => !to.checks.some((x) => x.id === c.id)).map((c) => c.id);
  return (
    <div className="vdiff">
      {diff && <p className="vdiff-reason">{diff.reason}</p>}
      <div className="vdiff-grid">
        <StrataDiff rows={rows} fromLabel={`v${from.version} share`} toLabel={`v${to.version} share`} />
        <dl className="facts facts-stack">
          {diff ? (
            <>
              <div><dt>Test cases kept</dt><dd className="num">{fmtCount(diff.cases_kept)}</dd></div>
              <div><dt>Removed</dt><dd className="num">{fmtCount(diff.cases_removed)}</dd></div>
              <div><dt>Added, tested on every model</dt><dd className="num">{fmtCount(diff.cases_added)}</dd></div>
              <Detailed><div><dt>Change in traffic mix</dt><dd className="num">{diff.js_divergence.toFixed(3)}</dd></div></Detailed>
              <div><dt>System prompt</dt><dd>{diff.prompt_changed ? 'changed' : 'unchanged'}</dd></div>
            </>
          ) : (
            <>
              <div><dt>Test cases</dt><dd className="num">{fmtCount(from.case_count)} → {fmtCount(to.case_count)}</dd></div>
              <div><dt>System prompt</dt><dd>{from.system_prompt === to.system_prompt ? 'unchanged' : 'changed'}</dd></div>
            </>
          )}
          <div><dt>Allowed drop</dt><dd className="num">{from.margin_pts === to.margin_pts ? `${to.margin_pts} points, unchanged` : `${from.margin_pts} → ${to.margin_pts} points`}</dd></div>
          <div><dt>Checks</dt><dd>{checksAdded.length || checksRemoved.length ? <>{checksAdded.map((c) => <span key={c} className="mono">+{c} </span>)}{checksRemoved.map((c) => <span key={c} className="mono">−{c} </span>)}</> : 'unchanged'}</dd></div>
          <div><dt>Reviews</dt><dd className="num">{fmtCount(from.labels.length)} → {fmtCount(to.labels.length)}</dd></div>
        </dl>
      </div>
      {diff && diff.notes.length > 0 && (
        <ul className="vdiff-notes">{diff.notes.map((n) => <li key={n}>{plainWords(n)}</li>)}</ul>
      )}
      {diff && (
        <ShowNumbers label="How this was measured">
          <p>Change in traffic mix: Jensen–Shannon divergence between the two versions' traffic-type shares, {diff.js_divergence.toFixed(3)} bits.</p>
        </ShowNumbers>
      )}
    </div>
  );
}

function CurrentBench({ bench, gaps }: { bench: Bench; gaps: Source['replay_gaps'] }) {
  const strataItems = bench.strata.map((s) => ({ key: s.id, label: s.id, value: s.share_of_traffic_pct }));
  const strataSlots = categorySlots(strataItems);
  return (
    <section className="section" aria-labelledby="cur-title">
      <div className="section-head">
        <h2 className="section-title" id="cur-title">Benchmark v{bench.version}, in use</h2>
        <span className="note mono">{bench.id}</span>
      </div>
      <div className="bench-grid">
        <div>
          <h3 className="sub-title">Traffic types</h3>
          <CategoryBar label="Share of traffic by traffic type" items={strataItems} />
          <div className="tbl-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th scope="col">Traffic type</th>
                  <th scope="col" className="num">Share of traffic</th>
                  <th scope="col" className="num">Test cases</th>
                  <Detailed><th scope="col" className="num">Weight</th></Detailed>
                </tr>
              </thead>
              <tbody>
                {bench.strata.map((s) => (
                  <tr key={s.id}>
                    <td className="mono"><CatSwatch slot={strataSlots.get(s.id)} />{s.id}</td>
                    <td className="num">{s.share_of_traffic_pct}%</td>
                    <td className="num">{fmtCount(s.cases)}</td>
                    <Detailed><td className="num">{stratumWeight(bench, s.id)?.toFixed(2) ?? '—'}</td></Detailed>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Detailed><p className="note" style={{ marginTop: 'var(--space-2)' }}>Weight is share of traffic over share of the benchmark; each test case counts by it.</p></Detailed>
        </div>
        <div>
          <h3 className="sub-title">Checks</h3>
          <ul className="check-defs">
            {bench.checks.map((c) => (
              <li key={c.id}>
                <span className="mono">{c.plain_name ?? c.id}</span> <span className="subtle">{c.kind === 'rule' ? 'rule · checked by the AI judge' : c.kind === 'deterministic' ? 'checked by code' : 'compared with your current model'}</span>
                <Detailed><span className="subtle mono"> {c.id}</span></Detailed>
                <div className="muted">{c.description}</div>
              </li>
            ))}
          </ul>
          <p className="note" style={{ marginTop: 'var(--space-2)' }}><Term id="ai_judge" />: {bench.judge_policy}. {plural(bench.labels.length, 'review')} by people on this version.</p>
        </div>
      </div>
      <div style={{ marginTop: 'var(--space-4)' }}>
        <BenchContext systemPrompt={bench.system_prompt} tools={bench.tools} />
      </div>
      {gaps.length > 0 && (
        <ul className="cell-notes">
          {gaps.map((g) => <li key={g.issue}><span className="num">{g.affected_pct}%</span> of requests <Term id="left_out" />: {plainWords(g.issue)}.</li>)}
        </ul>
      )}
    </section>
  );
}
