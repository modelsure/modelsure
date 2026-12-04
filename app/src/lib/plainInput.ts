// Builds a PlainInput from what a screen already loaded, so every surface feeds lib/plain.ts the same facts.
import type { Bench, Contender, ISODate, ReviewAssignment, Run, Snapshot, Source, Workload } from '@fixtures/types';
import type { PlainInput } from './plain';

export interface PlainInputArgs {
  snapshot: Snapshot; run: Run | null; bench: Bench; workload: Workload; model: Contender; current: Contender; asOf: ISODate;
  tag?: PlainInput['tag']; assignments?: ReviewAssignment[] | null; earlyStop?: boolean; sources?: Source[] | null;
  held?: PlainInput['held']; error?: string | null; running?: PlainInput['running'];
  /** Leave the workload's gaps out (the Compare row header already says them). */
  withGaps?: boolean;
  /** Reviews borrowed from similar workloads (docs/13 §5.1), when the data source reports them. */
  pooledReviews?: number | null;
}

/** Reviews still to do on a benchmark × model: an open assignment's remaining cases, else the review target not yet met. */
export function reviewsLeftFor(bench: Bench, modelId: string, labelCount: number, assignments?: ReviewAssignment[] | null): number | null {
  const a = assignments?.find((x) => x.status === 'open' && x.bench_id === bench.id && x.contender_id === modelId);
  if (a) {
    const left = a.case_ids.length - a.done;
    if (left > 0) return left;
  }
  const left = (bench.label_target ?? 0) - labelCount;
  return left > 0 ? left : null;
}

export function plainInputFor(a: PlainInputArgs): PlainInput {
  const state = a.snapshot.bench_states.find((s) => s.bench_id === a.bench.id);
  const labelCount = state?.label_count ?? a.bench.labels.length;
  const bw = a.snapshot.cost_projection.by_workload.find((b) => b.workload_id === a.workload.id);
  const modelUsd = bw?.per_contender_monthly_usd[a.model.id];
  const gaps = a.withGaps === false ? [] : (a.sources ?? [])
    .flatMap((s) => s.replay_gaps)
    .filter((g) => g.workload_ids.includes(a.workload.id))
    .map((g) => ({ affected_pct: g.affected_pct, issue: g.issue }));
  return {
    run: a.run, bench: a.bench, workload: a.workload, model: a.model, current: a.current, asOf: a.asOf,
    monthly: bw && modelUsd !== undefined ? { now_usd: bw.baseline_monthly_usd, model_usd: modelUsd } : null,
    tag: a.tag ?? null,
    reviewsLeft: reviewsLeftFor(a.bench, a.model.id, labelCount, a.assignments),
    held: a.held ?? null, error: a.error ?? null, running: a.running ?? null,
    earlyStop: a.earlyStop ?? false, gaps,
    levelPct: a.snapshot.fdr.ci_level, comparisons: a.snapshot.fdr.cells, q: a.snapshot.fdr.q,
    reviews: { count: labelCount, judge_agreement_pct: state?.calibration.judge_human_agreement_pct ?? null, pooled: a.pooledReviews ?? null },
  };
}
