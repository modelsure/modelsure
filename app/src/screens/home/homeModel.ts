// Home (docs/12 §6.2): the sentences for the banner, spend, traffic and budget panels, the chart series and
// the link behind every status and item. Pure. Result wording (status, needs-you, changes, the H1 answer)
// comes from lib/plain.ts; this file only words the money, traffic and budget facts the brief fixes in §6.2.
import type {
  CaptureSettings, ChangeItem, CostOptimizationHint, Dashboard, DashboardSeries, EvalBudget, LiveState, NeedsYouItem, PostSwitchVerification,
  SignOff, Snapshot, Workload, WorkloadStatus,
} from '@fixtures/types';
import { fmtCount, fmtDate, fmtDollars, fmtMonth, fmtRate, runCostPct } from '../../lib/format';
import {
  cellKey, toCell, toCost, toLive, toMatrix, toReview, toSettings, toSignOff, toSources, toWorkload,
} from '../../lib/href';
import { longDay, topK, type Series } from '../../components/charts';
import { changeText, costSpeed, needsYouText, speedFlagShort, verificationText } from '../../lib/plain';
import { planAssignments } from '../../lib/plans';
import type { ISODate, ReviewAssignment, WatchEvent } from '@fixtures/types';

/** What needsYouText and changeText may use to name the reviewer, the model and the effective date (coordinator ruling). */
export interface PlainCtx {
  names?: (contenderId: string) => string;
  reviewer?: (assignmentId: string) => string | null;
  eventDate?: (watchEventId: string) => ISODate | null;
}

/** The context Home passes, built from what it loaded. */
export function plainCtx(names: (id: string) => string, assignments: ReviewAssignment[] | undefined, events: WatchEvent[] | undefined): PlainCtx {
  const A = new Map((assignments ?? []).map((a) => [a.id, a.reviewer]));
  const E = new Map((events ?? []).map((e) => [e.id, e.effective_on]));
  return { names, reviewer: (id) => A.get(id) ?? null, eventDate: (id) => E.get(id) ?? null };
}

// The second argument is optional in lib/plain.ts; the cast keeps Home compiling against either signature.
type WithCtx<A, R> = (i: A, ctx?: PlainCtx) => R;
export const needsYouSentence = (i: NeedsYouItem, ctx: PlainCtx) =>
  (needsYouText as WithCtx<NeedsYouItem, { sentence: string; action: string }>)(i, ctx);
export const changeSentence = (i: ChangeItem, ctx: PlainCtx) => (changeText as WithCtx<ChangeItem, string>)(i, ctx);

const day = (iso: string) => iso.slice(0, 10);
/** Whole days between two dates (UTC days, time of day ignored). */
export function daysUntil(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${day(toIso)}T00:00:00Z`) - Date.parse(`${day(fromIso)}T00:00:00Z`)) / 86_400_000);
}
const about = (usd: number) => `about ${fmtDollars(usd)}`;
const inDays = (d: number) => (d === 1 ? 'in 1 day' : `in ${fmtCount(d)} days`);

/** The price ratio announced for `modelId`, from the changes list. */
function priceRatio(d: Dashboard, modelId: string): number | null {
  return d.changes.find((c) => c.kind === 'price_change' && c.model_ids.includes(modelId))?.figures.ratio ?? null;
}
const priceVerb = (ratio: number | null) => (ratio === 2 ? 'doubles in price' : 'changes price');

/**
 * Panel 0: what is coming that forces a move. "gemini-3.6-flash retires on 2027-01-28, in 55 days, and doubles in
 * price on 2027-01-01, in 28 days. 6 of your workloads use it." Null when nothing retires within 90 days and no
 * price change is scheduled.
 */
export function bannerText(d: Dashboard, names: (id: string) => string): string | null {
  const retiring = d.workloads
    .filter((w) => w.retires_on && daysUntil(d.as_of, w.retires_on) >= 0 && daysUntil(d.as_of, w.retires_on) <= 90)
    .sort((a, b) => a.retires_on!.localeCompare(b.retires_on!));
  const sch = d.spend.scheduled && daysUntil(d.as_of, d.spend.scheduled.effective_on) >= 0 ? d.spend.scheduled : null;
  const first = retiring[0];
  if (!first && !sch) return null;
  const parts: string[] = [];
  if (first) {
    const model = first.current_contender_id;
    const users = d.workloads.filter((w) => w.current_contender_id === model).length;
    let s = `${names(model)} retires on ${fmtDate(first.retires_on!)}, ${inDays(daysUntil(d.as_of, first.retires_on!))}`;
    if (sch && sch.model_id === model) {
      s += `, and ${priceVerb(priceRatio(d, model))} on ${fmtDate(sch.effective_on)}, ${inDays(daysUntil(d.as_of, sch.effective_on))}`;
    }
    parts.push(`${s}.`, `${fmtCount(users)} of your workloads ${users === 1 ? 'uses' : 'use'} it.`);
  }
  if (sch && (!first || sch.model_id !== first.current_contender_id)) {
    const users = d.workloads.filter((w) => w.current_contender_id === sch.model_id).length;
    parts.push(`${names(sch.model_id)} ${priceVerb(priceRatio(d, sch.model_id))} on ${fmtDate(sch.effective_on)}, ${inDays(daysUntil(d.as_of, sch.effective_on))}.`);
    if (users) parts.push(`${fmtCount(users)} of your workloads ${users === 1 ? 'uses' : 'use'} it.`);
  }
  return parts.join(' ');
}

/** Panel 2 sentences, in order; `range` goes behind "Show the numbers". */
export function spendLines(d: Dashboard, names: (id: string) => string): { lines: string[]; range: string | null } {
  const s = d.spend;
  const n = d.workloads.length;
  const lines = [`You spend ${about(s.now_usd)} a month on ${n === 1 ? 'this workload' : `these ${fmtCount(n)} workloads`} today.`];
  if (s.scheduled) {
    lines.push(`From ${fmtDate(s.scheduled.effective_on)}, ${names(s.scheduled.model_id)} ${priceVerb(priceRatio(d, s.scheduled.model_id))}: ${about(s.scheduled.usd)} a month if nothing moves.`);
  }
  if (s.decided_saving_usd >= 1) lines.push(`The decisions you recorded save ${about(s.decided_saving_usd)} a month.`);
  if (s.best_usd !== null) lines.push(`With the best proven model for each workload: ${about(s.best_usd)} a month.`);
  const range = s.best_usd !== null && s.best_low_usd !== null && s.best_high_usd !== null
    ? `With the best proven model for each workload: likely ${fmtDollars(s.best_low_usd)} to ${fmtDollars(s.best_high_usd)} a month.`
    : null;
  return { lines, range };
}

/** The spend chart: top 5 workloads by spend, plus other, largest first. */
export function spendSeries(series: DashboardSeries): Series[] {
  return topK(series.spend_by_workload.map((w) => ({ id: w.workload_id, label: w.workload_id, values: w.usd })), 5);
}

/** The requests chart: kept in full (dark, at the bottom) and counted only (light, on top). */
export function requestSeries(series: DashboardSeries): Series[] {
  return [
    { id: 'kept', label: 'Kept in full', values: series.kept_in_full, fill: 'var(--cat-1)' },
    { id: 'counted', label: 'Counted only', values: series.requests.map((r, i) => Math.max(0, r - (series.kept_in_full[i] ?? 0))), fill: 'var(--cat-3)' },
  ];
}

/** "45,049 requests today. 3,767 kept in full for testing: 5% of requests, 20% on loan-eligibility." */
export function trafficLine(live: LiveState, capture: CaptureSettings | null): string {
  const head = `${fmtCount(live.records_today)} requests today. ${fmtCount(live.bodies_today)} kept in full for testing`;
  if (!capture) return `${head}.`;
  const def = capture.default_sample_rate;
  const other = capture.workloads.filter((w) => !w.paused && Math.abs(w.sample_rate - def) > 1e-9).map((w) => `${fmtRate(w.sample_rate)} on ${w.workload_id}`);
  return `${head}: ${[`${fmtRate(def)} of requests`, ...other].join(', ')}.`;
}

/** "$32 of $600 used in December. The next run, Mon 2026-12-07, will use about $45. Stopping early saved $13 this month." */
export function budgetText(b: EvalBudget, next: LiveState['next_run'] | null): string {
  const month = b.month ? ` in ${fmtMonth(b.month)}` : ' this month';
  const parts = [b.monthly_usd === null
    ? `${fmtDollars(b.spent_usd)} used${month}. No monthly maximum is set.`
    : `${fmtDollars(b.spent_usd)} of ${fmtDollars(b.monthly_usd)} used${month}.`];
  if (next) parts.push(`The next run, ${longDay(day(next.at))}, will use ${about(next.estimate.usd)}.`);
  if (b.saved_by_early_stop_usd >= 1) parts.push(`Stopping early saved ${fmtDollars(b.saved_by_early_stop_usd)} this month.`);
  if (b.held_runs.length) parts.push(`${fmtCount(b.held_runs.length)} ${b.held_runs.length === 1 ? 'run is' : 'runs are'} waiting for budget.`);
  return parts.join(' ');
}

/** Oldest due first (items without a due date after those with one, oldest first). */
export function sortNeedsYou(items: NeedsYouItem[]): NeedsYouItem[] {
  return [...items].sort((a, b) => (a.due_on ?? '9999').localeCompare(b.due_on ?? '9999') || a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}

/** The last `days` days before `asOf`, newest first. */
export function recentChanges(items: ChangeItem[], asOf: string, days = 14): ChangeItem[] {
  return items.filter((c) => daysUntil(c.at, asOf) <= days).sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
}

/** `upi-failure-v1` from `upi-failure-v2`; null for a v1. */
function previousBench(benchId: string): string | null {
  const m = /^(.*)-v(\d+)$/.exec(benchId);
  return m && Number(m[2]) > 1 ? `${m[1]}-v${Number(m[2]) - 1}` : null;
}

/** Where each needs-you action goes: the exact screen. */
export function needsYouHref(i: NeedsYouItem): string {
  const w = i.workload_ids[0];
  switch (i.kind) {
    case 'review': return toReview();
    case 'decision': return toMatrix({ sel: i.model_id ? i.workload_ids.map((x) => cellKey(x, i.model_id!)) : undefined });
    case 'apply_decision': return toCost();
    case 'refresh': {
      const prev = i.ref ? previousBench(i.ref) : null;
      return w ? toWorkload(w, prev && i.ref ? { from: prev, to: i.ref } : undefined) : toSources();
    }
    case 'new_workload': return toLive();
    case 'invite_pending': return toSettings('members');
    case 'budget': return toSettings('budget');
    case 'source_issue': return toSources();
    case 'add_key': return toSettings('endpoints');
  }
}

/** Where a workload's action goes (docs/12 §6.4 "Action"). */
export function statusHref(s: WorkloadStatus, bestPlanId: string | null): string {
  switch (s.kind) {
    case 'decided': return toCost();
    case 'retiring':
      if (s.tag === 'best available') return bestPlanId ? toSignOff(bestPlanId) : toCost();
      return s.reviews_left && s.review_model_id && s.review_model_id === s.unsettled_model_id
        ? toReview() : toMatrix({ sel: s.model_id ? [cellKey(s.workload_id, s.model_id)] : undefined });
    case 'better_option': return bestPlanId ? toSignOff(bestPlanId) : toCost();
    case 'needs_review': return (s.reviews_left ?? 0) > 0 ? toReview() : toMatrix({ sel: s.model_id ? [cellKey(s.workload_id, s.model_id)] : undefined });
    case 'right_model': return toMatrix({ sel: [] });
    case 'no_results': return toSources();
  }
}

/** The result behind a status: the named model's cases, or the workload's row in Compare. */
export function resultHref(s: WorkloadStatus): string | null {
  return s.model_id ? toCell(s.workload_id, s.model_id) : null;
}

// ---- Glance layer: the figures the header, tiles, alert and rows read.

/** What is coming that forces a move, nearest first: the current model's retirement and any scheduled price change. */
export interface ComingEvent { kind: 'retires' | 'price'; model_id: string; on: ISODate; days: number; users: number; ratio: number | null }

export function comingEvents(d: Dashboard): ComingEvent[] {
  const out: ComingEvent[] = [];
  const users = (m: string) => d.workloads.filter((w) => w.current_contender_id === m).length;
  const seen = new Set<string>();
  for (const w of d.workloads) {
    if (!w.retires_on) continue;
    const days = daysUntil(d.as_of, w.retires_on);
    const key = `${w.current_contender_id}@${w.retires_on}`;
    if (days < 0 || days > 90 || seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: 'retires', model_id: w.current_contender_id, on: w.retires_on, days, users: users(w.current_contender_id), ratio: null });
  }
  const sch = d.spend.scheduled;
  if (sch && daysUntil(d.as_of, sch.effective_on) >= 0) {
    out.push({ kind: 'price', model_id: sch.model_id, on: sch.effective_on, days: daysUntil(d.as_of, sch.effective_on), users: users(sch.model_id), ratio: priceRatio(d, sch.model_id) });
  }
  return out.sort((a, b) => a.days - b.days || a.kind.localeCompare(b.kind));
}

/** "Doubles in price", "Changes price", "Retires". */
export function eventWord(e: ComingEvent): string {
  return e.kind === 'retires' ? 'Retires' : e.ratio === 2 ? 'Doubles in price' : 'Changes price';
}

const RANK: Record<WorkloadStatus['kind'], number> = { retiring: 0, better_option: 1, needs_review: 2, decided: 3, right_model: 4, no_results: 5 };

/** Most urgent first: retiring soonest, then a better option, review, recorded, right model, no results; larger spend first within each. */
export function sortWorkloads(ws: WorkloadStatus[]): WorkloadStatus[] {
  return [...ws].sort((a, b) => RANK[a.kind] - RANK[b.kind] || (a.days_left ?? 1e9) - (b.days_left ?? 1e9)
    || b.monthly_now_usd - a.monthly_now_usd || a.workload_id.localeCompare(b.workload_id));
}

/** The monthly change if the workload moves to the named model; null when there is no named model. */
export function monthlyDelta(w: WorkloadStatus): number | null {
  return w.monthly_model_usd == null || !w.model_id ? null : w.monthly_model_usd - w.monthly_now_usd;
}

/** `+$236`, `−$134`, `$0`: signed whole dollars with a true minus. */
export function fmtDelta(usd: number): string {
  const r = Math.round(usd);
  return r > 0 ? `+${fmtDollars(r)}` : fmtDollars(r);
}

/** Workloads by status, in the rank order, for the header of the list. */
export function statusCounts(ws: WorkloadStatus[]): { kind: WorkloadStatus['kind']; n: number }[] {
  const m = new Map<WorkloadStatus['kind'], number>();
  for (const w of ws) m.set(w.kind, (m.get(w.kind) ?? 0) + 1);
  return [...m.entries()].map(([kind, n]) => ({ kind, n })).sort((a, b) => RANK[a.kind] - RANK[b.kind]);
}

/** The spend comparison: what you pay now, if nothing moves, after recorded decisions, with the best proven models. */
export interface SpendBar { id: 'now' | 'scheduled' | 'decided' | 'best'; label: string; usd: number; low: number | null; high: number | null }

export function spendBars(d: Dashboard): SpendBar[] {
  const s = d.spend;
  const out: SpendBar[] = [{ id: 'now', label: 'Now', usd: s.now_usd, low: null, high: null }];
  if (s.scheduled) out.push({ id: 'scheduled', label: `From ${fmtDate(s.scheduled.effective_on)}, if nothing moves`, usd: s.scheduled.usd, low: null, high: null });
  if (s.decided_saving_usd >= 1) out.push({ id: 'decided', label: 'With the decisions you recorded', usd: s.now_usd - s.decided_saving_usd, low: null, high: null });
  if (s.best_usd !== null) out.push({ id: 'best', label: 'With the best proven models', usd: s.best_usd, low: s.best_low_usd, high: s.best_high_usd });
  return out;
}

/** The earliest due date among the needs-you items, or null. */
export function firstDue(items: NeedsYouItem[]): ISODate | null {
  return items.map((i) => i.due_on).filter((x): x is ISODate => !!x).sort()[0] ?? null;
}

/** "today", "tomorrow", "in 4 days", "4 days ago". */
export function relDays(n: number): string {
  if (n === 0) return 'today';
  if (n === 1) return 'tomorrow';
  if (n === -1) return 'yesterday';
  return n > 0 ? `in ${fmtCount(n)} days` : `${fmtCount(-n)} days ago`;
}

// ---- v4 (docs/13 §3, §4, §2.5): speed beside cost, models left out of the best total, post-switch checks.

export interface HomeV4 {
  /** Per workload: "too slow for your 600 ms limit" when the named model passes on quality but breaks a limit. */
  flags: Map<string, string>;
  /** Per workload: "42% cheaper · 310 ms faster" for the named model, when speed was measured. */
  costSpeed: Map<string, string>;
  /** Per decided workload: the post-switch check. */
  checks: Map<string, { status: PostSwitchVerification['status']; moves: number; head: string; text: string }>;
  /** Monthly saving the best plan counts on models over a limit, and how many moves that is. */
  heldBack: { usd: number; count: number };
  hints: CostOptimizationHint[];
}

export function homeV4(d: Dashboard, snapshot: Snapshot, workloads: Workload[], signOffs: SignOff[]): HomeV4 {
  const W = new Map(workloads.map((w) => [w.id, w]));
  const runFor = (workloadId: string, modelId: string | null) => {
    const w = W.get(workloadId);
    return w && modelId ? snapshot.runs.find((r) => r.bench_id === w.current_bench_id && r.contender_id === modelId) : undefined;
  };
  const flags = new Map<string, string>();
  const costSpeedM = new Map<string, string>();
  const checks: HomeV4['checks'] = new Map();
  for (const s of d.workloads) {
    const w = W.get(s.workload_id);
    const run = runFor(s.workload_id, s.model_id);
    if (w && run) {
      const f = speedFlagShort(run, w);
      if (f && s.kind !== 'decided') flags.set(s.workload_id, f);
      if (run.latency) costSpeedM.set(s.workload_id, costSpeed(runCostPct(run), run.latency, w));
    }
    const so = s.sign_off_id ? signOffs.find((x) => x.id === s.sign_off_id) : undefined;
    // The move's own check when the data has one (docs/13 §2.5), else the decision's roll-up.
    const own = so?.moves.find((m) => m.workload_id === s.workload_id)?.verification;
    const v = own ?? so?.verification;
    if (so && v) checks.set(s.workload_id, { status: v.status, moves: own ? 1 : so.moves.length, ...verificationText(v) });
  }
  const plan = snapshot.cost_projection.plans.find((p) => p.id === d.spend.best_plan_id);
  const heldBackT = { usd: 0, count: 0 };
  if (plan) {
    for (const a of planAssignments(plan, snapshot, workloads)) {
      const r = runFor(a.workloadId, a.contenderId);
      const w = W.get(a.workloadId);
      if (!a.moved || !r || !w || !speedFlagShort(r, w)) continue;
      const now = snapshot.cost_projection.by_workload.find((b) => b.workload_id === a.workloadId)?.baseline_monthly_usd ?? 0;
      heldBackT.usd += now - a.monthlyUsd;
      heldBackT.count += 1;
    }
  }
  return { flags, costSpeed: costSpeedM, checks, heldBack: heldBackT, hints: snapshot.cost_projection.optimizations ?? [] };
}
