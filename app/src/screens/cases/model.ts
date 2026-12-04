import type { Bench, CalibrationFamily, Contender, EvalBudget, ReviewAssignment, Run, Snapshot, Source, Workload } from '@fixtures/types';
import type { CaseFilter, DataSource } from '../../data/DataSource';
import { build } from '../../lib/href';
import { retireTag, type RetireTag } from '../../lib/verdict';
import { plainInputFor } from '../../lib/plainInput';
import type { PlainInput } from '../../lib/plain';

export const FILTERS: { id: CaseFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'worse', label: 'Model worse' },
  { id: 'disagreements', label: 'Disagreements' },
  { id: 'failed_checks', label: 'Failed checks' },
];

export function asFilter(v: string | null): CaseFilter {
  return FILTERS.some((f) => f.id === v) ? (v as CaseFilter) : 'all';
}

const seg = (s: string) => encodeURIComponent(s);

/** One case (or the list, without `caseNo`) under a filter and a stratum. Globals are carried by `build`. */
export function casesHref(o: { workloadId: string; contenderId: string; caseNo?: string; filter?: CaseFilter; stratum?: string | null }): string {
  const tail = o.caseNo ? `/${seg(o.caseNo)}` : '';
  return build(`/cases/${seg(o.workloadId)}/${seg(o.contenderId)}${tail}`, {
    filter: o.filter && o.filter !== 'all' ? o.filter : undefined,
    stratum: o.stratum ?? undefined,
  });
}

export interface CellData {
  asOf: string;
  workload: Workload;
  workloads: Workload[];
  bench: Bench;
  baseline: Contender | undefined;
  contender: Contender | undefined;
  /** Contenders with a run on this bench, in column order, for the switcher. */
  columns: Contender[];
  run: Run | null;
  snapshot: Snapshot;
  /** Replay gaps that name this workload. Gaps citing workloads not in this matrix are ignored here. */
  gaps: Source['replay_gaps'];
  /** Human labels count on the screen only once the snapshot includes them. */
  labelsInEffect: number;
  /** A run of this cell held by the eval budget, if any. */
  held: EvalBudget['held_runs'][number] | null;
  /** Everything lib/plain.ts needs for this result. */
  sources: Source[];
  assignments: ReviewAssignment[];
  earlyStopOn: boolean;
  /** Reviews borrowed from similar workloads (docs/13 §5.1); null when the data source does not report them. */
  pooledReviews?: number | null;
  /** Retirement tag when this model is its row's recommended one. */
  tag: RetireTag | null;
}

/** The PlainInput for the result behind these cases (null without a model or current model). */
export function cellPlainInput(c: CellData): PlainInput | null {
  if (!c.contender || !c.baseline) return null;
  return plainInputFor({
    snapshot: c.snapshot, run: c.run, bench: c.bench, workload: c.workload, model: c.contender, current: c.baseline, asOf: c.asOf,
    tag: c.tag, assignments: c.assignments, earlyStop: c.earlyStopOn, sources: c.sources, held: c.held, pooledReviews: c.pooledReviews,
  });
}

/** A run stopped early has n below the bench size; what it saved is its cost × the cases it did not run / n. */
export function earlyStop(run: Pick<Run, 'n' | 'run_cost_usd'> | null, caseCount: number): { n: number; of: number; savedUsd: number } | null {
  if (!run || run.n >= caseCount || run.n <= 0) return null;
  return { n: run.n, of: caseCount, savedUsd: Math.round((run.run_cost_usd * (caseCount - run.n) / run.n) * 100) / 100 };
}

export async function loadCell(ds: DataSource, workloadId: string, contenderId: string): Promise<CellData> {
  const [overview, workloads, contenders, sources, snapshot, budget] = await Promise.all([
    ds.getOverview(), ds.getWorkloads(), ds.getContenders(), ds.getSources(), ds.getSnapshot(),
    // The budget only adds the held-run line; the cell reads without it.
    ds.getBudget().catch(() => null),
  ]);
  // Reviews left (an open assignment) shape the next step; the cell reads without them.
  const assignments = await ds.listAssignments().catch(() => []);
  const pooledReviews = await pooledFor(ds, workloadId);
  const workload = workloads.find((w) => w.id === workloadId);
  if (!workload) throw new Error(`No workload named ${workloadId} in this comparison. Open a result in Compare models.`);
  if (!workload.current_bench_id) throw new Error(`${workloadId} has no benchmark yet, so it has no results to open.`);
  const bench = await ds.getBench(workload.current_bench_id);
  const C = new Map(contenders.map((c) => [c.id, c]));
  const benchRuns = snapshot.runs.filter((r) => r.bench_id === bench.id);
  const onBench = new Set(benchRuns.map((r) => r.contender_id));
  const rk = snapshot.rankings.find((r) => r.workload_id === workload.id);
  const retiring = !!(workload.baseline_retires_on ?? rk?.baseline_retires_on);
  const rowTag = retiring && rk ? retireTag(benchRuns.find((r) => r.contender_id === rk.best_contender_id)?.verdict, benchRuns.map((r) => r.verdict)) : null;
  return {
    asOf: overview.as_of,
    workload,
    workloads,
    bench,
    baseline: C.get(bench.baseline_contender_id),
    contender: C.get(contenderId),
    columns: contenders.filter((c) => c.role === 'contender' && onBench.has(c.id)),
    run: snapshot.runs.find((r) => r.bench_id === bench.id && r.contender_id === contenderId) ?? null,
    snapshot,
    gaps: sources.flatMap((s) => s.replay_gaps).filter((g) => g.workload_ids.includes(workloadId)),
    labelsInEffect: snapshot.bench_states.find((b) => b.bench_id === bench.id)?.label_count ?? 0,
    held: budget?.held_runs.find((h) => h.bench_id === bench.id && h.contender_id === contenderId) ?? null,
    sources,
    assignments,
    earlyStopOn: !!budget?.early_stop,
    tag: rk?.best_contender_id === contenderId ? rowTag : null,
    pooledReviews,
  };
}

/** The optional pooled-review read (docs/13 §5.1). Absent from the data source until it supports it: then null. */
interface FamilySource { getCalibrationFamilies?: () => Promise<CalibrationFamily[]> }
export async function pooledFor(ds: DataSource, workloadId: string): Promise<number | null> {
  const f = (ds as unknown as FamilySource).getCalibrationFamilies;
  if (typeof f !== 'function') return null;
  const fams = await f.call(ds).catch(() => [] as CalibrationFamily[]);
  const row = fams.flatMap((x) => x.by_workload).find((b) => b.workload_id === workloadId);
  return row && row.pooled_reviews > 0 ? row.pooled_reviews : null;
}

/** `failed_checks` and `rule_failures` as `[id, count]`, largest first. */
export function failureList(r: Record<string, number>): [string, number][] {
  return Object.entries(r).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

const LAST = 'ms-last-cell';

export function rememberCell(workloadId: string, contenderId: string): void {
  try { sessionStorage.setItem(LAST, JSON.stringify({ w: workloadId, c: contenderId })); } catch { /* storage off */ }
}

export function lastCell(): { w: string; c: string } | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(LAST) ?? 'null') as unknown;
    if (v && typeof v === 'object' && typeof (v as { w: unknown }).w === 'string' && typeof (v as { c: unknown }).c === 'string') {
      return v as { w: string; c: string };
    }
  } catch { /* ignore */ }
  return null;
}
