import { useCallback, useId, useState } from 'react';
import { Link } from 'react-router';
import type { EvalBudget, LiveState, Workload } from '@fixtures/types';
import { useBudget, useLive } from '../../data/hooks';
import { useData } from '../../data/useData';
import { BudgetLine } from '../../components/BudgetLine';
import { Button } from '../../components/Button';
import { CodeBlock } from '../../components/CodeBlock';
import { Dialog } from '../../components/Dialog';
import { EmptyState, ErrorLine } from '../../components/EmptyState';
import { Detailed } from '../../components/Detailed';
import { ShowNumbers } from '../../components/ShowNumbers';
import { Term } from '../../components/Term';
import { SkeletonRows } from '../../components/SkeletonRows';
import { fmtCount, fmtDate, fmtDateTime, fmtDollarRange, fmtDollars, fmtProportionParts, fmtRate, plural } from '../../lib/format';
import { toConnect, toWorkload } from '../../lib/href';
import { useTitle } from '../../lib/useTitle';
import { FRESHNESS_WORD, coverage, fmtBits, fmtRunAt, sortLive, workloadNameProblem } from './liveModel';
import { SourcesHead } from './SourcesNav';
import './sources.css';

/**
 * `/sources/live`, shown as Traffic · Today: what is arriving today and whether each benchmark still matches it
 * (docs/12 §4). Three text lines and two tables; refetched every 60 s, values replaced in place. No chart, no answer.
 */
export default function LiveScreen() {
  useTitle('Today · Traffic');
  const live = useLive();
  const budget = useBudget();
  const workloads = useData((ds) => ds.getWorkloads(), []);
  const l = live.data;
  const proposed = l ? sortLive(l.workloads).find((w) => w.freshness.status === 'refresh_proposed' && w.freshness.proposed_bench_id) : undefined;

  let body;
  if (live.status === 'error') body = <ErrorLine>{live.error?.message}</ErrorLine>;
  else if (live.data === undefined) body = <div className="section"><SkeletonRows rows={6} rowH={40} label="Loading live figures" /></div>;
  else if (l === null || !l) {
    body = <EmptyState>No traffic yet. Today shows incoming requests once a callback is connected. <Link to={toConnect()}>Connect production traffic</Link>.</EmptyState>;
  } else body = <LiveBody live={l} budget={budget.data} workloads={workloads.data ?? []} />;

  return (
    <div className="page live-page">
      <SourcesHead
        title="Today"
        question="Do the benchmarks still match your traffic?"
        current={1}
        meta={l ? <>as of {fmtDateTime(l.as_of)}<span className="sep">·</span>today from {fmtDateTime(l.day_start)}<span className="sep">·</span>refreshes every minute</> : 'Incoming requests and whether each benchmark still matches them'}
        actions={proposed && (
          <Button variant="primary" href={toWorkload(proposed.workload_id, { from: proposed.freshness.bench_id, to: proposed.freshness.proposed_bench_id! })}>
            Review suggested refresh
          </Button>
        )}
      />
      {body}
    </div>
  );
}

function LiveBody({ live, budget, workloads }: { live: LiveState; budget: EvalBudget | undefined; workloads: Workload[] }) {
  const [naming, setNaming] = useState<LiveState['new_workloads'][number] | null>(null);
  const close = useCallback(() => setNaming(null), []);
  const rows = sortLive(live.workloads);
  const est = live.next_run?.estimate;
  return (
    <>
      <div className="live-lines">
        <p>
          <b>Today</b><span className="sep">·</span><span className="num">{fmtCount(live.records_today)}</span> <Term id="request">requests</Term>
          <span className="sep">·</span><span className="num">{fmtCount(live.bodies_today)}</span> kept in full
          <span className="sep">·</span>{plural(live.workloads.length, 'workload')}
          <span className="sep">·</span><span className="num">{live.new_workloads.length}</span> new
        </p>
        <p>
          {live.next_run && est ? (
            <>
              <b>Next run</b> {fmtRunAt(live.next_run.at)}<span className="sep">·</span>{live.next_run.kind}
              <span className="sep">·</span>{plural(live.next_run.bench_ids.length, 'benchmark')}
              <span className="sep">·</span>estimate <span className="num">{fmtDollarRange(est.usd, est.usd_low, est.usd_high)}</span>
              <span className="sep">·</span><span className="num">{fmtCount(est.calls)}</span> calls, about <span className="num">{est.minutes}</span> min
              {est.over_budget_usd > 0 && <><span className="sep">·</span>waiting for budget: over it by <span className="num">{fmtDollars(est.over_budget_usd)}</span></>}
            </>
          ) : <><b>Next run</b> none scheduled<span className="sep">·</span>set <code>watch.schedule</code> to test on a schedule</>}
        </p>
        {budget ? <BudgetLine budget={budget} /> : <p className="subtle">Testing budget loading</p>}
      </div>
      <p className="live-frozen">
        Answers come from the frozen <Term id="benchmark" />, not from this traffic. This page says when a benchmark no longer matches what arrives
        and suggests a new version; nothing changes until an editor accepts it.
      </p>

      <section className="section" aria-labelledby="fresh-title">
        <div className="section-head">
          <h2 className="section-title" id="fresh-title">Does each benchmark <Term id="matches_traffic">still match your traffic</Term>?</h2>
          <span className="note">Matches today's traffic: the share of today's requests kept in full that are of a <Term id="traffic_types">traffic type</Term> the benchmark has.</span>
        </div>
        <div className="tbl-wrap">
          <table className="tbl live-tbl">
            <thead>
              <tr>
                <th scope="col">Workload</th>
                <th scope="col" className="num">Requests today</th>
                <th scope="col" className="num">Kept in full</th>
                <th scope="col" className="num"><Term id="sampling">Sampling rate</Term></th>
                <th scope="col">Benchmark</th>
                <th scope="col" className="num">Matches today's traffic</th>
                <Detailed><th scope="col" className="num">Change in traffic mix</th></Detailed>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((w) => {
                const f = w.freshness;
                const c = coverage(f, w.bodies_today);
                const cp = fmtProportionParts(c.pct, c.low, c.high, c.n);
                return (
                  <tr key={w.workload_id}>
                    <td><Link className="mono wl-link" to={toWorkload(w.workload_id)}>{w.workload_id}</Link></td>
                    <td className="num">{fmtCount(w.records_today)}</td>
                    <td className="num">{fmtCount(w.bodies_today)}</td>
                    <td className="num">{fmtRate(w.sample_rate)}</td>
                    <td className="mono nw">{f.bench_id}</td>
                    <td className="num">
                      <span className="proportion">{cp.point}</span>
                      <Detailed><span className="proportion"> <span className="bracket">[{cp.bracket}]</span></span><div className="subtle">of {fmtCount(c.n)} kept in full</div></Detailed>
                      {f.top_shift && (
                        <div className="subtle live-shift"><span className="mono">{f.top_shift.stratum}</span> {Math.round(f.top_shift.share_bench_pct)}% → {Math.round(f.top_shift.share_live_pct)}%</div>
                      )}
                    </td>
                    <Detailed>
                      <td className="num">{fmtBits(f.js_divergence)} <span className="subtle">/ {fmtBits(f.threshold)}</span></td>
                    </Detailed>
                    <td className="nw">
                      {f.status === 'refresh_proposed' && f.proposed_bench_id ? (
                        <Link to={toWorkload(w.workload_id, { from: f.bench_id, to: f.proposed_bench_id })}>{FRESHNESS_WORD[f.status]}</Link>
                      ) : <span className={f.status === 'current' ? 'status-matches' : undefined}>{FRESHNESS_WORD[f.status]}</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="note live-key">
          Changing: today's mix of traffic types has moved, but not enough to retest. Refresh suggested: it has moved enough, or a traffic type
          the benchmark lacks reached 5% of today's requests. Checked {fmtDateTime(rows[0]?.freshness.checked_at ?? live.as_of)}.
        </p>
        <ShowNumbers label="How this was measured">
          <p>
            Matches today's traffic: share of today's requests kept in full whose traffic type is in the benchmark, with a 95% Wilson range.
            Change in traffic mix: Jensen–Shannon divergence of traffic-type shares, in bits. Changing above half the threshold of {fmtBits(rows[0]?.freshness.threshold ?? 0.05)} bits;
            refresh suggested above it.
          </p>
        </ShowNumbers>
      </section>

      <section className="section" aria-labelledby="new-title">
        <div className="section-head">
          <h2 className="section-title" id="new-title">New workloads</h2>
          <span className="note">Requests that share a system prompt, 100 or more today, that match no workload yet.</span>
        </div>
        {live.new_workloads.length === 0 ? <p className="muted">No new workload today.</p> : (
          <div className="tbl-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th scope="col">Proposed name</th>
                  <th scope="col">First seen</th>
                  <th scope="col" className="num">Requests today</th>
                  <th scope="col" className="num">Share</th>
                  <th scope="col"><span className="visually-hidden">Action</span></th>
                </tr>
              </thead>
              <tbody>
                {live.new_workloads.map((n) => (
                  <tr key={n.fingerprint}>
                    <td><span className="mono">{n.proposed_name}</span><Detailed><div className="subtle mono">{n.fingerprint}</div></Detailed></td>
                    <td className="num">{fmtDate(n.first_seen_at)}</td>
                    <td className="num">{fmtCount(n.records_today)}</td>
                    <td className="num">{n.share_pct}%</td>
                    <td><Button size={28} onClick={() => setNaming(n)}>Name it</Button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <NameDialog item={naming} onClose={close} taken={workloads.map((w) => w.id)} />
    </>
  );
}

/** Name a discovered workload; its benchmark is built by the engine. Shown as the command it maps to. */
function NameDialog({ item, onClose, taken }: { item: LiveState['new_workloads'][number] | null; onClose: () => void; taken: string[] }) {
  return (
    <Dialog open={!!item} onClose={onClose} title="Name this workload">
      {item && <NameForm key={item.fingerprint} item={item} taken={taken} />}
    </Dialog>
  );
}

function NameForm({ item, taken }: { item: LiveState['new_workloads'][number]; taken: string[] }) {
  const id = useId();
  const hint = useId();
  const [name, setName] = useState(item.proposed_name);
  const problem = workloadNameProblem(name, taken);
  const cmd = `modelsure bench build ${name.trim()}\n`; // plain-ok: CLI command name stays `bench`
  return (
    <div className="name-form">
      <p className="muted">
        <span className="num">{fmtCount(item.records_today)}</span> requests today, <span className="num">{item.share_pct}%</span> of traffic, first seen {fmtDateTime(item.first_seen_at)}.
        Its benchmark is built from the requests kept in full, with the answers your current model gave, then frozen.
      </p>
      <div className="field">
        <label className="field-label" htmlFor={id}>Workload name</label>
        <input id={id} className="input mono" value={name} onChange={(e) => setName(e.target.value)} aria-invalid={problem ? 'true' : undefined} aria-describedby={hint} />
        <span className="field-hint" id={hint}>{problem ?? 'Lower case, digits and hyphens. It appears in Compare and in every config change.'}</span>
      </div>
      {!problem && <CodeBlock title="terminal" code={cmd} />}
      <p className="note">Run it where ModelSure runs. Once built, Today checks the benchmark against new traffic like the others.</p>
    </div>
  );
}
