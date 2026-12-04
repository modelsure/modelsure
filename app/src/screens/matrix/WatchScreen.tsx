import { useCallback, useState } from 'react';
import { Link } from 'react-router';
import type { BenchDiff, Contender, EvalBudget, Model, Notification, Snapshot, Verdict, Watch, WatchEvent, Workload } from '@fixtures/types';
import { BudgetLine } from '../../components/BudgetLine';
import { useData } from '../../data/useData';
import type { DataSource } from '../../data/DataSource';
import { Button } from '../../components/Button';
import { CodeBlock } from '../../components/CodeBlock';
import { Dialog } from '../../components/Dialog';
import { EmptyState, ErrorLine } from '../../components/EmptyState';
import { SkeletonRows } from '../../components/SkeletonRows';
import { VerdictLabel } from '../../components/VerdictLabel';
import { daysBetween, fmtCount, fmtDate, fmtDollars, fmtMoney, fmtPrice, listJoin, plural } from '../../lib/format';
import { cellKey, toMatrix, toSettings, toWorkload } from '../../lib/href';
import { changesFor, type CellChange } from '../../lib/snapshots';
import { plainWords } from '../../lib/plain';
import { useTitle } from '../../lib/useTitle';
import { MatrixHeader } from './MatrixHeader';

interface WatchData {
  asOf: string;
  watches: Watch[];
  events: WatchEvent[];
  notifications: Notification[];
  models: Model[];
  workloads: Workload[];
  contenders: Contender[];
  snapshots: Snapshot[];
  diffs: BenchDiff[];
  benchToWorkload: Map<string, string>;
  scheduled: Snapshot['cost_projection']['scheduled'];
  currentMonthly: number;
  /** null when the budget did not load: the line is left out, the rest of the Watch still shows. */
  budget: EvalBudget | null;
}

async function loadWatch(ds: DataSource): Promise<WatchData> {
  const [overview, watches, events, notifications, models, workloads, contenders, budget] = await Promise.all([
    ds.getOverview(), ds.getWatches(), ds.getWatchEvents(), ds.getNotifications(), ds.getModels(), ds.getWorkloads(), ds.getContenders(),
    ds.getBudget().catch(() => null),
  ]);
  const snapshots = await Promise.all(overview.snapshots.map((s) => ds.getSnapshot(s.id)));
  const diffs = (await Promise.all(workloads.map(async (w) => {
    const versions = (await ds.listBenches(w.id)).sort((a, b) => a.version - b.version);
    const pairs = versions.slice(1).map((b, i) => ds.getBenchDiff(versions[i]!.id, b.id));
    return Promise.all(pairs);
  }))).flat().filter((d): d is BenchDiff => !!d);
  const benchIds = new Set(snapshots.flatMap((s) => s.runs.map((r) => r.bench_id)));
  const benches = await Promise.all([...benchIds].map((id) => ds.getBench(id)));
  const last = snapshots[snapshots.length - 1];
  return {
    asOf: overview.as_of, watches, events, notifications, models, workloads, contenders, snapshots, diffs,
    benchToWorkload: new Map(benches.map((b) => [b.id, b.workload_id])),
    scheduled: last?.cost_projection.scheduled ?? [], currentMonthly: last?.cost_projection.current_monthly_usd ?? 0, budget,
  };
}

export default function WatchScreen() {
  useTitle('Watch · Compare models');
  const res = useData((ds) => loadWatch(ds), []);
  const [adding, setAdding] = useState(false);
  const close = useCallback(() => setAdding(false), []);
  const action = <Button variant="primary" onClick={() => setAdding(true)}>Add rule</Button>;

  let body;
  if (res.status === 'error') body = <ErrorLine>{res.error?.message}</ErrorLine>;
  else if (!res.data) body = <div className="section"><SkeletonRows rows={6} rowH={44} label="Loading Watch" /></div>;
  else body = <WatchBody d={res.data} />;

  return (
    <div className="page">
      <MatrixHeader
        actions={action}
        meta={res.data ? <>What is coming that could change your answers, and what already did<span className="sep">·</span>as of <span className="num">{fmtDate(res.data.asOf)}</span></> : 'What is coming that could change your answers, and what already did'}
      />
      {body}
      <Dialog open={adding} onClose={close} title="Add a Watch rule">
        <p className="muted">
          A rule tests the benchmarks in its scope again when a model is released, changes price or retires, and posts the results that changed.
          Add it from your terminal, then send a test message.
        </p>
        <CodeBlock title="terminal" code={'$ modelsure watch add --on release,reprice,retire --notify slack:#llm-models\n$ modelsure watch test\n$ modelsure watch list'} />
      </Dialog>
    </div>
  );
}

function WatchBody({ d }: { d: WatchData }) {
  return (
    <>
      {d.budget && <div style={{ marginTop: 'var(--space-6)' }}><BudgetLine budget={d.budget} /></div>}
      <Rules d={d} />
      <Ahead d={d} />
      <Timeline d={d} />
    </>
  );
}

// ---------------------------------------------------------------- rules

function Rules({ d }: { d: WatchData }) {
  const benchCount = new Set(d.workloads.map((w) => w.current_bench_id)).size;
  return (
    <section className="section" aria-labelledby="rules-title">
      <div className="section-head"><h2 className="section-title" id="rules-title">Rules</h2></div>
      {d.watches.length === 0 ? (
        <EmptyState>No rules. Add one to test your benchmarks again when a model is released, changes price or retires.</EmptyState>
      ) : (
        <ul className="watch-list">
          {d.watches.map((w) => (
            <li key={w.id}>
              <span className="when">since {fmtDate(w.created_at)}</span>
              <div className="what">
                <div className="line">
                  <span>on {listJoin(w.triggers.map(triggerVerb))}</span>
                  <span className="subtle">·</span>
                  <span>{w.scope_bench_ids.length >= benchCount && benchCount > 0 ? 'all workloads' : plural(w.scope_bench_ids.length, 'benchmark')}</span>
                  {w.provider_filter.length > 0 && <><span className="subtle">·</span><span>{listJoin(w.provider_filter)} models</span></>}
                  <span className="subtle">·</span>
                  <span>notify <span className="mono">{w.channels.join(', ')}</span></span>
                </div>
                <div className="detail">{w.name}</div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function triggerVerb(t: Watch['triggers'][number]): string {
  return t === 'released' ? 'release' : t === 'repriced' ? 'reprice' : 'retire';
}

// ---------------------------------------------------------------- ahead

interface AheadItem { date: string; key: string; node: React.ReactNode }

function Ahead({ d }: { d: WatchData }) {
  const byModel = new Map<string, { baselineOf: Workload[]; contender: boolean }>();
  for (const c of d.contenders) {
    const entry = byModel.get(c.model_id) ?? { baselineOf: [], contender: false };
    if (c.role === 'contender') entry.contender = true;
    byModel.set(c.model_id, entry);
  }
  const C = new Map(d.contenders.map((c) => [c.id, c]));
  for (const w of d.workloads) {
    const m = C.get(w.baseline_contender_id)?.model_id;
    if (m) byModel.get(m)?.baselineOf.push(w);
  }
  const used = d.models.filter((m) => byModel.has(m.id));
  const items: AheadItem[] = [];

  // Retirements, grouped by date.
  const retiring = new Map<string, Model[]>();
  for (const m of used) if (m.retires_on && m.retires_on >= d.asOf.slice(0, 10)) retiring.set(m.retires_on, [...(retiring.get(m.retires_on) ?? []), m]);
  for (const [date, models] of retiring) {
    const affected = models.flatMap((m) => byModel.get(m.id)?.baselineOf ?? []);
    const contenderOnly = models.filter((m) => !byModel.get(m.id)?.baselineOf.length);
    items.push({
      date, key: `retire-${date}`,
      node: (
        <>
          <div className="line">
            <span className="model">{listJoin(models.map((m) => m.id))}</span>
            <span className="kind">{models.length === 1 ? 'retires' : 'retire'}</span>
          </div>
          <div className="facts">
            {affected.length > 0 && <span>current model of {affectsText(affected)}</span>}
            {contenderOnly.length > 0 && <span>{listJoin(contenderOnly.map((m) => m.id))}: added as a model to compare</span>}
          </div>
        </>
      ),
    });
  }

  // Scheduled price changes.
  for (const m of used) {
    const sp = m.scheduled_price;
    if (!sp || sp.effective_on < d.asOf.slice(0, 10)) continue;
    const fi = sp.input_price_per_m / m.input_price_per_m;
    const fo = sp.output_price_per_m / m.output_price_per_m;
    const factor = Math.abs(fi - fo) < 0.005 ? `price ×${fmtFactor(fi)}` : 'price change';
    const affected = byModel.get(m.id)?.baselineOf ?? [];
    const sched = d.scheduled.find((s) => s.model_id === m.id && s.effective_on === sp.effective_on);
    items.push({
      date: sp.effective_on, key: `price-${m.id}`,
      node: (
        <>
          <div className="line"><span className="model">{m.id}</span><span className="kind">{factor}</span></div>
          <div className="detail">
            input {fmtPrice(m.input_price_per_m)} → {fmtPrice(sp.input_price_per_m)}, output {fmtPrice(m.output_price_per_m)} → {fmtPrice(sp.output_price_per_m)} per 1M tokens{sp.price_source === 'illustrative' ? ' (illustrative)' : ''}
          </div>
          <div className="facts">
            {affected.length > 0 && <span>current model of {affectsText(affected)}</span>}
            {sched && <span>bill at today's volume <span className="num">{fmtMoney(d.currentMonthly)}</span> → <span className="num">{fmtMoney(sched.monthly_usd)}</span> a month</span>}
          </div>
        </>
      ),
    });
  }
  items.sort((a, b) => a.date.localeCompare(b.date));

  return (
    <section className="section" aria-labelledby="ahead-title">
      <div className="section-head">
        <h2 className="section-title" id="ahead-title">Coming up</h2>
        <span className="note">Retirements and price changes from the model feed, for the models you compare</span>
      </div>
      {items.length === 0 ? (
        <EmptyState>Nothing scheduled. No retirement or price change is known for the models you compare.</EmptyState>
      ) : (
        <ul className="watch-list">
          {items.map((it) => (
            <li key={it.key}>
              <span className="when">{fmtDate(it.date)}<br /><span className="in">in {plural(daysBetween(d.asOf, it.date), 'day')}</span></span>
              <div className="what">{it.node}</div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function fmtFactor(f: number): string {
  return Number.isInteger(Math.round(f * 100) / 100) ? String(Math.round(f)) : f.toFixed(2);
}

function affectsText(ws: Workload[]): React.ReactNode {
  if (ws.length > 4) return plural(ws.length, 'workload');
  return (
    <>
      {ws.map((w, i) => (
        <span key={w.id}>
          <Link className="mono" to={toWorkload(w.id)}>{w.id}</Link>
          {i < ws.length - 2 ? ', ' : i === ws.length - 2 ? ' and ' : ''}
        </span>
      ))}
    </>
  );
}

// ---------------------------------------------------------------- timeline

const KIND_WORD: Record<WatchEvent['kind'], string> = { released: 'released', repriced: 'repriced', retiring: 'retiring' };

function Timeline({ d }: { d: WatchData }) {
  const benchToWorkload = d.benchToWorkload;
  const N = new Map(d.notifications.map((n) => [n.id, n]));

  const rows: { at: string; key: string; node: React.ReactNode }[] = [];
  for (const e of d.events) {
    const { atSnapshotId, changes } = changesFor(d.snapshots, e.run_ids, e.detected_at);
    const workloadsRun = new Set(changes.map((c) => benchToWorkload.get(c.run.bench_id))).size;
    const sel = selectionFor(changes, benchToWorkload);
    const sent = e.notification_ids.map((id) => N.get(id)).filter((n): n is Notification => !!n);
    rows.push({
      at: e.detected_at, key: e.id,
      node: (
        <>
          <div className="line">
            <span className="kind">{KIND_WORD[e.kind]}</span>
            <span className="model">{listJoin(e.model_ids)}</span>
            {e.effective_on && <span className="subtle">effective <span className="num">{fmtDate(e.effective_on)}</span></span>}
          </div>
          <div className="detail">{e.detail}</div>
          <div className="facts">
            {e.runs_triggered > 0 ? (
              <>
                <span><span className="num">{plural(workloadsRun || e.runs_triggered, 'workload')}</span>, <span className="num">{fmtCount(e.cases_run)}</span> test cases run{e.cases_from_cache ? <>, <span className="num">{fmtCount(e.cases_from_cache)}</span> reused from earlier tests</> : null}, <span className="num">{fmtMoney(e.spend_usd)}</span> on your keys</span>
              </>
            ) : (
              <span>{e.watch_id ? 'Nothing was tested again: answers are about quality, and the Cost view applies the new price.' : 'No Watch rule existed yet; nothing ran.'}</span>
            )}
            {sent.length > 0 && <span>{sent.map(notificationText).join(' · ')}</span>}
          </div>
          {changes.length > 0 && (
            <div className="changed">
              <ChangeSummary changes={changes} />
              {atSnapshotId && <Link to={toMatrix({ at: atSnapshotId, sel })}>Open in Compare</Link>}
            </div>
          )}
        </>
      ),
    });
  }
  for (const diff of d.diffs) {
    const w = benchToWorkload.get(diff.to_bench_id) ?? d.workloads.find((x) => diff.to_bench_id.startsWith(`${x.id}-v`))?.id ?? '';
    rows.push({
      at: diff.created_at, key: `drift-${diff.from_bench_id}-${diff.to_bench_id}`,
      node: (
        <>
          <div className="line"><span className="kind">traffic changed</span><span className="model">{w}</span></div>
          <div className="detail">{plainWords(diff.reason)}</div>
          <div className="facts">
            {diff.strata_shift.filter((s) => Math.abs(s.share_after_pct - s.share_before_pct) >= 5).map((s) => (
              <span key={s.stratum}>{s.stratum} <span className="num">{s.share_before_pct}% → {s.share_after_pct}%</span> of traffic</span>
            ))}
            <span><span className="num">{fmtCount(diff.cases_added)}</span> test cases added, <span className="num">{fmtCount(diff.cases_removed)}</span> removed, <span className="num">{fmtCount(diff.cases_kept)}</span> kept</span>
          </div>
          <div className="changed"><Link to={toWorkload(w, { from: diff.from_bench_id, to: diff.to_bench_id })}>Open the version diff</Link></div>
        </>
      ),
    });
  }
  // Runs waiting for the testing budget (docs/12 §4): listed, never silently dropped.
  const C = new Map(d.contenders.map((c) => [c.id, c]));
  for (const h of d.budget?.held_runs ?? []) {
    const w = benchToWorkload.get(h.bench_id) ?? h.bench_id.replace(/-v\d+$/, '');
    rows.push({
      at: h.held_at, key: `held-${h.bench_id}-${h.contender_id}`,
      node: (
        <>
          <div className="line"><span className="kind">waiting for budget</span><span className="model">{C.get(h.contender_id)?.label ?? h.contender_id}</span></div>
          <div className="detail">
            <span className="mono">{w}</span> · estimate <span className="num">{fmtDollars(h.estimate_usd)}</span>. Waits until next month or until you raise the testing budget.
          </div>
          <div className="changed"><Link to={toSettings('budget')}>Budget settings</Link></div>
        </>
      ),
    });
  }
  rows.sort((a, b) => b.at.localeCompare(a.at));

  return (
    <section className="section" aria-labelledby="tl-title">
      <div className="section-head">
        <h2 className="section-title" id="tl-title">What happened</h2>
        <span className="note">Newest first</span>
      </div>
      {rows.length === 0 ? (
        <EmptyState>Nothing yet. Releases, price changes, retirements and changes in your traffic appear here.</EmptyState>
      ) : (
        <ul className="watch-list">
          {rows.map((r) => (
            <li key={r.key}>
              <span className="when">{fmtDate(r.at)}</span>
              <div className="what">{r.node}</div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function notificationText(n: Notification): string {
  return n.channel === 'slack' ? `posted to ${n.target}` : `PR comment on ${n.target}`;
}

/** "24 new results: 15 switch, 9 not enough evidence" and "2 results now switch". */
function ChangeSummary({ changes }: { changes: CellChange[] }) {
  const fresh = changes.filter((c) => c.before === null);
  const moved = changes.filter((c) => c.before !== null && c.before !== c.after);
  const same = changes.length - fresh.length - moved.length;
  const tally = (list: CellChange[]) => {
    const t: Partial<Record<Verdict, number>> = {};
    for (const c of list) t[c.after] = (t[c.after] ?? 0) + 1;
    return (['switch', 'not_enough_evidence', 'dont_switch'] as Verdict[]).filter((v) => t[v]).map((v) => ({ v, n: t[v]! }));
  };
  return (
    <>
      {fresh.length > 0 && (
        <span>
          <span className="num">{plural(fresh.length, 'new result')}</span>:{' '}
          {tally(fresh).map((x, i) => (
            <span key={x.v} style={{ whiteSpace: 'nowrap' }}>{i > 0 ? ', ' : ''}<span className="num">{x.n}</span> <VerdictLabel verdict={x.v} lower /></span>
          ))}
        </span>
      )}
      {tally(moved).map((x) => (
        <span key={x.v} style={{ whiteSpace: 'nowrap' }}><span className="num">{plural(x.n, 'result')}</span> now <VerdictLabel verdict={x.v} lower /></span>
      ))}
      {fresh.length === 0 && moved.length === 0 && <span className="subtle">{plural(same, 'result')} tested again, no answer changed</span>}
    </>
  );
}

/** Results to select on Compare: new or changed ones that now say switch, else every new or changed one. */
function selectionFor(changes: CellChange[], benchToWorkload: Map<string, string>): string[] {
  const relevant = changes.filter((c) => c.before !== c.after);
  const switches = relevant.filter((c) => c.after === 'switch');
  return (switches.length ? switches : relevant)
    .map((c) => {
      const w = benchToWorkload.get(c.run.bench_id);
      return w ? cellKey(w, c.run.contender_id) : null;
    })
    .filter((k): k is string => !!k);
}
