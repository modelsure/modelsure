// Step 6: first results. A progress line per workload while the first run is "testing" (simulated in this build:
// the fixture's finished runs are revealed one workload at a time), then the Home status and each result in plain
// words with the numbers one step away.
import { useEffect, useMemo, useState } from 'react';
import type { Bench, Contender, Dashboard, ReviewAssignment, Run, Snapshot, Source, Workload } from '@fixtures/types';
import { useData } from '../../data/useData';
import { Button } from '../../components/Button';
import { ErrorLine } from '../../components/EmptyState';
import { SkeletonRows } from '../../components/SkeletonRows';
import { ProgressLine } from '../../components/ProgressLine';
import { PlainResult } from '../../components/PlainResult';
import { plainInputFor } from '../../lib/plainInput';
import { statusText } from '../../lib/plain';
import { fmtCount } from '../../lib/format';
import { errorText, type StepProps } from './types';
import css from './onboarding.module.css';

/** Simulated run time per workload, ms. */
const PER_WORKLOAD_MS = 1600;
const TICK_MS = 200;

export function ResultsStep({ o, go }: StepProps) {
  const data = useData(async (ds): Promise<Loaded> => {
    const [snapshot, workloads, contenders, sources, assignments, dashboard] = await Promise.all([
      ds.getSnapshot(), ds.getWorkloads(), ds.getContenders(), ds.getSources(), ds.listAssignments(), ds.getDashboard(),
    ]);
    const ids = o.workloads_found.map((f) => workloads.find((w) => w.id === f.workload_id)?.current_bench_id).filter((x): x is string => !!x);
    const benches = await Promise.all(ids.map((id) => ds.getBench(id)));
    return { snapshot, workloads, contenders, sources, assignments, dashboard, benches };
  }, []);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const n = o.workloads_found.length;
  const finished = elapsed >= n * PER_WORKLOAD_MS;

  useEffect(() => {
    if (data.status !== 'success' || finished) return;
    const t = setInterval(() => setElapsed((e) => e + TICK_MS), TICK_MS);
    return () => clearInterval(t);
  }, [data.status, finished]);

  const groups = useMemo(() => {
    if (!data.data) return [];
    const { snapshot, workloads, benches } = data.data;
    const wanted = new Set(o.first_run.run_ids);
    const chosen = new Set(o.chosen_model_ids);
    return o.workloads_found.map((f) => {
      const w = workloads.find((x) => x.id === f.workload_id);
      const bench = benches.find((b) => b.workload_id === f.workload_id);
      const runs = snapshot.runs.filter((r) => r.bench_id === bench?.id && (wanted.size ? wanted.has(r.id) : chosen.has(r.contender_id)));
      return { f, w, bench, runs, total: runs.reduce((s, r) => s + r.n, 0) };
    });
  }, [data.data, o]);

  const next = async () => {
    setBusy(true);
    try {
      await go('done');
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <>
      <h1 className={css.h1}>First results</h1>
      <p className={css.lede}>
        {finished
          ? 'Each model was tested on the same requests as your current model. Here is where each workload stands.'
          : 'Each model is being tested on the same requests as your current model. Finished workloads show here as they finish.'}
      </p>
      {data.status === 'loading' && <div className={css.body}><SkeletonRows rows={4} /></div>}
      {data.status === 'error' && <div className={css.body}><ErrorLine>{data.error?.message}</ErrorLine></div>}
      {data.data && groups.map((g, i) => {
        const doneAt = (i + 1) * PER_WORKLOAD_MS;
        const isDone = elapsed >= doneAt;
        const done = Math.min(g.total, Math.round((Math.max(0, elapsed - i * PER_WORKLOAD_MS) / PER_WORKLOAD_MS) * g.total));
        return (
          <section key={g.f.workload_id} className={css.workload} aria-labelledby={`r-${g.f.workload_id}`}>
            <h2 className={css.workloadName} id={`r-${g.f.workload_id}`}>{g.f.workload_id}</h2>
            {!isDone ? (
              <div className={css.testing}>
                <span>Testing: {fmtCount(done)} of {fmtCount(g.total)} test cases</span>
                <ProgressLine done={done} total={g.total} label={`Testing ${g.f.workload_id}`} />
              </div>
            ) : (
              <WorkloadResults g={g} data={data.data!} />
            )}
          </section>
        );
      })}
      {error && <p className={css.error} role="alert">{error}</p>}
      <div className={css.footer}>
        <Button variant="primary" size={40} onClick={next} disabled={busy || data.status !== 'success'}>Open your dashboard</Button>
        {!finished && data.status === 'success' && <span className={css.footerNote}>You can open it now; testing carries on.</span>}
      </div>
    </>
  );
}

interface Loaded {
  snapshot: Snapshot; workloads: Workload[]; contenders: Contender[]; sources: Source[];
  assignments: ReviewAssignment[]; dashboard: Dashboard | null; benches: Bench[];
}

function WorkloadResults({ g, data }: {
  g: { f: { workload_id: string }; w: Workload | undefined; bench: Bench | undefined; runs: Run[] };
  data: Loaded;
}) {
  const C = new Map(data.contenders.map((c) => [c.id, c]));
  const names = (id: string) => C.get(id)?.label ?? id;
  const status = data.dashboard?.workloads.find((s) => s.workload_id === g.f.workload_id);
  const t = status ? statusText(status, names) : null;
  const current = g.w ? C.get(g.w.baseline_contender_id) : undefined;
  return (
    <>
      {t && <p className={css.statusHead}>{t.headline}</p>}
      {t && <p className={css.statusSentence}>{t.sentence}</p>}
      <div className={css.results}>
        {g.w && g.bench && current && g.runs.map((r) => {
          const model = C.get(r.contender_id);
          if (!model) return null;
          return (
            <div key={r.id} className={css.result}>
              <p className={css.resultModel}>{model.label}</p>
              <PlainResult variant="summary" input={plainInputFor({
                snapshot: data.snapshot, run: r, bench: g.bench!, workload: g.w!, model, current, asOf: data.snapshot.as_of,
                assignments: data.assignments, sources: data.sources, earlyStop: r.n < g.bench!.case_count,
              })} />
            </div>
          );
        })}
      </div>
    </>
  );
}
