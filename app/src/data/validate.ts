// Reference check over one loaded scenario. Runs once per scenario load; throws listing every broken id,
// so a fixture defect is reported to the fixture owner instead of being patched in app code.
import type { Model, Scenario } from '@fixtures/types';

export class FixtureError extends Error {
  readonly problems: string[];
  constructor(scenarioId: string, problems: string[]) {
    super(`Fixture ${scenarioId} has ${problems.length} broken reference${problems.length === 1 ? '' : 's'}:\n${problems.join('\n')}`);
    this.name = 'FixtureError';
    this.problems = problems;
  }
}

export function findProblems(s: Scenario, models: Model[]): string[] {
  const out = new Set<string>();
  const bad = (where: string, id: string) => out.add(`${where}: ${id}`);
  const B = new Set(s.benches.map((b) => b.id));
  const C = new Set(s.contenders.map((c) => c.id));
  const W = new Set(s.workloads.map((w) => w.id));
  const S = new Set(s.sources.map((x) => x.id));
  const M = new Set(models.map((m) => m.id));
  const runIds = new Set<string>();
  const snapIds = new Set<string>();

  for (const c of s.contenders) if (!M.has(c.model_id)) bad(`contender ${c.id} model_id`, c.model_id);
  for (const w of s.workloads) {
    if (!C.has(w.baseline_contender_id)) bad(`workload ${w.id} baseline_contender_id`, w.baseline_contender_id);
    if (!B.has(w.current_bench_id)) bad(`workload ${w.id} current_bench_id`, w.current_bench_id);
    if (!S.has(w.source_id)) bad(`workload ${w.id} source_id`, w.source_id);
  }
  for (const b of s.benches) {
    if (!W.has(b.workload_id)) bad(`bench ${b.id} workload_id`, b.workload_id);
    if (!C.has(b.baseline_contender_id)) bad(`bench ${b.id} baseline_contender_id`, b.baseline_contender_id);
  }

  for (const snap of s.snapshots) {
    if (snapIds.has(snap.id)) bad('duplicate snapshot id', snap.id);
    snapIds.add(snap.id);
    const where = `snapshot ${snap.id}`;
    for (const r of snap.runs) {
      runIds.add(r.id);
      if (!B.has(r.bench_id)) bad(`${where} run ${r.id} bench_id`, r.bench_id);
      if (!C.has(r.contender_id)) bad(`${where} run ${r.id} contender_id`, r.contender_id);
    }
    for (const b of snap.bench_states) if (!B.has(b.bench_id)) bad(`${where} bench_states`, b.bench_id);
    for (const rk of snap.rankings) {
      if (!W.has(rk.workload_id)) bad(`${where} ranking workload_id`, rk.workload_id);
      if (!C.has(rk.best_contender_id)) bad(`${where} ranking ${rk.workload_id} best_contender_id`, rk.best_contender_id);
      for (const x of rk.ranked) if (!C.has(x.contender_id)) bad(`${where} ranking ${rk.workload_id} ranked`, x.contender_id);
    }
    const cp = snap.cost_projection;
    for (const p of cp.plans) {
      if (p.contender_id && !C.has(p.contender_id)) bad(`${where} plan ${p.id} contender_id`, p.contender_id);
      for (const w of p.workloads_moved) if (!W.has(w)) bad(`${where} plan ${p.id} workloads_moved`, w);
    }
    for (const bw of cp.by_workload) {
      if (!W.has(bw.workload_id)) bad(`${where} by_workload`, bw.workload_id);
      for (const c of Object.keys(bw.per_contender_monthly_usd)) if (!C.has(c)) bad(`${where} by_workload ${bw.workload_id}`, c);
      if (bw.recommended_contender_id && !C.has(bw.recommended_contender_id)) bad(`${where} by_workload ${bw.workload_id} recommended`, bw.recommended_contender_id);
    }
    for (const x of cp.scheduled) if (!M.has(x.model_id)) bad(`${where} scheduled model_id`, x.model_id);
  }

  for (const c of s.cases) {
    if (!B.has(c.bench_id)) bad(`case ${c.id} bench_id`, c.bench_id);
    for (const k of Object.keys(c.contenders)) if (!C.has(k)) bad(`case ${c.id} contender`, k);
  }
  const N = new Set(s.notifications.map((n) => n.id));
  const E = new Set(s.watch_events.map((e) => e.id));
  const WA = new Set(s.watches.map((w) => w.id));
  for (const e of s.watch_events) {
    for (const r of e.run_ids) if (!runIds.has(r)) bad(`watch_event ${e.id} run_ids`, r);
    for (const m of e.model_ids) if (!M.has(m)) bad(`watch_event ${e.id} model_ids`, m);
    for (const n of e.notification_ids) if (!N.has(n)) bad(`watch_event ${e.id} notification_ids`, n);
    if (e.watch_id && !WA.has(e.watch_id)) bad(`watch_event ${e.id} watch_id`, e.watch_id);
  }
  for (const n of s.notifications) if (n.watch_event_id && !E.has(n.watch_event_id)) bad(`notification ${n.id} watch_event_id`, n.watch_event_id);
  for (const w of s.watches) for (const b of w.scope_bench_ids) if (!B.has(b)) bad(`watch ${w.id} scope_bench_ids`, b);
  for (const d of s.bench_diffs) {
    if (!B.has(d.from_bench_id)) bad('bench_diff from_bench_id', d.from_bench_id);
    if (!B.has(d.to_bench_id)) bad('bench_diff to_bench_id', d.to_bench_id);
  }

  // v2 (spec §4.1). Every field is optional; each is checked only when present.
  for (const w of s.workloads) if (RESERVED_WORKLOAD_IDS.has(w.id)) bad('workload id is reserved for a Sources route', w.id);
  const handles = new Set((s.members ?? []).map((m) => m.handle));
  for (const m of s.members ?? []) for (const w of m.workload_ids ?? []) if (!W.has(w)) bad(`member ${m.handle} workload_ids`, w);
  for (const w of s.capture?.workloads ?? []) if (!W.has(w.workload_id)) bad('capture workloads', w.workload_id);
  for (const w of s.budget?.workloads ?? []) if (!W.has(w.workload_id)) bad('budget workloads', w.workload_id);
  for (const h of s.budget?.held_runs ?? []) {
    if (!B.has(h.bench_id)) bad('budget held_runs bench_id', h.bench_id);
    if (!C.has(h.contender_id)) bad('budget held_runs contender_id', h.contender_id);
  }
  if (s.live) {
    for (const w of s.live.workloads) {
      if (!W.has(w.workload_id)) bad('live workloads', w.workload_id);
      if (!B.has(w.freshness.bench_id)) bad(`live ${w.workload_id} freshness bench_id`, w.freshness.bench_id);
    }
    for (const b of s.live.next_run?.bench_ids ?? []) if (!B.has(b)) bad('live next_run bench_ids', b);
  }
  for (const r of s.rubrics ?? []) if (!W.has(r.workload_id)) bad('rubric workload_id', r.workload_id);
  for (const a of s.review_assignments ?? []) {
    if (!B.has(a.bench_id)) bad(`assignment ${a.id} bench_id`, a.bench_id);
    if (!C.has(a.contender_id)) bad(`assignment ${a.id} contender_id`, a.contender_id);
    if (s.members && !handles.has(a.reviewer)) bad(`assignment ${a.id} reviewer`, a.reviewer);
  }
  for (const a of s.agreement ?? []) if (!B.has(a.bench_id)) bad('agreement bench_id', a.bench_id);
  for (const c of s.curation ?? []) if (!B.has(c.bench_id)) bad(`curation ${c.id} bench_id`, c.bench_id);
  for (const so of s.sign_offs ?? []) {
    if (!snapIds.has(so.snapshot_id)) bad(`sign_off ${so.id} snapshot_id`, so.snapshot_id);
    for (const m of so.moves) {
      if (!W.has(m.workload_id)) bad(`sign_off ${so.id} workload_id`, m.workload_id);
      if (!C.has(m.to_contender_id)) bad(`sign_off ${so.id} to_contender_id`, m.to_contender_id);
      if (!C.has(m.from_contender_id)) bad(`sign_off ${so.id} from_contender_id`, m.from_contender_id);
      if (m.run_id && !runIds.has(m.run_id)) bad(`sign_off ${so.id} run_id`, m.run_id);
    }
  }
  return [...out];
}

/** Workload ids the generator must not emit: they are Sources routes (spec §3.1). */
export const RESERVED_WORKLOAD_IDS = new Set(['live', 'capture', 'connect']);

/**
 * Non-fatal: references a screen can ignore safely (a shared source naming workloads that are not in this
 * scenario). Listed for the fixture owner; they do not stop the scenario from loading.
 */
export function findWarnings(s: Scenario): string[] {
  const W = new Set(s.workloads.map((w) => w.id));
  const out = new Set<string>();
  for (const src of s.sources) for (const g of src.replay_gaps) for (const w of g.workload_ids) {
    if (!W.has(w)) out.add(`source ${src.id} replay_gaps: ${w}`);
  }
  // v2: references a screen shows as text if they do not resolve.
  if (s.members) {
    const handles = new Set(s.members.map((m) => m.handle));
    for (const b of s.benches) for (const l of b.labels) if (l.reviewer && !handles.has(l.reviewer)) out.add(`bench ${b.id} label reviewer: ${l.reviewer}`);
    for (const so of s.sign_offs ?? []) if (!handles.has(so.approver)) out.add(`sign_off ${so.id} approver: ${so.approver}`);
  }
  const B = new Set(s.benches.map((b) => b.id));
  for (const w of s.live?.workloads ?? []) {
    const p = w.freshness.proposed_bench_id;
    if (p && !B.has(p)) out.add(`live ${w.workload_id} proposed_bench_id: ${p}`);
  }
  return [...out];
}

export function validateScenario(s: Scenario, models: Model[]): void {
  const problems = findProblems(s, models);
  if (problems.length) throw new FixtureError(s.id, problems);
}
