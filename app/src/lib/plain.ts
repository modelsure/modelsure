// Every plain result sentence in the app (docs/12 §3). Screens never assemble result text themselves: they call
// plainResult / statusText / homeSummary / needsYouText / changeText and render the strings. §3.7 is the test.
import type {
  Bench, ChangeItem, Contender, Dashboard, ISODate, NeedsYouItem, Run, Verdict, Workload, WorkloadStatus,
} from '@fixtures/types';
import {
  costPhrase, costWords, daysLeft, fmtBracket, fmtCount, fmtDate, fmtDollars, fmtInterval, fmtLevel, fmtSigned, listJoin,
  moneyWords, rangeWords, runCostPct, sentence, verdictWord,
} from './format';

export interface PlainInput { run: Run | null; bench: Bench; workload: Workload; model: Contender; current: Contender; asOf: ISODate;
  monthly?: { now_usd: number; model_usd: number } | null; tag?: 'best available' | 'closest option' | null; reviewsLeft?: number | null;
  held?: { estimate_usd: number; held_at: ISODate } | null; error?: string | null; running?: { done: number; total: number } | null;
  earlyStop?: boolean; gaps?: { affected_pct: number; issue: string }[]; levelPct: number; comparisons: number; q: number;
  reviews?: { count: number; judge_agreement_pct: number | null; pooled?: number | null } }

export interface PlainText { verdict: Verdict | null; word: string; tag: string | null; headline: string; reason: string | null; next: string | null;
  cost: string; money: string | null; limits: string[]; cell: [string, string, string]; summary: string;
  numbers: { lines: string[]; measured: string };
  /** v4 (docs/13 §3, §4): speed change beside the cost; null when not measured. */
  speed: string | null;
  /** Passes on quality but over the speed limit or rate limit; shown by default when set. */
  flag: string | null;
  /** The "Why" sentences beside the answer: rate-limit check, token count difference. */
  why: string[] }

const HEADLINE: Record<Verdict, string> = {
  switch: 'As good as your current model',
  dont_switch: 'Worse than your current model',
  not_enough_evidence: "Can't tell yet",
};
const BETTER = 'Better than your current model';
export const STOPPED_EARLY_PREFIX = 'stopped early';

/** Headline for a run: "Better than…" when a switch is better outright (ci_low > 0). */
export function headlineFor(verdict: Verdict, ciLow: number): string {
  return verdict === 'switch' && ciLow > 0 ? BETTER : HEADLINE[verdict];
}

/** The answer word, sentence case: "Switch", "Don't switch", "Not enough evidence". */
export function answerWord(v: Verdict): string {
  return sentence(verdictWord(v));
}

const pctText = (p: number) => `${Number.isInteger(Math.round(p * 10) / 10) ? Math.round(p) : (Math.round(p * 10) / 10).toFixed(1)}%`;

interface Failure { id: string; kind: 'rule' | 'check'; count: number; plain: string | null; short: string | null }

/** Every rule and check failure of a run, largest first (count desc, then rule before check, then id). */
export function failuresOf(run: Run, bench: Bench): Failure[] {
  const byId = new Map(bench.checks.map((c) => [c.id, c]));
  const out: Failure[] = [];
  const add = (rec: Record<string, number>, kind: Failure['kind']) => {
    for (const [id, count] of Object.entries(rec)) {
      if (count <= 0) continue;
      const c = byId.get(id);
      out.push({ id, kind, count, plain: c?.plain_name ?? null, short: c?.short_name ?? null });
    }
  };
  add(run.check_breakdown.rule_failures, 'rule');
  add(run.check_breakdown.failed_checks, 'check');
  return out.sort((a, b) => b.count - a.count || (a.kind === b.kind ? 0 : a.kind === 'rule' ? -1 : 1) || a.id.localeCompare(b.id));
}

function failureSentence(f: Failure, n: number): string {
  return `${f.kind === 'rule' ? 'Breaks' : 'Fails'} ${f.plain ?? 'a check'} in ${fmtCount(f.count)} of ${fmtCount(n)} test cases`;
}

/** Reason for don't switch (§3.1). */
export function dontSwitchReason(run: Run, bench: Bench): string {
  const top = failuresOf(run, bench)[0];
  const w = run.check_breakdown.judged_worse;
  if (!top) return `The AI judge preferred your current model in ${fmtCount(w)} of ${fmtCount(run.n)} test cases`;
  const base = failureSentence(top, run.n);
  return w > top.count ? `${base}; the AI judge preferred your current model in ${fmtCount(w)} more` : base;
}

/** Lean for not enough evidence (§3.1). */
export function leanFor(ciHigh: number): string {
  return ciHigh < 0
    ? 'Probably a little worse than your current model; not yet clear if by more than you allow'
    : 'Could be as good as your current model, or worse by more than you allow';
}

/** Next step for not enough evidence (§3.1). */
export function nextStep(reviewsLeft: number | null | undefined): string {
  return reviewsLeft && reviewsLeft > 0 ? `Review ${fmtCount(reviewsLeft)} cases to get an answer` : 'Needs more test cases to decide';
}

function reviewsLeftOf(i: PlainInput): number | null {
  if (i.reviewsLeft !== undefined) return i.reviewsLeft;
  const target = i.bench.label_target ?? 0;
  const left = target - (i.reviews?.count ?? i.bench.labels.length);
  return left > 0 ? left : null;
}

/** Limits that weaken or qualify a result, in §3.1 order. */
function limitsOf(i: PlainInput, run: Run): string[] {
  const out: string[] = [];
  if (run.calibration_mode === 'judge_only') out.push('not checked by a person yet');
  if (i.workload.replay_level === 'step-level') out.push('tested one step at a time');
  if (i.earlyStop && run.n < i.bench.case_count) {
    out.push(`${STOPPED_EARLY_PREFIX}: the answer was clear after ${fmtCount(run.n)} of ${fmtCount(i.bench.case_count)} test cases`);
  }
  if (run.cached) out.push('reused from earlier tests');
  for (const g of i.gaps ?? []) {
    // A whole-workload "step-level" note is the "tested one step at a time" limit above, not requests left out.
    if (i.workload.replay_level === 'step-level' && /step-level/i.test(g.issue)) continue;
    out.push(gapWords(g.affected_pct, g.issue));
  }
  return out;
}

/** "1.2% of requests left out of testing: {reason}". */
export function gapWords(pct: number, issue: string): string {
  return `${pctText(pct)} of requests left out of testing: ${lowerFirst(plainWords(issue))}`;
}

/**
 * Fixture and engine notes are written for engineers and can carry retired words. This rewrites the few that
 * occur so a note can be shown in Simple; the tests run it over every note in every scenario.
 */
export function plainWords(s: string): string {
  return s
    .replace(/grouped by prompt fingerprint instead/gi, 'grouped by system prompt instead')
    .replace(/grouped by prompt fingerprint/gi, 'grouped by system prompt')
    .replace(/\bfingerprints?\b/gi, 'prompt match')
    .replace(/replay is step-level/gi, 'agents are tested one step at a time')
    .replace(/\bstep-level\b/gi, 'one step at a time')
    .replace(/\breplay(ed)?\b/gi, 'testing')
    .replace(/\bbaselines?\b/gi, 'current model')
    .replace(/\b(full )?bodies\b/gi, 'full requests')
    .replace(/\bbench(es)?\b/gi, 'benchmark$1')
    .replace(/\bstrat(um|a)\b/gi, (_m, x: string) => (x === 'a' ? 'traffic types' : 'traffic type'))
    .replace(/\bcontenders?\b/gi, (m) => (m.endsWith('s') ? 'models' : 'model'));
}

function lowerFirst(s: string): string {
  // Keep proper names and acronyms ("Hinglish", "PDF"): lower-case only an ordinary capitalised first word.
  const w = s.split(/\s/, 1)[0] ?? '';
  return /^[A-Z][a-z]+$/.test(w) && !/^(Hinglish|English|Hindi)$/.test(w) ? s.charAt(0).toLowerCase() + s.slice(1) : s;
}

const end = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`);

function numbersOf(i: PlainInput, run: Run | null): PlainText['numbers'] {
  const lines: string[] = [];
  const b = i.bench;
  if (run) {
    lines.push(`${fmtSigned(run.quality_diff_pts)} quality points: ${rangeWords(run.ci_low, run.ci_high)} [${fmtBracket(run.ci_low, run.ci_high)}].`);
    lines.push(`Allowed drop: ${run.margin_pts} points${i.workload.critical ? ' (strict)' : ''}.`);
    const partial = run.n < b.case_count;
    lines.push(`Test cases: ${fmtCount(run.n)}${partial ? ` of ${fmtCount(b.case_count)}${i.earlyStop ? ', stopped early when the answer was clear' : ''}` : ''}.`);
  } else {
    lines.push(`Allowed drop: ${b.margin_pts} points${i.workload.critical ? ' (strict)' : ''}.`);
  }
  const nf = b.noise_floor;
  lines.push(`Normal run-to-run variation of your current model: ${fmtInterval(nf.diff_pts, nf.ci95_low, nf.ci95_high)} on ${fmtCount(nf.cases)} test cases.`);
  if (run) {
    if (run.calibration_mode === 'calibrated') {
      const k = i.reviews?.count ?? b.labels.length;
      const pct = i.reviews?.judge_agreement_pct;
      const pooled = i.reviews?.pooled;
      const checked = pooled ? pooledReviewsWords(k, pooled) : `Checked against ${fmtCount(k)} reviews`;
      lines.push(pct == null ? `${checked}.` : `${checked}; the AI judge agrees with reviewers on ${Math.round(pct)}%.`);
    } else {
      lines.push('Not checked by a person yet: the range is wider until it is.');
    }
  }
  // Speed after the §3.3 lines: typical and slowest 5%, first word and whole answer, and the speed limit.
  if (run?.latency) lines.push(...speedNumbers(run.latency, i.workload, i.workload.baseline_latency));
  const level = fmtLevel(i.levelPct > 1 ? i.levelPct / 100 : i.levelPct);
  const measured = `Paired comparison on the same test cases. Likely ranges at the ${level} level, widened because ${fmtCount(i.comparisons)} results were compared at once (false discovery rate ${i.q}).`; // plain-ok: method text, shown only inside How this was measured
  return { lines, measured };
}

const NO_V4 = { speed: null, flag: null, why: [] as string[] };

export function plainResult(i: PlainInput): PlainText {
  const run = i.run;
  const numbers = numbersOf(i, run);
  const tag = i.tag ?? null;
  const money = i.monthly ? moneyWords(i.monthly.model_usd == null ? null : i.monthly.now_usd - i.monthly.model_usd) : null;

  if (i.running) {
    const prog = `${fmtCount(i.running.done)} of ${fmtCount(i.running.total)} test cases`;
    return { verdict: null, word: 'Testing', tag: null, headline: 'Testing', reason: null, next: null, cost: '', money: null, limits: [],
      cell: ['Testing', '', prog], summary: `Testing: ${prog}.`, numbers, ...NO_V4 };
  }
  if (!run && i.held && !i.error) {
    const sub = `estimate ${fmtDollars(i.held.estimate_usd)} · since ${fmtDate(i.held.held_at)}`;
    return { verdict: null, word: 'Waiting for budget', tag: null, headline: 'Testing budget used up', reason: null, next: null, cost: '',
      money: null, limits: [], cell: ['Waiting for budget', 'Testing budget used up', sub],
      summary: `Waiting for budget. This month's testing budget is used up: estimate ${fmtDollars(i.held.estimate_usd)}, waiting since ${fmtDate(i.held.held_at)}.`, numbers, ...NO_V4 };
  }
  if (i.error || !run) {
    if (i.error) {
      return { verdict: null, word: 'No result', tag: null, headline: 'No result', reason: i.error, next: null, cost: '', money: null, limits: [],
        cell: ['No result', i.error, 'open to see the fix'], summary: `No result: ${end(i.error)}`, numbers, ...NO_V4 };
    }
    return { verdict: null, word: 'Not tested on this benchmark', tag: null, headline: 'Not tested on this benchmark', reason: null, next: null,
      cost: '', money: null, limits: [], cell: ['Not tested on this benchmark', '', ''], summary: 'Not tested on this benchmark.', numbers, ...NO_V4 };
  }

  const v = run.verdict;
  const headline = headlineFor(v, run.ci_low);
  const cost = costWords(runCostPct(run));
  const limits = limitsOf(i, run);
  let reason: string | null = null;
  let next: string | null = null;
  let line3 = '';
  if (v === 'dont_switch') {
    reason = dontSwitchReason(run, i.bench);
    const top = failuresOf(run, i.bench)[0];
    line3 = top
      ? `${fmtCount(top.count)} of ${fmtCount(run.n)} fail ${top.short ?? 'a check'}`
      : `judged worse in ${fmtCount(run.check_breakdown.judged_worse)} of ${fmtCount(run.n)}`;
  } else if (v === 'not_enough_evidence') {
    reason = leanFor(run.ci_high);
    const left = reviewsLeftOf(i);
    next = nextStep(left);
    line3 = left && left > 0 ? `review ${fmtCount(left)} cases to decide` : 'needs more test cases';
  } else {
    // The cell has room for one qualifier; "stopped early" is good news and lives in the numbers and the summary.
    line3 = limits.find((l) => !l.startsWith(STOPPED_EARLY_PREFIX)) ?? '';
  }

  const parts = [headline, reason, next, sentence(costPhrase(runCostPct(run)))].filter((s): s is string => !!s).map(end);
  if (v === 'switch') {
    const rule = failuresOf(run, i.bench).find((f) => f.kind === 'rule');
    if (rule) parts.push(`Watch for: ${failureSentence(rule, run.n).replace(/^Breaks/, 'breaks')}.`);
  }
  if (tag && i.workload.baseline_retires_on) {
    const d = daysLeft(i.asOf, i.workload.baseline_retires_on);
    parts.push(`${i.current.label} retires on ${fmtDate(i.workload.baseline_retires_on)}, in ${fmtCount(d)} days. Staying is not an option.`);
  }
  for (const l of limits) parts.push(end(sentence(l)));

  const flag = speedFlag(run, i.workload);
  if (flag) line3 = speedFlagShort(run, i.workload) ?? line3;
  const why = [rateLimitSentence(run.quota_check), tokenCountSentence(run.token_ratio_vs_baseline, runCostPct(run), i.model, i.current)]
    .filter((x): x is string => !!x);
  return { verdict: v, word: answerWord(v), tag, headline, reason, next, cost, money, limits, cell: [answerWord(v), headline, line3],
    summary: parts.join(' '), numbers, speed: run.latency ? speedWords(run.latency, i.workload) : null, flag, why };
}

// ---- Home (§6.3, §6.4)

/** The named model's monthly saving; null when its cost is unknown (no price), which is never read as no saving. */
const savingOf = (s: WorkloadStatus) => (s.monthly_model_usd == null ? null : s.monthly_now_usd - s.monthly_model_usd);
const aboutDollars = (usd: number | null) => (usd == null ? 'an unknown amount' : `about ${fmtDollars(Math.abs(usd))}`);

export function statusText(s: WorkloadStatus, names: (contenderId: string) => string): { headline: string; sentence: string; action: string } {
  const model = s.model_id ? names(s.model_id) : '';
  const current = names(s.current_contender_id);
  const money = moneyWords(savingOf(s));
  const unsettled = s.unsettled_model_id && s.unsettled_saving_usd != null
    ? `${names(s.unsettled_model_id)} could save ${aboutDollars(s.unsettled_saving_usd)} a month` : null;
  switch (s.kind) {
    case 'decided': {
      const parts = [`Move to ${model}, recorded by ${s.approver ?? 'an approver'} on ${fmtDate(s.decided_on ?? '')}.`, `${sentence(money)}.`];
      if (s.traffic_still_on_current) parts.push(`Your traffic still uses ${current}.`);
      return { headline: 'Decision recorded', sentence: parts.join(' '), action: 'Copy config change' };
    }
    case 'retiring': {
      const headline = `Model retires in ${fmtCount(s.days_left ?? 0)} days`;
      if (s.tag === 'best available') {
        const parts = [`Move to ${model} before ${fmtDate(s.retires_on ?? '')}: as good as your current model, ${money}.`];
        if (unsettled) parts.push(`${unsettled}, but can't tell yet.`);
        return { headline, sentence: parts.join(' '), action: 'Record decision' };
      }
      const parts = [`No model is proven as good yet. Closest option: ${model}, ${money}.`];
      const reviewable = !!unsettled && s.review_model_id === s.unsettled_model_id && (s.reviews_left ?? 0) > 0;
      if (unsettled) parts.push(reviewable ? `${unsettled}: ${fmtCount(s.reviews_left ?? 0)} reviews left could settle it.` : `${unsettled}, but can't tell yet.`);
      return { headline, sentence: parts.join(' '), action: reviewable ? 'Open review' : 'Compare models' };
    }
    case 'better_option': {
      const saving = savingOf(s);
      const pct = s.monthly_model_usd != null && s.monthly_now_usd > 0 ? (s.monthly_model_usd / s.monthly_now_usd - 1) * 100 : null;
      const parts = [pct == null ? `${model} is as good as your current model; its cost is unknown.` : `${model} is as good as your current model and ${costPhrase(pct)}.`];
      if (unsettled) parts.push(`${unsettled}, but can't tell yet.`);
      return { headline: saving == null ? 'Better option found: cost unknown' : `Better option found: save ${aboutDollars(saving)} a month`,
        sentence: parts.join(' '), action: 'Record decision' };
    }
    case 'needs_review':
      return { headline: 'Needs your review',
        sentence: `${model} could save ${aboutDollars(savingOf(s))} a month, but can't tell yet. ${nextStep(s.reviews_left)}.`,
        action: (s.reviews_left ?? 0) > 0 ? 'Open review' : 'Compare models' };
    case 'right_model':
      return { headline: 'On the right model', sentence: `No cheaper model is proven as good as ${current}.`, action: 'Compare models' };
    case 'no_results':
      return { headline: 'No results yet', sentence: 'Results appear after the first test run.', action: 'Traffic' };
  }
}

const have = (n: number, many: string, one: string) => `${fmtCount(n)} ${n === 1 ? one : many}`;

/** §3.7 #10: "Of your 6 workloads: 3 have a decision recorded; 3 must move before gemini-3.6-flash retires on 2027-01-28." */
export function homeSummary(d: Dashboard, names: (contenderId: string) => string): string {
  const ws = d.workloads;
  const count = (k: WorkloadStatus['kind']) => ws.filter((w) => w.kind === k).length;
  const parts: string[] = [];
  const decided = count('decided');
  if (decided) parts.push(`${have(decided, 'have', 'has')} a decision recorded`);
  const retiring = ws.filter((w) => w.kind === 'retiring');
  if (retiring.length) {
    const first = [...retiring].sort((a, b) => (a.retires_on ?? '').localeCompare(b.retires_on ?? ''))[0]!;
    parts.push(`${fmtCount(retiring.length)} must move before ${names(first.current_contender_id)} retires on ${fmtDate(first.retires_on ?? '')}`);
  }
  const better = count('better_option');
  if (better) parts.push(`${have(better, 'have', 'has')} a better option`);
  const review = count('needs_review');
  if (review) parts.push(`${have(review, 'need', 'needs')} your review`);
  const right = count('right_model');
  if (right) parts.push(`${have(right, 'are', 'is')} on the right model`);
  const none = count('no_results');
  if (none) parts.push(`${have(none, 'have', 'has')} no results yet`);
  const of = `Of your ${ws.length === 1 ? '1 workload' : `${fmtCount(ws.length)} workloads`}`;
  return parts.length ? `${of}: ${parts.join('; ')}.` : `${of}: no results yet.`;
}

const names3 = (ids: string[]) => (ids.length > 3 ? `${ids.slice(0, 3).join(', ')} and ${ids.length - 3} more` : listJoin(ids));

/** Lookups an item alone cannot answer (coordinator ruling on §10.2). Without them the sentence still reads, minus the name or date. */
export interface PlainContext {
  names?: (contenderId: string) => string;
  reviewer?: (assignmentId: string) => string | null;
  eventDate?: (watchEventId: string) => ISODate | null;
}

/** One sentence and one action per needs-you item (§6.4). `model_id` is always the model the sentence names. */
export function needsYouText(i: NeedsYouItem, ctx: PlainContext = {}): { sentence: string; action: string } {
  const nm = ctx.names ?? ((id: string) => id);
  const ws = names3(i.workload_ids);
  const model = i.model_id ? nm(i.model_id) : 'a model';
  const date = i.due_on ? fmtDate(i.due_on) : null;
  switch (i.kind) {
    case 'review': {
      const left = i.count ?? 0;
      const who = i.ref && ctx.reviewer ? ctx.reviewer(i.ref) : null;
      return { sentence: `Finish reviewing ${ws}: ${fmtCount(left)} of ${fmtCount(i.total ?? left)} cases left${date ? `, due ${date}` : ''}${who ? ` (${who})` : ''}.`, action: 'Open queue' };
    }
    case 'decision':
      return { sentence: `Record a decision for ${listJoin(i.workload_ids)}: ${model} is as good as your current model${date ? `, which retires on ${date}` : ''}.`, action: 'Compare models' };
    case 'apply_decision':
      return { sentence: `Apply the recorded switch for ${listJoin(i.workload_ids)}: your traffic still uses ${i.model_id ? model : 'your current model'}.`, action: 'Copy config change' };
    case 'refresh':
      return { sentence: `${ws}: your traffic has changed. A refreshed benchmark is ready to accept.`, action: 'Review the changes' };
    case 'new_workload':
      return { sentence: `${i.ref ?? 'New workload'}: a new kind of request, ${pctText(i.pct ?? 0)} of today's traffic since ${fmtDate(i.at)}. Name it to start testing.`, action: 'Name it' };
    case 'invite_pending':
      return { sentence: `${i.ref ?? 'A reviewer'} has not accepted the invite to review ${ws}.`, action: 'Resend invite' };
    case 'budget':
      return { sentence: `This month's testing budget is used up. ${have(i.count ?? 0, 'test runs are', 'test run is')} waiting.`, action: 'Budget settings' };
    case 'source_issue':
      return { sentence: `${i.ref ?? 'A source'}: no requests for ${fmtCount(i.count ?? 0)} hours.`, action: 'Traffic' };
    case 'add_key':
      return { sentence: `Add ${providerKey(i.ref)} key to test ${model}.`, action: 'Provider keys' };
  }
}

/** One sentence per change (§6.4). For price and retirement items `ref` is the watch event; its date comes from ctx. */
export function changeText(i: ChangeItem, ctx: PlainContext = {}): string {
  const nm = ctx.names ?? ((id: string) => id);
  const model = i.model_ids[0] ? nm(i.model_ids[0]) : 'A model';
  const ws = names3(i.workload_ids);
  const f = i.figures;
  const eff = i.ref && ctx.eventDate ? ctx.eventDate(i.ref) : null;
  const on = eff ? ` on ${fmtDate(eff)}` : '';
  switch (i.kind) {
    case 'model_released': {
      const tested = (f.switch ?? 0) + (f.not_enough_evidence ?? 0) + (f.dont_switch ?? 0);
      return tested
        ? `${model} was released. Tested on ${fmtCount(tested)} workloads: ${fmtCount(f.switch ?? 0)} switch, ${fmtCount(f.not_enough_evidence ?? 0)} not enough evidence, ${fmtCount(f.dont_switch ?? 0)} don't switch.`
        : `${model} was released. Not tested on your workloads yet.`;
    }
    case 'price_change':
      return f.ratio === 2 ? `${model} doubles in price${on}.` : `${model} changes price${on}.`;
    case 'retirement_announced':
      return eff ? `${model} retires${on}.` : `${model} will be retired.`;
    case 'tested':
      return `Tested ${model} on ${have(i.workload_ids.length, 'workloads', 'workload')}: ${fmtDollars(f.usd ?? 0)} on your keys.`;
    case 'decision_recorded':
      return `Decision recorded: ${have(i.workload_ids.length, 'workloads move', 'workload moves')} to ${listJoin(i.model_ids.map(nm))}.`;
    case 'benchmark_refreshed':
      return `${ws}: benchmark refreshed to v${f.version ?? ''} to match your traffic.`;
    case 'workload_found':
      return `New workload found: ${i.ref ?? ws}.`;
    case 'traffic_changing':
      return `${ws}: traffic is changing; the benchmark still matches ${pctText(f.pct ?? 0)} of it.`;
  }
}

/** Limit words for a result (docs/12 §3.1), short form for the Detailed third line. */
export function cellQualifiers(run: Run, replayLevel?: string): string[] {
  const q: string[] = [];
  if (run.calibration_mode === 'judge_only') q.push('not checked by a person yet');
  if (replayLevel === 'step-level') q.push('tested one step at a time');
  if (run.cached) q.push('reused from earlier tests');
  return q;
}


const PROVIDER_NAMES: Record<string, string> = { anthropic: 'Anthropic', openai: 'OpenAI', google: 'Google', bedrock: 'Bedrock', vertex: 'Vertex AI', azure: 'Azure' };
/** "an Anthropic", "a Google", "a provider": the provider's proper name with the right article. */
function providerKey(ref: string | null | undefined): string {
  if (!ref) return 'a provider';
  const name = PROVIDER_NAMES[ref.toLowerCase()] ?? ref;
  return `${/^[aeiou]/i.test(name) ? 'an' : 'a'} ${name}`;
}

// ---- Home short forms (glance first, sentence second). The full sentences above stay one step away.

/** The status chip's word per workload: "Retires in 55 days", "Better option", "Needs review", … */
export function statusLabel(s: WorkloadStatus): string {
  switch (s.kind) {
    case 'decided': return 'Decision recorded';
    case 'retiring': return (s.days_left ?? 0) === 1 ? 'Retires in 1 day' : `Retires in ${fmtCount(s.days_left ?? 0)} days`;
    case 'better_option': return 'Better option';
    case 'needs_review': return 'Needs review';
    case 'right_model': return 'On the right model';
    case 'no_results': return 'No results yet';
  }
}

/** A recommendation in a few words. `model` is set apart (mono) by the screen; `text` is the whole phrase. */
export interface ShortRecommendation { verb: string; model: string | null; note: string | null; text: string }

/** "Move to claude-haiku-5-5", "Review 18 cases", "Stay on gpt-5.4", with an optional note under it. */
export function recommendation(s: WorkloadStatus, names: (contenderId: string) => string): ShortRecommendation {
  const model = s.model_id ? names(s.model_id) : null;
  const unsettled = s.unsettled_model_id && s.unsettled_saving_usd != null
    ? `${names(s.unsettled_model_id)} could save ${aboutDollars(s.unsettled_saving_usd)} a month` : null;
  const left = s.reviews_left ?? 0;
  const make = (verb: string, m: string | null, note: string | null): ShortRecommendation =>
    ({ verb, model: m, note, text: m ? `${verb} ${m}` : verb });
  switch (s.kind) {
    case 'decided':
      return make(s.traffic_still_on_current ? 'Apply the switch to' : 'Moving to', model,
        `recorded by ${s.approver ?? 'an approver'}${s.decided_on ? ` on ${fmtDate(s.decided_on)}` : ''}`);
    case 'retiring': {
      if (s.tag === 'best available') return make('Move to', model, 'best available');
      const reviewable = !!unsettled && s.review_model_id === s.unsettled_model_id && left > 0;
      if (reviewable) return make(`Review ${fmtCount(left)} cases`, null, unsettled);
      return make('Closest option:', model, 'no model is proven as good yet');
    }
    case 'better_option':
      return make('Move to', model, unsettled ? `${unsettled}, but can't tell yet` : null);
    case 'needs_review':
      return make(left > 0 ? `Review ${fmtCount(left)} cases` : 'Needs more test cases', null,
        model ? `${model} could save ${aboutDollars(savingOf(s))} a month` : null);
    case 'right_model':
      return make('Stay on', names(s.current_contender_id), null);
    case 'no_results':
      return make('Wait for the first test run', null, null);
  }
}

/**
 * The answer as a headline (Home H1 answer): "3 of 6 workloads must move before 2027-01-28". Picks the most urgent
 * fact; homeSummary gives every part as a sentence.
 */
export function homeHeadline(d: Dashboard): string {
  const ws = d.workloads;
  const n = ws.length;
  if (!n) return 'No workloads yet';
  const count = (k: WorkloadStatus['kind']) => ws.filter((w) => w.kind === k).length;
  const of = (k: number) => (k === n ? (n === 1 ? 'Your workload' : `All ${fmtCount(n)} workloads`) : `${fmtCount(k)} of ${fmtCount(n)} workloads`);
  const one = (k: number) => k === 1;
  const retiring = ws.filter((w) => w.kind === 'retiring').sort((a, b) => (a.retires_on ?? '').localeCompare(b.retires_on ?? ''));
  if (retiring.length) return `${of(retiring.length)} must move before ${fmtDate(retiring[0]!.retires_on ?? '')}`;
  const better = count('better_option');
  if (better) return `${of(better)} can move to a cheaper model`;
  const review = count('needs_review');
  if (review) return `${of(review)} ${one(review) ? 'needs' : 'need'} your review`;
  const decided = count('decided');
  if (decided) return `${of(decided)} ${one(decided) ? 'has' : 'have'} a decision recorded`;
  const right = count('right_model');
  if (right) return right === n ? (n === 1 ? 'You are on the right model' : `All ${fmtCount(n)} workloads are on the right model`) : `${of(right)} are on the right model`;
  return 'No results yet';
}

/** One line per needs-you item: a title of a few words and a short detail. needsYouText gives the full sentence. */
export function needsYouShort(i: NeedsYouItem, ctx: PlainContext = {}): { title: string; detail: string | null } {
  const nm = ctx.names ?? ((id: string) => id);
  const ws = names3(i.workload_ids);
  const model = i.model_id ? nm(i.model_id) : null;
  switch (i.kind) {
    case 'review': {
      const left = i.count ?? 0;
      const who = i.ref && ctx.reviewer ? ctx.reviewer(i.ref) : null;
      return { title: `Finish reviewing ${ws}`, detail: `${fmtCount(left)} of ${fmtCount(i.total ?? left)} cases left${who ? ` · ${who}` : ''}` };
    }
    case 'decision':
      return { title: 'Record a decision', detail: model ? `${ws}: ${model} is as good` : ws };
    case 'apply_decision':
      return { title: 'Apply the recorded switch', detail: `${ws} still ${i.workload_ids.length === 1 ? 'uses' : 'use'} ${model ?? 'your current model'}` };
    case 'refresh':
      return { title: 'Accept a refreshed benchmark', detail: `${ws}: your traffic has changed` };
    case 'new_workload':
      return { title: 'Name a new workload', detail: `${i.ref ?? 'New workload'} · ${pctText(i.pct ?? 0)} of today's traffic` };
    case 'invite_pending':
      return { title: 'Resend a review invite', detail: `${i.ref ?? 'A reviewer'} · ${ws}` };
    case 'budget':
      return { title: 'Testing budget used up', detail: `${have(i.count ?? 0, 'test runs', 'test run')} waiting` };
    case 'source_issue':
      return { title: 'Check a source', detail: `${i.ref ?? 'A source'}: no requests for ${fmtCount(i.count ?? 0)} hours` };
    case 'add_key':
      return { title: `Add ${providerKey(i.ref)} key`, detail: model ? `to test ${model}` : null };
  }
}

// ---- v4 (docs/13 §3, §4, §2.5, §5.1): speed, the rate-limit check and cost intelligence. Speed and money sit
// beside the answer; they never change it. Every figure is the slowest 5% unless it says "typical".

/** `310 ms` under a second, `1.4 s` under ten, `12 s` above. */
export function fmtMs(ms: number): string {
  const a = Math.abs(ms);
  if (a < 1000) return `${Math.round(a)} ms`;
  if (a < 10000) return `${(Math.round(a / 100) / 10).toFixed(1)} s`;
  return `${Math.round(a / 1000)} s`;
}

export interface SpeedLimit { kind: 'first_word' | 'whole'; ms: number }

/** The workload's speed limit: on time to first word when set, else on the whole answer. */
export function speedLimitOf(w: Pick<Workload, 'latency_slo_ttft_ms' | 'latency_slo_total_ms'>): SpeedLimit | null {
  if (w.latency_slo_ttft_ms != null) return { kind: 'first_word', ms: w.latency_slo_ttft_ms };
  if (w.latency_slo_total_ms != null) return { kind: 'whole', ms: w.latency_slo_total_ms };
  return null;
}

type Lat = NonNullable<Run['latency']>;
type LimitW = Pick<Workload, 'latency_slo_ttft_ms' | 'latency_slo_total_ms'>;

/** The limit a run breaks, or null. `exceeds_slo` is the engine's call; the figures say which limit. */
export function brokenLimit(lat: Lat, w: LimitW): SpeedLimit | null {
  if (!lat.exceeds_slo) return null;
  if (w.latency_slo_ttft_ms != null && lat.ttft_p95_ms != null && lat.ttft_p95_ms > w.latency_slo_ttft_ms) return { kind: 'first_word', ms: w.latency_slo_ttft_ms };
  if (w.latency_slo_total_ms != null && lat.total_p95_ms > w.latency_slo_total_ms) return { kind: 'whole', ms: w.latency_slo_total_ms };
  return speedLimitOf(w);
}

/**
 * Speed change in words: `310 ms faster` · `1.4 s slower` · `about the same speed` (under 50 ms), plus
 * ` (over your 800 ms limit)` when the run breaks the workload's speed limit. Measured on the limit's figure when one
 * is set, else on time to first word when the workload streams, else on the whole answer.
 */
export function speedWords(lat: Lat, w: LimitW): string {
  const broken = brokenLimit(lat, w);
  const kind = (broken ?? speedLimitOf(w))?.kind ?? (lat.delta_ttft_p95_ms != null ? 'first_word' : 'whole');
  const d = kind === 'first_word' ? (lat.delta_ttft_p95_ms ?? lat.delta_total_p95_ms) : lat.delta_total_p95_ms;
  const base = Math.abs(d) < 50 ? 'about the same speed' : d < 0 ? `${fmtMs(d)} faster` : `${fmtMs(d)} slower`;
  return broken ? `${base} (over your ${fmtMs(broken.ms)} limit)` : base;
}

/** `42% cheaper · 310 ms faster`; just the cost words when speed was not measured. */
export function costSpeed(costDeltaPct: number | null, lat: Lat | undefined, w: LimitW): string {
  return lat ? `${costWords(costDeltaPct)} · ${speedWords(lat, w)}` : costWords(costDeltaPct);
}

/**
 * The flag on a model that passes on quality but cannot carry the traffic, which also leaves it out of the
 * cheapest-proven-move totals unless the user includes it:
 * "Good enough on quality, but too slow for your 600 ms limit". Null otherwise, and for any answer but switch.
 */
export function speedFlag(run: Pick<Run, 'verdict' | 'latency' | 'quota_check'> | null | undefined, w: LimitW): string | null {
  if (!run || run.verdict !== 'switch') return null;
  const broken = run.latency ? brokenLimit(run.latency, w) : null;
  if (broken) return `Good enough on quality, but too slow for your ${fmtMs(broken.ms)} limit`;
  if (run.quota_check?.status === 'exceeds') return 'Good enough on quality, but your peak traffic is over its rate limit';
  return null;
}

/** The flag in a few words, for the Compare cell's third line: "too slow for your 600 ms limit". */
export function speedFlagShort(run: Pick<Run, 'verdict' | 'latency' | 'quota_check'> | null | undefined, w: LimitW): string | null {
  const f = speedFlag(run, w);
  return f ? f.replace(/^Good enough on quality, but /, '').replace('your peak traffic is over its rate limit', 'peak traffic over its rate limit') : null;
}

/** `1.4 million` · `250,000`: tokens a minute. */
export function fmtTokens(n: number): string {
  return n >= 1_000_000 ? `${Math.round(n / 100_000) / 10} million` : fmtCount(n);
}

/** The rate-limit check in one sentence, only when it is tight or exceeded. */
export function rateLimitSentence(q: Run['quota_check']): string | null {
  if (!q || q.status === 'ok') return null;
  const peak = `your peak traffic, ${fmtTokens(q.peak_tpm)} tokens a minute,`;
  if (q.endpoint_tpm_limit == null) {
    return `Rate-limit check: ${peak} may be over this model's limit. Check the limit with the provider before switching.`;
  }
  const lim = fmtTokens(q.endpoint_tpm_limit);
  if (q.status === 'exceeds') {
    return `Rate-limit check: ${peak} is over this model's limit of ${lim} a minute. Ask the provider for a higher limit or reserved capacity before switching.`;
  }
  const pct = Math.round((q.peak_tpm / q.endpoint_tpm_limit) * 100);
  return `Rate-limit check: ${peak} uses ${pct}% of this model's limit of ${lim} a minute. Ask the provider for more room before switching.`;
}

/** The full speed figures, for "Show the numbers". `current` is the current model's slowest 5%. */
export function speedNumbers(lat: Lat, w: LimitW, current?: Workload['baseline_latency'] | null): string[] {
  const out: string[] = [];
  const cur = (ms: number | null | undefined) => (ms != null ? `; your current model ${fmtMs(ms)}` : '');
  if (lat.ttft_p50_ms != null && lat.ttft_p95_ms != null) {
    out.push(`Time to first word: typical ${fmtMs(lat.ttft_p50_ms)}, slowest 5% ${fmtMs(lat.ttft_p95_ms)}${cur(current?.ttft_p95_ms)}.`);
  }
  out.push(`Whole answer: typical ${fmtMs(lat.total_p50_ms)}, slowest 5% ${fmtMs(lat.total_p95_ms)}${cur(current?.total_p95_ms)}.`);
  if (lat.tps_p50 != null) out.push(`Writes about ${fmtCount(Math.round(lat.tps_p50))} tokens a second.`);
  const lim = speedLimitOf(w);
  if (lim) out.push(`Speed limit: ${fmtMs(lim.ms)} ${lim.kind === 'first_word' ? 'to first word' : 'for the whole answer'}, slowest 5%.`);
  return out;
}

/** Ratios from 1.2× count as notable (docs/13 §4.3). */
export const NOTABLE_TOKEN_RATIO = 1.2;

/**
 * The token count difference in one sentence, when the model uses notably more tokens on the same test cases:
 * "List price is 25% lower per million tokens, but this model uses 1.6× as many tokens on your traffic: net 20% pricier."
 */
export function tokenCountSentence(ratio: number | undefined, costDeltaPct: number | null, model: Pick<Contender, 'input_price_per_m'>, current: Pick<Contender, 'input_price_per_m'>): string | null {
  if (ratio == null || ratio < NOTABLE_TOKEN_RATIO) return null;
  const x = `${(Math.round(ratio * 10) / 10).toFixed(1)}×`;
  const list = current.input_price_per_m > 0 ? Math.round((model.input_price_per_m / current.input_price_per_m - 1) * 100) : 0;
  if (list <= -2 && costDeltaPct != null && costDeltaPct > list) {
    return `List price is ${Math.abs(list)}% lower per million tokens, but this model uses ${x} as many tokens on your traffic: net ${costWords(costDeltaPct)}.`;
  }
  return `This model uses ${x} as many tokens as your current model on the same test cases.`;
}

/** One savings hint: the fixture's plain summary and its monthly figure ("saves about $3,800 a month"). */
export function hintText(h: { summary: string; estimated_monthly_saving_usd: number | null }): { text: string; money: string | null } {
  const s = h.estimated_monthly_saving_usd;
  const text = end(plainWords(h.summary));
  // Skip the figure when the summary already says it.
  const said = s != null && text.includes(fmtDollars(s));
  return { text, money: s != null && s >= 1 && !said ? moneyWords(s) : null };
}

/** Savings hints worth showing, largest saving first; warnings (no saving) after. */
export function sortHints<T extends { estimated_monthly_saving_usd: number | null }>(hints: T[]): T[] {
  return [...hints].sort((a, b) => (b.estimated_monthly_saving_usd ?? -1) - (a.estimated_monthly_saving_usd ?? -1));
}

/** The post-switch check on a recorded decision: a short head and the plain sentence. */
export function verificationText(v: { status: 'verified' | 'prediction_missed' | 'pending'; summary: string }): { head: string; text: string } {
  const head = v.status === 'verified' ? 'Verified after the move' : v.status === 'prediction_missed' ? 'Live results differ from the benchmark' : 'Checking after the move';
  return { head, text: end(plainWords(v.summary)) };
}

/** "Checked against 8 direct reviews and 112 reviews from similar workloads". */
export function pooledReviewsWords(direct: number, pooled: number): string {
  return `Checked against ${fmtCount(direct)} direct ${direct === 1 ? 'review' : 'reviews'} and ${fmtCount(pooled)} ${pooled === 1 ? 'review' : 'reviews'} from similar workloads`;
}
