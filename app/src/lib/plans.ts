import type { CostProjection, Snapshot, Workload } from '@fixtures/types';

export type Plan = CostProjection['plans'][number];

export interface Assignment {
  workloadId: string;
  /** Contender the plan puts this workload on; the baseline when it stays. */
  contenderId: string;
  moved: boolean;
  monthlyUsd: number;
}

/** One row per workload: where the plan puts it and what it costs a month, read from by_workload. */
export function planAssignments(plan: Plan, snapshot: Snapshot, workloads: Workload[]): Assignment[] {
  const moved = new Set(plan.workloads_moved);
  const byW = new Map(snapshot.cost_projection.by_workload.map((b) => [b.workload_id, b]));
  return workloads.map((w) => {
    const bw = byW.get(w.id);
    const target = plan.contender_id ?? bw?.recommended_contender_id ?? null;
    const isMoved = moved.has(w.id) && target !== null;
    const cost = isMoved && target ? bw?.per_contender_monthly_usd[target] : undefined;
    return {
      workloadId: w.id,
      contenderId: isMoved && target ? target : w.baseline_contender_id,
      moved: isMoved && cost !== undefined,
      monthlyUsd: cost ?? bw?.baseline_monthly_usd ?? w.monthly_cost_usd,
    };
  });
}

/** Projected monthly bill and its range: monthly = today − savings, range from the savings range. */
export function planBill(plan: Plan, currentMonthlyUsd: number): { usd: number; low: number; high: number; changeUsd: number; changeLow: number; changeHigh: number; changePct: number } {
  return {
    usd: plan.monthly_usd,
    low: currentMonthlyUsd - plan.savings_high_usd,
    high: currentMonthlyUsd - plan.savings_low_usd,
    changeUsd: -plan.savings_usd,
    changeLow: -plan.savings_high_usd,
    changeHigh: -plan.savings_low_usd,
    changePct: currentMonthlyUsd ? (-plan.savings_usd / currentMonthlyUsd) * 100 : 0,
  };
}

/** The plan that puts every workload on one contender, used for the Verdicts column foot. */
export function planForContender(snapshot: Snapshot, contenderId: string): Plan | undefined {
  return snapshot.cost_projection.plans.find((p) => p.contender_id === contenderId);
}

/**
 * A plan's name from its kind, never the fixture label (docs/12 §4): `Cheapest proven switch per workload`, or
 * `What if: everything on {model}` with `({k} of {N} workloads can't switch)` as its note.
 */
export function planName(plan: Plan, names: (contenderId: string) => string, totalWorkloads: number): { name: string; note: string | null } {
  if (plan.kind === 'cheapest_safe') return { name: 'Cheapest proven switch per workload', note: null };
  if (plan.kind === 'what_if' && plan.contender_id) {
    const k = plan.workloads_not_switch ?? 0;
    return { name: `What if: everything on ${names(plan.contender_id)}`, note: k ? `(${k} of ${totalWorkloads} workloads can't switch)` : null };
  }
  return { name: plan.label, note: null };
}
