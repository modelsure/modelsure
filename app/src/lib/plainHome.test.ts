// Home short forms (docs/12 §6.2, glance layer): exact strings on the scenarios that have a dashboard.
import { describe, expect, it } from 'vitest';
import type { Scenario } from '@fixtures/types';
import { homeHeadline, needsYouShort, recommendation, statusLabel } from './plain';
import { findWords } from '../../../scripts/check-plain.mjs';

const files = import.meta.glob<Scenario>('../../../fixtures/data/*.json', { import: 'default', eager: true });
const scenarios = Object.entries(files).filter(([k]) => !k.endsWith('models.json')).map(([, s]) => s);
const sc = (id: string) => scenarios.find((s) => s.id === id)!;
const names = (id: string) => id;

describe('Home headline', () => {
  it('names the most urgent fact', () => {
    expect(homeHeadline(sc('live-capture').dashboard!)).toBe('3 of 6 workloads must move before 2027-01-28');
    expect(homeHeadline(sc('fleet-cost').dashboard!)).toBe('All 24 workloads must move before 2027-01-28');
    expect(homeHeadline(sc('first-run').dashboard!)).toBe('Your workload must move before 2027-01-14');
    expect(homeHeadline(sc('onboarding').dashboard!)).toBe('1 of 3 workloads can move to a cheaper model');
    expect(homeHeadline(sc('agent-tools').dashboard!)).toBe('Your workload can move to a cheaper model');
  });
  it('covers the calm cases', () => {
    const d = sc('onboarding').dashboard!;
    const right = { ...d, workloads: d.workloads.map((w) => ({ ...w, kind: 'right_model' as const })) };
    expect(homeHeadline(right)).toBe('All 3 workloads are on the right model');
    expect(homeHeadline({ ...d, workloads: [] })).toBe('No workloads yet');
  });
});

describe('Workload row short forms', () => {
  const d = sc('live-capture').dashboard!;
  const w = (id: string) => d.workloads.find((x) => x.workload_id === id)!;
  it('status labels', () => {
    expect(statusLabel(w('loan-eligibility'))).toBe('Retires in 55 days');
    expect(statusLabel(w('service-booking'))).toBe('Decision recorded');
    expect(sc('onboarding').dashboard!.workloads.map(statusLabel)).toEqual(['Better option', 'Needs review', 'On the right model']);
  });
  it('recommendations in a few words', () => {
    expect(recommendation(w('loan-eligibility'), names)).toEqual({
      verb: 'Review 18 cases', model: null, note: 'gemma-4-27b-it could save about $433 a month', text: 'Review 18 cases' });
    expect(recommendation(w('card-dispute'), names).text).toBe('Move to claude-haiku-5-5');
    expect(recommendation(w('card-dispute'), names).note).toBe('best available');
    expect(recommendation(w('service-booking'), names).text).toBe('Apply the switch to qwen3.5-32b-instruct');
    const o = sc('onboarding').dashboard!.workloads;
    expect(o.map((x) => recommendation(x, names).text)).toEqual(['Move to gpt-5.4-mini', 'Review 30 cases', 'Stay on gpt-5.4']);
    const closest = sc('forced-migration').dashboard!.workloads.find((x) => x.workload_id === 'contract-extraction')!;
    expect(recommendation(closest, names).text).toBe('Closest option: gpt-5.4@low');
  });
});

describe('Needs-you short forms', () => {
  it('one title and one detail per item', () => {
    const d = sc('live-capture').dashboard!;
    const reviewer = (id: string) => (id === 'asg-loan-v2-gemma' ? 'reviewer.zoya' : null);
    const byKind = Object.fromEntries(d.needs_you.map((i) => [i.kind, needsYouShort(i, { names, reviewer })]));
    expect(byKind.review).toEqual({ title: 'Finish reviewing loan-eligibility', detail: '18 of 60 cases left · reviewer.zoya' });
    expect(byKind.decision!.title).toBe('Record a decision');
    expect(byKind.apply_decision!.title).toBe('Apply the recorded switch');
    expect(byKind.new_workload!.detail).toBe("fastag-recharge · 3% of today's traffic");
  });
  it('every short form in every scenario is plain', () => {
    for (const s of scenarios) {
      const d = s.dashboard;
      if (!d) continue;
      const text = [homeHeadline(d), ...d.workloads.flatMap((w) => [statusLabel(w), recommendation(w, names).text, recommendation(w, names).note ?? '']),
        ...d.needs_you.flatMap((i) => { const x = needsYouShort(i, { names }); return [x.title, x.detail ?? '']; })];
      for (const t of text) expect(findWords(t, false), t).toEqual([]);
    }
  });
});
