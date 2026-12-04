import type { Run, Snapshot, Verdict } from '@fixtures/types';

export function runKey(benchId: string, contenderId: string): string {
  return `${benchId}|${contenderId}`;
}

export function indexRuns(runs: Run[]): Map<string, Run> {
  return new Map(runs.map((r) => [runKey(r.bench_id, r.contender_id), r]));
}

/**
 * The snapshot an event's run produced: the earliest snapshot at or after `since` that contains the run
 * (else the latest that does), and the snapshot before it.
 */
export function locateRun(snapshots: Snapshot[], runId: string, since?: string): { snapshot: Snapshot; run: Run; previous: Snapshot | null } | null {
  let hit: { snapshot: Snapshot; run: Run; previous: Snapshot | null } | null = null;
  for (let i = 0; i < snapshots.length; i++) {
    const s = snapshots[i]!;
    const run = s.runs.find((r) => r.id === runId);
    if (!run) continue;
    hit = { snapshot: s, run, previous: i > 0 ? snapshots[i - 1]! : null };
    if (!since || s.as_of >= since) return hit;
  }
  return hit;
}

export interface CellChange {
  run: Run;
  /** Verdict in the previous snapshot; null when the cell is new (a new contender column). */
  before: Verdict | null;
  after: Verdict;
}

/** For a set of run ids (a Watch event), how each cell compares with the snapshot before. */
export function changesFor(snapshots: Snapshot[], runIds: string[], since?: string): { atSnapshotId: string | null; changes: CellChange[] } {
  const changes: CellChange[] = [];
  let at: string | null = null;
  for (const id of runIds) {
    const hit = locateRun(snapshots, id, since);
    if (!hit) continue;
    at = hit.snapshot.id;
    const prev = hit.previous?.runs.find((r) => r.bench_id === hit.run.bench_id && r.contender_id === hit.run.contender_id);
    changes.push({ run: hit.run, before: prev ? prev.verdict : null, after: hit.run.verdict });
  }
  return { atSnapshotId: at, changes };
}

/** Cells whose verdict differs between two snapshots, keyed by bench|contender. */
export function changedBetween(prev: Snapshot, next: Snapshot): Set<string> {
  const p = indexRuns(prev.runs);
  const out = new Set<string>();
  for (const r of next.runs) {
    const before = p.get(runKey(r.bench_id, r.contender_id));
    if (!before || before.verdict !== r.verdict) out.add(runKey(r.bench_id, r.contender_id));
  }
  return out;
}
