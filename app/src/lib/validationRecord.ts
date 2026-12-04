// "Model Change Validation Record" (docs/13 §5.2), built in the browser from what the app already loaded. One JSON
// bundle: named parts, each hashed with SHA-256 (Web Crypto), and a manifest of those hashes. Factual evidence the
// customer's risk team owns; it never claims to certify anything.
import type { Bench, Contender, SignOff, Snapshot, Workload } from '@fixtures/types';
import { runCostPct } from './format';
import { sha256Hex } from './signoff';

export const RECORD_TITLE = 'Model Change Validation Record';

export interface ValidationRecordInput {
  signOff: SignOff;
  snapshot: Snapshot | null;
  benches: Bench[];
  workloads: Workload[];
  contenders: Contender[];
  /** The config change text, when the screen has it. */
  configChange?: string | null;
  generatedAt: string;
}

export interface ValidationRecord {
  title: string;
  generated_at: string;
  decision_id: string;
  parts: Record<string, unknown>;
  manifest: { algorithm: 'SHA-256'; parts: { name: string; sha256: string }[]; bundle_sha256: string };
}

/** Stable JSON: keys in insertion order, two-space indent. Hashes are over exactly this text. */
const json = (v: unknown) => JSON.stringify(v, null, 2);

export function recordParts(i: ValidationRecordInput): Record<string, unknown> {
  const { signOff: so, snapshot, benches, workloads, contenders } = i;
  const C = new Map(contenders.map((c) => [c.id, c]));
  const W = new Map(workloads.map((w) => [w.id, w]));
  const runs = new Map((snapshot?.runs ?? []).map((r) => [r.id, r]));
  const benchOf = (workloadId: string, runId: string) => {
    const r = runs.get(runId);
    return benches.find((b) => (r ? b.id === r.bench_id : b.workload_id === workloadId && b.id === W.get(workloadId)?.current_bench_id));
  };

  const benchmark = so.moves.map((m) => {
    const b = benchOf(m.workload_id, m.run_id);
    return b ? {
      workload_id: m.workload_id, benchmark_id: b.id, version: b.version, test_cases: b.case_count,
      traffic_types: b.strata.map((s) => ({ type: s.id, share_of_traffic_pct: s.share_of_traffic_pct, test_cases: s.cases })), allowed_drop_points: b.margin_pts,
    } : { workload_id: m.workload_id, benchmark_id: null };
  });

  const comparison = so.moves.map((m) => {
    const r = runs.get(m.run_id);
    const w = W.get(m.workload_id);
    return {
      workload_id: m.workload_id,
      from_model: C.get(m.from_contender_id)?.model_id ?? m.from_contender_id,
      to_model: C.get(m.to_contender_id)?.model_id ?? m.to_contender_id,
      answer: m.verdict, closest_option: m.least_bad,
      ...(r ? {
        test_cases: r.n, quality_points: r.quality_diff_pts, likely_range: [r.ci_low, r.ci_high], range_level: r.ci_level,
        cost_change_pct: runCostPct(r),
        ...(r.latency ? { speed: { ...r.latency, speed_limit_first_word_ms: w?.latency_slo_ttft_ms ?? null, speed_limit_whole_ms: w?.latency_slo_total_ms ?? null } } : {}),
        ...(r.quota_check ? { rate_limit_check: r.quota_check } : {}),
        ...(r.token_ratio_vs_baseline != null ? { token_ratio_vs_current: r.token_ratio_vs_baseline } : {}),
      } : { result: 'not in the loaded results' }),
    };
  });

  const review = so.moves.map((m) => {
    const r = runs.get(m.run_id);
    const b = benchOf(m.workload_id, m.run_id);
    const state = snapshot?.bench_states.find((s) => s.bench_id === b?.id);
    return {
      workload_id: m.workload_id,
      checked_by_people: r ? r.calibration_mode === 'calibrated' : null,
      reviews: state?.label_count ?? b?.labels.length ?? null,
      judge_agreement_pct: state?.calibration.judge_human_agreement_pct ?? null,
      ai_judge_model: r?.judge.model_id ?? null,
    };
  });

  const parts: Record<string, unknown> = {
    'benchmark.json': benchmark,
    'comparison.json': { results_as_of: snapshot?.as_of ?? null, compared_at_once: snapshot?.fdr.cells ?? null, results: comparison },
    'review.json': review,
    'decision.json': { id: so.id, approver: so.approver, recorded_at: so.recorded_at, note: so.note, plan_id: so.plan_id, results_id: so.snapshot_id },
    'config-change.json': { format: so.diff_format, sha256: so.diff_sha256, ...(i.configChange ? { text: i.configChange } : {}) },
  };
  const perMove = so.moves.filter((m) => m.verification).map((m) => ({ workload_id: m.workload_id, ...m.verification }));
  if (so.verification || perMove.length) parts['post-switch.json'] = { decision: so.verification ?? null, moves: perMove };
  return parts;
}

export async function buildValidationRecord(i: ValidationRecordInput): Promise<ValidationRecord> {
  const parts = recordParts(i);
  const hashes = await Promise.all(Object.entries(parts).map(async ([name, v]) => ({ name, sha256: await sha256Hex(json(v)) })));
  const bundle = await sha256Hex(hashes.map((h) => `${h.sha256}  ${h.name}`).join('\n'));
  return { title: RECORD_TITLE, generated_at: i.generatedAt, decision_id: i.signOff.id, parts, manifest: { algorithm: 'SHA-256', parts: hashes, bundle_sha256: bundle } };
}

/** Saves the record as `model-change-validation-record-{id}.json`. */
export async function downloadValidationRecord(i: ValidationRecordInput): Promise<void> {
  const rec = await buildValidationRecord(i);
  const blob = new Blob([`${json(rec)}\n`], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `model-change-validation-record-${i.signOff.id}.json`;
  a.click();
  URL.revokeObjectURL(url);
}
