import { describe, expect, it } from 'vitest';
import type { Scenario } from '@fixtures/types';
import { changeText, homeSummary, needsYouText, plainResult, statusText, type PlainText } from './plain';
import { plainInputFor } from './plainInput';
import { costPhrase, costWords, daysLeft, fmtPct, moneyWords, rangeWords, runCostPct } from './format';
import { METHOD_TERMS, NEVER_TERMS, TERMS, term } from './terms';
import { retireTag } from './verdict';

const files = import.meta.glob<Scenario>('../../../fixtures/data/*.json', { import: 'default', eager: true });
const scenarios = Object.entries(files).filter(([k]) => !k.endsWith('models.json')).map(([, s]) => s);
const sc = (id: string) => scenarios.find((s) => s.id === id)!;

/** The input a screen builds for one result, with the facts only the summary needs left to the caller. */
function input(s: Scenario, workloadId: string, modelId: string, extra: Partial<Parameters<typeof plainInputFor>[0]> = {}) {
  const snap = s.snapshots[s.snapshots.length - 1]!;
  const w = s.workloads.find((x) => x.id === workloadId)!;
  const bench = s.benches.find((b) => b.id === w.current_bench_id)!;
  const run = snap.runs.find((r) => r.bench_id === bench.id && r.contender_id === modelId) ?? null;
  const c = (id: string) => s.contenders.find((x) => x.id === id)!;
  const rk = snap.rankings.find((r) => r.workload_id === w.id);
  const tag = w.baseline_retires_on && rk?.best_contender_id === modelId
    ? retireTag(run?.verdict, snap.runs.filter((r) => r.bench_id === bench.id).map((r) => r.verdict)) : null;
  return plainInputFor({ snapshot: snap, run, bench, workload: w, model: c(modelId), current: c(w.baseline_contender_id), asOf: s.as_of,
    tag, assignments: s.review_assignments, ...extra });
}

describe('§3.7 golden strings', () => {
  const live = sc('live-capture');

  it('#1 card-dispute × gemma-4-27b-it, cell', () => {
    const p = plainResult(input(live, 'card-dispute', 'gemma-4-27b-it'));
    expect(p.cell[0]).toBe("Don't switch");
    expect(p.cost).toBe('89% cheaper');
    expect(p.cell[1]).toBe('Worse than your current model');
    expect(p.cell[2]).toBe('11 of 600 fail dispute disclosure');
  });

  it('#2 card-dispute × gemma-4-27b-it, summary', () => {
    expect(plainResult(input(live, 'card-dispute', 'gemma-4-27b-it')).summary).toBe(
      'Worse than your current model. Breaks the dispute disclosure rule in 11 of 600 test cases; the AI judge preferred your current model in 50 more. 89% cheaper.');
  });

  it('#3 card-dispute × claude-haiku-5-5, cell', () => {
    const p = plainResult(input(live, 'card-dispute', 'claude-haiku-5-5'));
    expect(p.cell[0]).toBe('Switch');
    expect(p.tag).toBe('best available');
    expect(p.cost).toBe('48% pricier');
    expect(p.cell[1]).toBe('As good as your current model');
    expect(p.cell[2]).toBe('');
  });

  it('#4 card-dispute × gemini-3.5-flash-lite, cell', () => {
    const p = plainResult(input(live, 'card-dispute', 'gemini-3.5-flash-lite'));
    expect(p.cell[0]).toBe('Not enough evidence');
    expect(p.cost).toBe('49% cheaper');
    expect(p.cell[1]).toBe("Can't tell yet");
    expect(p.cell[2]).toBe('needs more test cases');
  });

  it('#5 card-dispute × gemini-3.5-flash-lite, ShowNumbers line 1', () => {
    expect(plainResult(input(live, 'card-dispute', 'gemini-3.5-flash-lite')).numbers.lines[0]).toBe(
      '−1.9 quality points: likely between 4.0 points worse and 0.1 points better [−4.0, +0.1].');
  });

  it('#6 loan-eligibility × gemma-4-27b-it, summary', () => {
    expect(plainResult(input(live, 'loan-eligibility', 'gemma-4-27b-it')).summary).toBe(
      "Can't tell yet. Probably a little worse than your current model; not yet clear if by more than you allow. Review 18 cases to get an answer. 89% cheaper.");
  });

  const names = (id: string) => live.contenders.find((c) => c.id === id)?.label ?? id;
  const status = (id: string) => {
    const s = live.dashboard?.workloads.find((w) => w.workload_id === id);
    return s ? statusText(s, names) : null;
  };
  // #7–#10 need F's dashboard on live-capture; they run once it is there.
  it.runIf(!!live.dashboard)('#7 Home row service-booking', () => {
    expect(status('service-booking')).toMatchObject({ headline: 'Decision recorded',
      sentence: 'Move to qwen3.5-32b-instruct, recorded by lead.meera on 2026-12-02. Saves about $276 a month. Your traffic still uses gemini-3.6-flash.' });
  });
  it.runIf(!!live.dashboard)('#8 Home row card-dispute', () => {
    expect(status('card-dispute')).toMatchObject({ headline: 'Model retires in 55 days',
      sentence: "Move to claude-haiku-5-5 before 2027-01-28: as good as your current model, about $128 more a month. gemini-3.5-flash-lite could save about $130 a month, but can't tell yet." });
  });
  it.runIf(!!live.dashboard)('#9 Home row loan-eligibility', () => {
    expect(status('loan-eligibility')).toMatchObject({ headline: 'Model retires in 55 days',
      sentence: 'No model is proven as good yet. Closest option: claude-haiku-5-5, about $236 more a month. gemma-4-27b-it could save about $433 a month: 18 reviews left could settle it.' });
  });
  it.runIf(!!live.dashboard)('#10 Home summary', () => {
    expect(homeSummary(live.dashboard!, names)).toBe(
      'Of your 6 workloads: 3 have a decision recorded; 3 must move before gemini-3.6-flash retires on 2027-01-28.');
  });
});

describe('summary extras', () => {
  const live = sc('live-capture');
  it('adds stopping early and what was left out of testing as their own sentences', () => {
    const p = plainResult(input(live, 'card-dispute', 'gemma-4-27b-it', { earlyStop: true, sources: live.sources }));
    expect(p.summary.startsWith('Worse than your current model. Breaks the dispute disclosure rule')).toBe(true);
    expect(p.summary).toContain('Stopped early: the answer was clear after 600 of 1,500 test cases.');
    expect(p.summary).toContain('1.2% of requests left out of testing: ');
    expect(p.numbers.lines[2]).toBe('Test cases: 600 of 1,500, stopped early when the answer was clear.');
  });
  it('a retiring row’s recommended model says the retirement; a switch with a rule failure says what to watch', () => {
    const p = plainResult(input(live, 'card-dispute', 'claude-haiku-5-5'));
    expect(p.summary).toBe('As good as your current model. Costs 48% more. Watch for: breaks the dispute disclosure rule in 3 of 600 test cases. '
      + 'gemini-3.6-flash retires on 2027-01-28, in 55 days. Staying is not an option.');
  });
  it('ShowNumbers lines', () => {
    const p = plainResult(input(live, 'card-dispute', 'gemini-3.5-flash-lite'));
    expect(p.numbers.lines).toEqual([
      '−1.9 quality points: likely between 4.0 points worse and 0.1 points better [−4.0, +0.1].',
      'Allowed drop: 2 points (strict).',
      'Test cases: 1,500.',
      'Normal run-to-run variation of your current model: −2.0 [−8.8, +4.8] on 50 test cases.',
      'Checked against 50 reviews; the AI judge agrees with reviewers on 86%.',
      'Time to first word: typical 260 ms, slowest 5% 440 ms; your current model 640 ms.',
      'Whole answer: typical 550 ms, slowest 5% 720 ms; your current model 1.0 s.',
      'Writes about 275 tokens a second.',
    ]);
    // docs/13 §3.1: speed sits beside cost, in words.
    expect(p.speed).toBe('200 ms faster');
    expect(p.flag).toBeNull();
    expect(p.numbers.measured).toBe('Paired comparison on the same test cases. Likely ranges at the 98.1% level, widened because 24 results were compared at once (false discovery rate 0.05).');
  });
});

describe('building blocks (§3.1)', () => {
  it('cost words', () => {
    expect(costWords(-1.4)).toBe('about the same cost');
    expect(costWords(1.4)).toBe('about the same cost');
    expect(costWords(1.5)).toBe('2% pricier');
    expect(costWords(-48.71)).toBe('49% cheaper');
    expect(costWords(47.98)).toBe('48% pricier');
  });
  it('money words', () => {
    expect(moneyWords(276.2)).toBe('saves about $276 a month');
    expect(moneyWords(-128)).toBe('about $128 more a month');
    expect(moneyWords(0.4)).toBe('about the same cost');
    expect(moneyWords(4257)).toBe('saves about $4,257 a month');
  });
  it('range words', () => {
    expect(rangeWords(-12.59, -4.14)).toBe('likely between 4.1 and 12.6 points worse');
    expect(rangeWords(-4.02, 0.14)).toBe('likely between 4.0 points worse and 0.1 points better');
    expect(rangeWords(0.3, 2.1)).toBe('likely between 0.3 and 2.1 points better');
  });
  it('days left', () => {
    expect(daysLeft('2026-12-04T10:00:00Z', '2027-01-28')).toBe(55);
  });
  it('non-result states', () => {
    const live = sc('live-capture');
    const base = input(live, 'card-dispute', 'gemma-4-27b-it');
    expect(plainResult({ ...base, run: null, held: { estimate_usd: 4.2, held_at: '2026-12-02T00:00:00Z' } }).cell)
      .toEqual(['Waiting for budget', 'Testing budget used up', 'estimate $4 · since 2026-12-02']);
    expect(plainResult({ ...base, run: null, error: 'endpoint answered 401' }).cell).toEqual(['No result', 'endpoint answered 401', 'open to see the fix']);
    expect(plainResult({ ...base, running: { done: 148, total: 600 } }).cell).toEqual(['Testing', '', '148 of 600 test cases']);
    expect(plainResult({ ...base, run: null }).cell[0]).toBe('Not tested on this benchmark');
  });
});

/** Whole-word, case-insensitive hits of the §10.3 list (never ∪ method) in a Simple string. */
const BANNED = [...NEVER_TERMS, ...METHOD_TERMS, 'candidates', 'contenders', 'intervals', 'cells', 'labels', 'labelled', 'verdicts', 'confidence', 'FDR'];
function hits(text: string): string[] {
  return BANNED.filter((w) => {
    const esc = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^a-z0-9-])${esc}($|[^a-z0-9-])`, 'i').test(text);
  });
}
const simpleText = (p: PlainText) => [p.word, p.tag ?? '', p.headline, p.reason ?? '', p.next ?? '', p.cost, p.money ?? '', ...p.limits, ...p.cell, p.summary].join(' \n ');

describe('every run and status in every scenario (§10.3 templates)', () => {
  for (const s of scenarios) {
    it(`${s.id}: no listed word in any Simple output`, () => {
      for (const snap of s.snapshots) {
        for (const run of snap.runs) {
          const bench = s.benches.find((b) => b.id === run.bench_id)!;
          const w = s.workloads.find((x) => x.id === bench.workload_id)!;
          const c = (id: string) => s.contenders.find((x) => x.id === id)!;
          const i = plainInputFor({ snapshot: snap, run, bench, workload: w, model: c(run.contender_id), current: c(w.baseline_contender_id),
            asOf: s.as_of, assignments: s.review_assignments, earlyStop: true, sources: s.sources });
          const p = plainResult(i);
          expect(hits(simpleText(p)), `${run.id}: ${simpleText(p)}`).toEqual([]);
          expect(p.word).toMatch(/^(Switch|Don't switch|Not enough evidence)$/);
        }
      }
      const names = (id: string) => s.contenders.find((c) => c.id === id)?.label ?? id;
      for (const st of s.dashboard?.workloads ?? []) {
        const t = statusText(st, names);
        expect(hits(`${t.headline} ${t.sentence} ${t.action}`)).toEqual([]);
      }
      for (const n of s.dashboard?.needs_you ?? []) expect(hits(needsYouText(n).sentence)).toEqual([]);
      for (const ch of s.dashboard?.changes ?? []) expect(hits(changeText(ch))).toEqual([]);
      if (s.dashboard) expect(hits(homeSummary(s.dashboard, names))).toEqual([]);
    });
  }
});

describe('needs you and changes (§6.4)', () => {
  const live = sc('live-capture');
  const d = live.dashboard;
  it.runIf(!!d)('reads with and without lookups', () => {
    const ny = (id: string) => d!.needs_you.find((x) => x.id === id)!;
    const ch = (id: string) => d!.changes.find((x) => x.id === id)!;
    const ctx = {
      reviewer: (a: string) => live.review_assignments?.find((x) => x.id === a)?.reviewer ?? null,
      eventDate: (e: string) => live.watch_events.find((x) => x.id === e)?.effective_on ?? null,
    };
    expect(needsYouText(ny('ny-review-asg-loan-v2-gemma'), ctx).sentence).toBe('Finish reviewing loan-eligibility: 18 of 60 cases left, due 2026-12-08 (reviewer.zoya).');
    expect(needsYouText(ny('ny-review-asg-loan-v2-gemma')).sentence).toBe('Finish reviewing loan-eligibility: 18 of 60 cases left, due 2026-12-08.');
    expect(needsYouText(ny('ny-apply-so-2026-12-02-1')).sentence).toBe('Apply the recorded switch for service-booking, upi-failure and emi-query: your traffic still uses gemini-3.6-flash.');
    expect(needsYouText(ny('ny-new-fastag-recharge')).sentence).toBe("fastag-recharge: a new kind of request, 3% of today's traffic since 2026-12-02. Name it to start testing.");
    expect(changeText(ch('chg-price-evt-gflash-reprice-gemini-3.6-flash'), ctx)).toBe('gemini-3.6-flash doubles in price on 2027-01-01.');
    expect(changeText(ch('chg-price-evt-gflash-reprice-gemini-3.6-flash'))).toBe('gemini-3.6-flash doubles in price.');
    expect(changeText(ch('chg-retire-evt-gflash-retire'), ctx)).toBe('gemini-3.6-flash retires on 2027-01-28.');
    expect(changeText(ch('chg-found-fastag-recharge'))).toBe('New workload found: fastag-recharge.');
  });
});

describe('unknown cost (no price for the model)', () => {
  const live = sc('live-capture');
  const names = (id: string) => id;
  it('reads as unknown, never as about the same', () => {
    for (const v of [null, undefined, Number.NaN]) {
      expect(costWords(v)).toBe('cost unknown');
      expect(costPhrase(v)).toBe('cost unknown');
      expect(moneyWords(v)).toBe('cost unknown');
      expect(fmtPct(v)).toBe('unknown');
    }
    expect(costWords(0)).toBe('about the same cost');
  });
  it('a result without a cost figure says so in the cell and the summary', () => {
    const i = input(live, 'card-dispute', 'gemma-4-27b-it');
    const p = plainResult({ ...i, run: { ...i.run!, cost_delta_pct: null as unknown as number }, monthly: null });
    expect(p.cost).toBe('cost unknown');
    expect(p.summary).toContain('Cost unknown.');
    expect(p.summary).not.toContain('about the same');
  });
  it('a run whose price is not known shows cost unknown, not its placeholder 0%', () => {
    const i = input(live, 'card-dispute', 'gemma-4-27b-it');
    const p = plainResult({ ...i, run: { ...i.run!, cost_delta_pct: 0, price_known: false }, monthly: null });
    expect(p.cost).toBe('cost unknown');
    expect(p.summary).toContain('Cost unknown.');
    expect(p.summary).not.toContain('about the same');
    expect(runCostPct({ cost_delta_pct: -12, price_known: true })).toBe(-12);
    expect(runCostPct({ cost_delta_pct: -12 })).toBe(-12);
  });
  it('a model with no monthly figure is not shown as saving nothing', () => {
    const i = input(live, 'card-dispute', 'gemma-4-27b-it');
    const p = plainResult({ ...i, monthly: { now_usd: 1200, model_usd: null as unknown as number } });
    expect(p.money).toBe('cost unknown');
    const w = live.dashboard!.workloads[0]!;
    const better = statusText({ ...w, kind: 'better_option', model_id: 'gemma-4-27b-it', monthly_model_usd: null, unsettled_model_id: null }, names);
    expect(better.headline).toBe('Better option found: cost unknown');
    expect(better.sentence).toBe('gemma-4-27b-it is as good as your current model; its cost is unknown.');
    const review = statusText({ ...w, kind: 'needs_review', model_id: 'gemma-4-27b-it', monthly_model_usd: null }, names);
    expect(review.sentence).toMatch(/^gemma-4-27b-it could save an unknown amount a month, but can't tell yet\./);
  });
});

describe('terms', () => {
  it('has every term with a tooltip and an anchor', () => {
    expect(Object.keys(TERMS)).toHaveLength(29);
    for (const t of Object.values(TERMS)) {
      expect(t.tooltip.length).toBeGreaterThan(0);
      expect(t.anchor).toMatch(/^[a-z-]+$/);
      expect(hits(`${t.label} ${t.tooltip}`)).toEqual([]);
    }
    expect(term('likely_range').label).toBe('likely range');
  });
});
