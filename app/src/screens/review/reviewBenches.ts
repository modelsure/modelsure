import type { DataSource } from '../../data/DataSource';

export interface BenchChoice { id: string; workloadId: string; note: string }

/** Benchmarks worth opening on Agreement and Corrections: current ones, plus any bench with an assignment. */
export async function reviewBenches(ds: DataSource, has: (benchId: string) => Promise<boolean>): Promise<BenchChoice[]> {
  const [workloads, assignments] = await Promise.all([ds.getWorkloads(), ds.listAssignments()]);
  const ids = [...new Set([...assignments.map((a) => a.bench_id), ...workloads.map((w) => w.current_bench_id)])];
  const marks = await Promise.all(ids.map(has));
  const W = new Map(workloads.map((w) => [w.current_bench_id, w.id]));
  return ids.map((id, i) => ({ id, workloadId: W.get(id) ?? id.replace(/-v\d+$/, ''), note: marks[i] ? '' : 'none yet' }))
    .sort((a, b) => Number(!!a.note) - Number(!!b.note) || a.id.localeCompare(b.id));
}
