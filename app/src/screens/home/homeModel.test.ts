import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Scenario } from '@fixtures/types';
import {
  bannerText, budgetText, comingEvents, eventWord, firstDue, fmtDelta, monthlyDelta, needsYouHref, plainCtx, recentChanges, relDays, requestSeries,
  sortNeedsYou, sortWorkloads, spendBars, spendLines, spendSeries, statusCounts, statusHref, trafficLine,
} from './homeModel';

const s = JSON.parse(readFileSync(new URL('../../../../fixtures/data/live-capture.json', import.meta.url), 'utf8')) as Scenario;
const d = s.dashboard!;
const names = (id: string) => id;

describe('Home on live-capture (docs/12 §6.2)', () => {
  it('banner: retirement and price change of the current model', () => {
    expect(bannerText(d, names)).toBe(
      'gemini-3.6-flash retires on 2027-01-28, in 55 days, and doubles in price on 2027-01-01, in 28 days. 6 of your workloads use it.');
  });

  it('spend sentences, with the range behind Show the numbers', () => {
    const { lines, range } = spendLines(d, names);
    expect(lines).toEqual([
      'You spend about $1,748 a month on these 6 workloads today.',
      'From 2027-01-01, gemini-3.6-flash doubles in price: about $3,495 a month if nothing moves.',
      'The decisions you recorded save about $529 a month.',
      'With the best proven model for each workload: about $1,661 a month.',
    ]);
    expect(range).toBe('With the best proven model for each workload: likely $1,495 to $1,827 a month.');
  });

  it('traffic and budget sentences', () => {
    expect(trafficLine(s.live!, s.capture!)).toBe('45,049 requests today. 3,767 kept in full for testing: 5% of requests, 20% on loan-eligibility.');
    expect(budgetText(s.budget!, s.live!.next_run)).toBe(
      '$32 of $600 used in December. The next run, Mon 2026-12-07, will use about $45. Stopping early saved $13 this month.');
  });

  it('charts: top workloads plus other, largest first; kept in full under counted only', () => {
    const sp = spendSeries(d.series!);
    expect(sp.length).toBe(6);
    expect(sp[0]!.id).toBe('loan-eligibility');
    const rq = requestSeries(d.series!);
    expect(rq[0]!.values[0]! + rq[1]!.values[0]!).toBe(d.series!.requests[0]);
  });

  it('needs you: oldest due first, each with the exact screen', () => {
    const items = sortNeedsYou(d.needs_you);
    expect(items[0]!.kind).toBe('review');
    expect(items.map((i) => needsYouHref(i).split('?')[0])).toContain('/sources/upi-failure');
    const refresh = items.find((i) => i.kind === 'refresh')!;
    expect(needsYouHref(refresh)).toContain('diff=upi-failure-v1..upi-failure-v2');
  });

  it('changes: last 14 days, newest first; statuses link to their action', () => {
    const c = recentChanges(d.changes, d.as_of);
    expect(c[0]!.id).toBe('chg-traffic-card-dispute');
    expect(c.length).toBe(d.changes.length);
    const loan = d.workloads.find((w) => w.workload_id === 'loan-eligibility')!;
    expect(statusHref(loan, d.spend.best_plan_id)).toMatch(/^\/review/);
    const card = d.workloads.find((w) => w.workload_id === 'card-dispute')!;
    expect(statusHref(card, d.spend.best_plan_id)).toBe('/matrix/cost?plan=recommended&signoff=1');
  });

  it('the plain context names the reviewer and the event date', () => {
    const ctx = plainCtx(names, s.review_assignments, s.watch_events);
    expect(ctx.reviewer!('asg-loan-v2-gemma')).toBe('reviewer.zoya');
    expect(ctx.eventDate!('evt-gflash-reprice')).toBe('2027-01-01');
  });

  it('glance: what is coming, nearest first, for the alert and the fourth figure', () => {
    const ev = comingEvents(d);
    expect(ev.map((e) => [e.kind, e.model_id, e.on.slice(0, 10), e.days, e.users])).toEqual([
      ['price', 'gemini-3.6-flash', '2027-01-01', 28, 6],
      ['retires', 'gemini-3.6-flash', '2027-01-28', 55, 6],
    ]);
    expect(ev.map(eventWord)).toEqual(['Doubles in price', 'Retires']);
  });

  it('rows: most urgent first, with the monthly difference as a signed number', () => {
    const ids = sortWorkloads(d.workloads).map((w) => w.workload_id);
    expect(ids).toEqual(['loan-eligibility', 'card-dispute', 'card-block', 'service-booking', 'upi-failure', 'emi-query']);
    const loan = d.workloads.find((w) => w.workload_id === 'loan-eligibility')!;
    expect(fmtDelta(monthlyDelta(loan)!)).toBe('+$236');
    const svc = d.workloads.find((w) => w.workload_id === 'service-booking')!;
    expect(fmtDelta(monthlyDelta(svc)!)).toBe('−$276');
    expect(statusCounts(d.workloads)).toEqual([{ kind: 'retiring', n: 3 }, { kind: 'decided', n: 3 }]);
  });

  it('spend bars: now, if nothing moves, after recorded decisions, best proven with its range', () => {
    const b = spendBars(d);
    expect(b.map((x) => [x.id, Math.round(x.usd)])).toEqual([['now', 1748], ['scheduled', 3495], ['decided', 1219], ['best', 1661]]);
    expect(b[1]!.label).toBe('From 2027-01-01, if nothing moves');
    expect([Math.round(b[3]!.low!), Math.round(b[3]!.high!)]).toEqual([1495, 1827]);
  });

  it('needs you: the first due date; relative days in words', () => {
    expect(firstDue(d.needs_you)?.slice(0, 10)).toBe('2026-12-08');
    expect([0, 1, 4, -2].map(relDays)).toEqual(['today', 'tomorrow', 'in 4 days', '2 days ago']);
  });
});

describe('Home scales to a fleet (fleet-cost, 24 workloads)', () => {
  const f = JSON.parse(readFileSync(new URL('../../../../fixtures/data/fleet-cost.json', import.meta.url), 'utf8')) as Scenario;
  const fd = f.dashboard!;
  it('sorts 24 retiring workloads by spend, largest first', () => {
    const rows = sortWorkloads(fd.workloads);
    expect(rows.length).toBe(24);
    expect(rows[0]!.workload_id).toBe('loan-eligibility');
    for (let i = 1; i < rows.length; i++) expect(rows[i - 1]!.monthly_now_usd).toBeGreaterThanOrEqual(rows[i]!.monthly_now_usd);
  });
  it('has no spend series: the bars still compare now, if nothing moves and best proven', () => {
    expect(fd.series).toBeNull();
    expect(spendBars(fd).map((b) => b.id)).toEqual(['now', 'scheduled', 'best']);
  });
});
