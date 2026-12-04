import { Link } from 'react-router';
import type { Bench, BenchDiff, BenchFreshness, Source, Workload } from '@fixtures/types';
import type { DataSource } from '../../data/DataSource';
import { useData } from '../../data/useData';
import { Button } from '../../components/Button';
import { CategoryBar, CatSwatch } from '../../components/CategoryBar';
import { categorySlots } from '../../lib/categories';
import { EmptyState, ErrorLine } from '../../components/EmptyState';
import { SkeletonRows } from '../../components/SkeletonRows';
import { Detailed } from '../../components/Detailed';
import { Term } from '../../components/Term';
import { largestShift } from '../../components/case';
import { fmtAgo, fmtCount, fmtDate, fmtDateTime, plural } from '../../lib/format';
import { toConnect, toWorkload } from '../../lib/href';
import { useTitle } from '../../lib/useTitle';
import { plainWords } from '../../lib/plain';
import { STATUS_MEANING, bodiesPct, docsUrl } from './sourcesModel';
import { FRESHNESS_WORD } from './liveModel';
import { SourcesHead } from './SourcesNav';
import './sources.css';

interface Row { workload: Workload; bench: Bench; newest: Bench; drift: BenchDiff | null; previous: Bench | null; freshness: BenchFreshness | null }
interface SourcesData { asOf: string; deployment: string; sources: Source[]; rows: Row[]; unbuilt: Workload[] }

async function loadSources(ds: DataSource): Promise<SourcesData> {
  const [overview, sources, workloads, live] = await Promise.all([ds.getOverview(), ds.getSources(), ds.getWorkloads(), ds.getLive().catch(() => null)]);
  // A workload found in fresh traffic has no benchmark until enough requests are kept in full.
  const unbuilt = workloads.filter((w) => !w.current_bench_id);
  const rows = await Promise.all(workloads.filter((w) => w.current_bench_id).map(async (workload) => {
    const versions = await ds.listBenches(workload.id);
    const bench = versions.find((b) => b.id === workload.current_bench_id) ?? await ds.getBench(workload.current_bench_id);
    const previous = versions.find((b) => b.version < bench.version) ?? null;
    const drift = previous ? await ds.getBenchDiff(previous.id, bench.id) : null;
    const freshness = live?.workloads.find((x) => x.workload_id === workload.id)?.freshness ?? null;
    return { workload, bench, newest: versions[0] ?? bench, drift, previous, freshness };
  }));
  rows.sort((a, b) => b.workload.share_of_spend_pct - a.workload.share_of_spend_pct || a.workload.id.localeCompare(b.workload.id));
  return { asOf: overview.as_of, deployment: overview.org.deployment, sources, rows, unbuilt };
}

export default function SourcesScreen() {
  useTitle('Sources · Traffic');
  const res = useData((ds) => loadSources(ds), []);
  const action = <Button variant="primary" href={toConnect()}>Connect a source</Button>;

  let body;
  if (res.status === 'error') body = <ErrorLine>{res.error?.message}</ErrorLine>;
  else if (!res.data) body = <div className="section"><SkeletonRows rows={6} rowH={40} label="Loading sources" /></div>;
  else if (!res.data.sources.length) {
    body = <EmptyState>No source yet. <Link to={toConnect()}>Connect one</Link>: a JSONL file to try, or one callback on production traffic. Requests arrive within minutes.</EmptyState>;
  }
  else body = <Body data={res.data} />;

  const d = res.data;
  const records = d?.sources.reduce((n, s) => n + s.records_ingested, 0) ?? 0;
  const last = d?.sources.map((s) => s.last_seen_at).sort().at(-1);
  return (
    <div className="page sources-page">
      <SourcesHead
        title="Sources"
        question="Where your traffic comes from, and what we can't test."
        current={0}
        actions={action}
        meta={d && d.sources.length > 0 ? (
          <>
            {plural(d.sources.length, 'source')}<span className="sep">·</span><span className="num">{fmtCount(records)}</span> requests
            {last && <><span className="sep">·</span>last request {fmtAgo(last, d.asOf)}</>}
            <span className="sep">·</span>{plural(d.rows.length + d.unbuilt.length, 'workload')}
            {d.deployment && <><span className="sep">·</span>{d.deployment}</>}
          </>
        ) : 'What is connected, and what we cannot test yet'}
      />
      {body}
    </div>
  );
}

function Body({ data }: { data: SourcesData }) {
  const srcItems = data.sources.map((s) => ({ key: s.id, label: s.name, value: s.records_ingested }));
  const srcSlots = categorySlots(srcItems);
  const known = new Set(data.rows.map((r) => r.workload.id));
  const gaps = data.sources.flatMap((s) => s.replay_gaps.map((g) => ({ ...g, source: s })))
    .sort((a, b) => b.affected_pct - a.affected_pct);
  return (
    <>
      <section className="section" aria-labelledby="src-title">
        <div className="section-head"><h2 className="section-title" id="src-title">Connected</h2></div>
        <CategoryBar label="Requests by source" items={srcItems} />
        <div className="tbl-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th scope="col">Source</th>
                <th scope="col">Kind</th>
                <th scope="col">Status</th>
                <th scope="col" className="num"><Term id="request">Requests</Term></th>
                <th scope="col" className="num">Kept in full</th>
                <th scope="col">Last request</th>
                <th scope="col">Connected</th>
              </tr>
            </thead>
            <tbody>
              {data.sources.map((s) => (
                <tr key={s.id}>
                  <td className="src-name"><CatSwatch slot={srcSlots.get(s.id)} />{s.name}<div className="mono subtle">{s.id}</div></td>
                  <td className="mono">{s.kind}</td>
                  <td>
                    <span className="src-status">{s.status}</span>
                    <div className="subtle src-meaning">{STATUS_MEANING[s.status]}</div>
                  </td>
                  <td className="num">{fmtCount(s.records_ingested)}</td>
                  <td className="num">
                    {fmtCount(s.bodies_captured)} <span className="subtle">({bodiesPct(s)}%)</span>
                    <div className="subtle">{s.content_capture === 'sampled' ? `sampling rate ${Math.round(s.sample_rate * 100)}%` : 'every request'}</div>
                  </td>
                  <td>
                    <span className="num">{fmtAgo(s.last_seen_at, data.asOf)}</span>
                    <div className="subtle num">{fmtDateTime(s.last_seen_at)}</div>
                  </td>
                  <td className="num">{fmtDate(s.connected_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="section" aria-labelledby="gap-title">
        <div className="section-head">
          <h2 className="section-title" id="gap-title">What we can't test</h2>
          <span className="note">Requests <Term id="left_out">left out of testing</Term> are never put in a benchmark. Each row says why, and the fix.</span>
        </div>
        {gaps.length === 0 ? (
          <p className="muted">Nothing is left out of testing.</p>
        ) : (
          <div className="tbl-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th scope="col" className="num">Left out</th>
                  <th scope="col">Why</th>
                  <th scope="col">Workloads</th>
                  <th scope="col">Fix</th>
                </tr>
              </thead>
              <tbody>
                {gaps.map((g) => (
                  <tr key={`${g.source.id}|${g.issue}`}>
                    <td className="num">{g.affected_pct}%</td>
                    <td className="gap-issue">{plainWords(g.issue)}<div className="subtle">{g.source.name}</div></td>
                    <td>
                      <ul className="inline-list">
                        {g.workload_ids.map((id) => (
                          <li key={id}>
                            {known.has(id) ? <Link className="mono" to={toWorkload(id)}>{id}</Link> : <span className="mono subtle" title="Not a workload in this view">{id}</span>}
                          </li>
                        ))}
                      </ul>
                      {g.workload_ids.some((id) => !known.has(id)) && <div className="subtle">Some workloads named here are not in this view.</div>}
                    </td>
                    <td><a href={docsUrl(g.source.kind)} target="_blank" rel="noreferrer">How to fix, in the docs</a></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="section" aria-labelledby="wl-title">
        <div className="section-head">
          <h2 className="section-title" id="wl-title">Workloads</h2>
          <span className="note">Largest share of spend first. Each workload's <Term id="benchmark" /> is built from these requests; its versions are under each workload.</span>
        </div>
        <div className="tbl-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th scope="col">Workload</th>
                <th scope="col" className="num">Share of spend</th>
                <th scope="col" className="num">Requests / month</th>
                <th scope="col">Benchmark</th>
                <th scope="col" className="num">Test cases</th>
                <th scope="col" className="num"><Term id="allowed_drop">Allowed drop</Term></th>
                <th scope="col" className="num">Reviews</th>
                <th scope="col">Checks</th>
                <th scope="col">Matches traffic</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => <WorkloadRow key={r.workload.id} r={r} />)}
            </tbody>
          </table>
        </div>
        {data.unbuilt.length > 0 && (
          <p className="note">
            No benchmark yet for {data.unbuilt.map((w, i) => <span key={w.id}>{i ? ', ' : ''}<span className="mono">{w.id}</span></span>)}:
            {' '}one is built once enough requests are kept in full.
          </p>
        )}
      </section>
    </>
  );
}

function WorkloadRow({ r }: { r: Row }) {
  const { workload: w, bench: b } = r;
  const det = b.checks.filter((c) => c.kind === 'deterministic').length;
  const rule = b.checks.filter((c) => c.kind === 'rule').length;
  const shift = r.drift ? largestShift(r.drift.strata_shift.map((s) => ({ stratum: s.stratum, before: s.share_before_pct, after: s.share_after_pct }))) : null;
  const proposed = r.newest.version > b.version ? r.newest : null;
  return (
    <tr>
      <td>
        <Link className="mono wl-link" to={toWorkload(w.id)}>{w.id}</Link>
        {(w.critical || w.replay_level === 'step-level') && (
          <div className="subtle">{[w.critical ? 'strict' : null, w.replay_level === 'step-level' ? 'tested one step at a time' : null].filter(Boolean).join(' · ')}</div>
        )}
      </td>
      <td className="num">{w.share_of_spend_pct}%</td>
      <td className="num">{fmtCount(w.monthly_volume)}</td>
      <td className="num">v{b.version}{proposed && <div className="subtle">v{proposed.version} suggested</div>}</td>
      <td className="num">{fmtCount(b.case_count)}</td>
      <td className="num">{b.margin_pts} points</td>
      <td className="num">{fmtCount(b.labels.length)}</td>
      <td className="subtle nw">{det} deterministic{rule ? `, ${rule} rule` : ''}</td>
      <td>
        {proposed ? (
          <Link to={toWorkload(w.id, { from: b.id, to: proposed.id })}>Refresh suggested: review v{proposed.version}</Link>
        ) : r.freshness ? (
          <span className={r.freshness.status === 'current' ? 'status-matches' : undefined}>{FRESHNESS_WORD[r.freshness.status]}</span>
        ) : <span className="subtle">no live traffic</span>}
        {r.drift && r.previous && (
          <div className="subtle">
            <Link to={toWorkload(w.id, { from: r.previous.id, to: b.id })}>refreshed to v{b.version}</Link>
            <Detailed>{shift && <>: <span className="mono">{shift.stratum}</span> {shift.before ?? 0}% → {shift.after ?? 0}%</>}</Detailed>
          </div>
        )}
      </td>
    </tr>
  );
}
