import type { Bench, Contender, Dashboard, EvalBudget, ReviewAssignment, Run, SignOff, Snapshot, Source, Workload } from '@fixtures/types';
import type { DataSource } from '../../data/DataSource';
import { retireTag, type RetireTag } from '../../lib/verdict';

export interface MatrixData {
  asOf: string;
  snapshots: { id: string; label: string; as_of: string }[];
  snapshot: Snapshot;
  /** Every bench the snapshot refers to (from Scenario.benches via getBench). */
  benches: Bench[];
  workloads: Workload[];
  contenders: Contender[];
  sources: Source[];
  /** Recorded decisions, newest first; [] when the audit store did not answer (the matrix still shows). */
  signOffs: SignOff[];
  /** The eval budget: held runs and early stopping; null when it did not load. */
  budget: EvalBudget | null;
  /** Open review assignments, for "Review {k} cases to get an answer"; [] when they did not load. */
  assignments: ReviewAssignment[];
  /** Home statuses, for the row's one-sentence status; null before first results or when it did not load. */
  dashboard: Dashboard | null;
}

export async function loadMatrix(ds: DataSource, at: string | undefined): Promise<MatrixData> {
  const [overview, snapshot, workloads, contenders, sources] = await Promise.all([
    ds.getOverview(), ds.getSnapshot(at), ds.getWorkloads(), ds.getContenders(), ds.getSources(),
  ]);
  const ids = new Set([...snapshot.bench_states.map((b) => b.bench_id), ...snapshot.runs.map((r) => r.bench_id)]);
  const [benches, signOffs, budget, assignments, dashboard] = await Promise.all([
    Promise.all([...ids].map((id) => ds.getBench(id))),
    ds.listSignOffs().catch(() => [] as SignOff[]),
    ds.getBudget().catch(() => null),
    ds.listAssignments().catch(() => [] as ReviewAssignment[]),
    typeof ds.getDashboard === 'function' ? ds.getDashboard().catch(() => null) : Promise.resolve(null),
  ]);
  return { asOf: overview.as_of, snapshots: overview.snapshots, snapshot, benches, workloads, contenders, sources, signOffs, budget, assignments, dashboard };
}

/** Runs held by the budget, keyed by cellKey-like `${benchId}|${contenderId}`. */
export function heldRuns(budget: EvalBudget | null): Map<string, EvalBudget['held_runs'][number]> {
  return new Map((budget?.held_runs ?? []).map((h) => [`${h.bench_id}|${h.contender_id}`, h]));
}

export interface MatrixRow {
  workload: Workload;
  bench: Bench;
  runs: Map<string, Run>;
  /** Recommended contender and its tag, set only while the row's baseline is set to retire. */
  recommended: { id: string; tag: RetireTag } | null;
  baseline: Contender | undefined;
  /** Replay gaps on this workload's source, as numbers into MatrixModel.gaps. */
  gaps: GapNote[];
}

export interface GapNote { n: number; issue: string; affected_pct: number; workloadIds: string[] }

export interface MatrixModel {
  rows: MatrixRow[];
  columns: Contender[];
  /** Set when every row shares one baseline; otherwise each row names its own. */
  sharedBaseline: Contender | null;
  runs: Run[];
  margins: number[];
  /** What was not tested: every replay gap touching a row, numbered for notes under the grid. */
  gaps: GapNote[];
  /** Retirement dates → the retiring current model and its workload ids, nearest first. */
  retirements: { date: string; model: string | null; workloadIds: string[] }[];
}

/** Rows = workloads with a bench in the snapshot, largest share of spend first; columns = contenders with runs. */
export function buildMatrix(d: MatrixData): MatrixModel {
  const { snapshot, benches, workloads, contenders, sources } = d;
  const C = new Map(contenders.map((c) => [c.id, c]));
  const benchById = new Map(benches.map((b) => [b.id, b]));
  const ranking = new Map(snapshot.rankings.map((r) => [r.workload_id, r]));

  const runsByWorkload = new Map<string, Map<string, Run>>();
  const benchByWorkload = new Map<string, Bench>();
  for (const r of snapshot.runs) {
    const b = benchById.get(r.bench_id);
    if (!b) continue;
    benchByWorkload.set(b.workload_id, b);
    let m = runsByWorkload.get(b.workload_id);
    if (!m) { m = new Map(); runsByWorkload.set(b.workload_id, m); }
    m.set(r.contender_id, r);
  }
  for (const b of benches) if (!benchByWorkload.has(b.workload_id)) benchByWorkload.set(b.workload_id, b);

  // A contender whose runs the budget held still gets its column: the cells say so instead of disappearing.
  const withRuns = new Set([...snapshot.runs.map((r) => r.contender_id), ...(d.budget?.held_runs ?? []).filter((h) => benchById.has(h.bench_id)).map((h) => h.contender_id)]);
  const columns = contenders.filter((c) => c.role === 'contender' && withRuns.has(c.id));

  const shown = new Set(workloads.filter((w) => benchByWorkload.has(w.id)).map((w) => w.id));
  const gaps: GapNote[] = [];
  for (const src of sources) for (const g of src.replay_gaps) {
    const ids = g.workload_ids.filter((id) => shown.has(id));
    if (ids.length) gaps.push({ n: gaps.length + 1, issue: g.issue, affected_pct: g.affected_pct, workloadIds: ids });
  }

  const rows: MatrixRow[] = workloads
    .filter((w) => benchByWorkload.has(w.id))
    .sort((a, b) => b.share_of_spend_pct - a.share_of_spend_pct || a.id.localeCompare(b.id))
    .map((w) => {
      const rk = ranking.get(w.id);
      const retiring = !!(w.baseline_retires_on ?? rk?.baseline_retires_on);
      const runs = runsByWorkload.get(w.id) ?? new Map<string, Run>();
      const tag = retiring && rk ? retireTag(runs.get(rk.best_contender_id)?.verdict, [...runs.values()].map((r) => r.verdict)) : null;
      return {
        workload: w,
        bench: benchByWorkload.get(w.id)!,
        runs,
        recommended: rk && tag ? { id: rk.best_contender_id, tag } : null,
        baseline: C.get(benchByWorkload.get(w.id)!.baseline_contender_id) ?? C.get(w.baseline_contender_id),
        gaps: gaps.filter((g) => g.workloadIds.includes(w.id)),
      };
    });

  const baselines = new Set(rows.map((r) => r.baseline?.id));
  const sharedBaseline = baselines.size === 1 ? rows[0]?.baseline ?? null : null;

  const byDate = new Map<string, { models: Set<string>; ids: string[] }>();
  for (const r of rows) {
    const date = r.workload.baseline_retires_on;
    if (!date) continue;
    const e = byDate.get(date) ?? { models: new Set<string>(), ids: [] };
    if (r.baseline) e.models.add(r.baseline.label);
    e.ids.push(r.workload.id);
    byDate.set(date, e);
  }
  const retirements = [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, e]) => ({ date, model: e.models.size === 1 ? [...e.models][0]! : null, workloadIds: e.ids }));

  return {
    rows, columns, sharedBaseline, runs: snapshot.runs,
    margins: [...new Set(rows.map((r) => r.bench.margin_pts))],
    gaps,
    retirements,
  };
}

export function verdictCounts(runs: Run[]): Record<Run['verdict'], number> {
  const out = { switch: 0, dont_switch: 0, not_enough_evidence: 0 };
  for (const r of runs) out[r.verdict] += 1;
  return out;
}

export function priceText(c: Contender): string {
  if (c.price_known === false) return 'price unknown';
  return `$${c.input_price_per_m.toFixed(2)} / $${c.output_price_per_m.toFixed(2)} per 1M`;
}
