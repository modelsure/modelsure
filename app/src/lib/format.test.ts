import { describe, expect, it } from 'vitest';
import {
  MINUS, THIN, fmtAgo, fmtCount, fmtInterval, fmtLevel, fmtMoney, fmtPct, fmtSigned, listJoin, sentence, verdictWord,
} from './format';

describe('fmtSigned', () => {
  it('uses a true minus and an explicit plus', () => {
    expect(fmtSigned(-0.4)).toBe(`${MINUS}0.4`);
    expect(fmtSigned(0.5)).toBe('+0.5');
    expect(fmtSigned(-1.3)).not.toContain('-');
  });
  it('puts a thin space in place of the sign for exactly zero, after rounding', () => {
    expect(fmtSigned(0)).toBe(`${THIN}0.0`);
    expect(fmtSigned(-0.04)).toBe(`${THIN}0.0`);
    expect(fmtSigned(0.04)).toBe(`${THIN}0.0`);
  });
  it('rounds half away from zero', () => {
    expect(fmtSigned(-0.25)).toBe(`${MINUS}0.3`);
    expect(fmtSigned(1.25)).toBe('+1.3');
  });
});

describe('fmtInterval', () => {
  it('formats point and bracket per the brand rule', () => {
    expect(fmtInterval(-0.4, -1.3, 0.5)).toBe(`${MINUS}0.4 [${MINUS}1.3, +0.5]`);
  });
  it('gives zero inside the bracket no sign', () => {
    expect(fmtInterval(0.3, 0, 0.6)).toBe('+0.3 [0.0, +0.6]');
  });
});

describe('fmtPct', () => {
  it('is whole percent and signed', () => {
    expect(fmtPct(-46)).toBe(`${MINUS}46%`);
    expect(fmtPct(12.4)).toBe('+12%');
    expect(fmtPct(-85.57)).toBe(`${MINUS}86%`);
    expect(fmtPct(0.3)).toBe(`${THIN}0%`);
  });
});

describe('fmtMoney', () => {
  it('uses k with one decimal and a unitless bracket', () => {
    expect(fmtMoney(23900, 23100, 24800)).toBe('$23.9k [23.1, 24.8]');
    expect(fmtMoney(15248.81, 13724, 16773)).toBe('$15.2k [13.7, 16.8]');
  });
  it('keeps small amounts exact', () => {
    expect(fmtMoney(0.96)).toBe('$0.96');
    expect(fmtMoney(43.07)).toBe('$43.07');
    expect(fmtMoney(180)).toBe('$180');
    expect(fmtMoney(1474.38)).toBe('$1.5k');
  });
  it('signs changes with a true minus before the dollar', () => {
    expect(fmtMoney(-9200, -10100, -8400, true)).toBe(`${MINUS}$9.2k [${MINUS}10.1, ${MINUS}8.4]`);
    expect(fmtMoney(1294.38, 1146.83, 1441.92, true)).toBe('+$1.3k [+1.1, +1.4]');
  });
});

describe('misc', () => {
  it('counts with thousands separators', () => expect(fmtCount(18204)).toBe('18,204'));
  it('states interval levels', () => {
    expect(fmtLevel(0.95)).toBe('95%');
    expect(fmtLevel(0.975521)).toBe('97.6%');
    expect(fmtLevel(0.984)).toBe('98.4%');
  });
  it('uses the three verdict words exactly', () => {
    expect(verdictWord('switch')).toBe('switch');
    expect(verdictWord('dont_switch')).toBe("don't switch");
    expect(verdictWord('not_enough_evidence')).toBe('not enough evidence');
    expect(sentence(verdictWord('dont_switch'))).toBe("Don't switch");
  });
  it('says time relative to the data, not the wall clock', () => {
    expect(fmtAgo('2026-12-04T08:58:00Z', '2026-12-04T09:00:00Z')).toBe('2m ago');
    expect(fmtAgo('2026-12-04T06:00:00Z', '2026-12-04T09:00:00Z')).toBe('3h ago');
  });
  it('joins lists in plain English', () => {
    expect(listJoin(['a'])).toBe('a');
    expect(listJoin(['a', 'b'])).toBe('a and b');
    expect(listJoin(['a', 'b', 'c'])).toBe('a, b and c');
  });
});

import { fmtDollarRange, fmtDollars, fmtMonth, fmtProportion, fmtRate } from './format';
import { wilson } from './proportion';
import { allocate, parseUsd } from './budget';

describe('v2 formats', () => {
  it('writes a proportion with its interval and n', () => {
    expect(fmtProportion(83.33, 55.2, 95.3, 12)).toBe('83% [55, 95] n=12');
    expect(fmtProportion(100, 70.1, 100.4, 1240)).toBe('100% [70, 100] n=1,240');
  });
  it('computes the Wilson interval the agreement figure uses', () => {
    const w = wilson(10, 12);
    expect(fmtProportion(w.pct, w.low, w.high, 12)).toBe('83% [55, 95] n=12');
    expect(wilson(0, 0)).toEqual({ pct: 0, low: 0, high: 100 });
  });
  it('writes budget money in whole dollars, months by name, rates as percent', () => {
    expect(fmtDollars(212.4)).toBe('$212');
    expect(fmtDollars(1240)).toBe('$1,240');
    expect(fmtDollarRange(31.2, 25.9, 38.4)).toBe('$31 [26, 38]');
    expect(fmtMonth('2026-12')).toBe('December');
    expect(fmtRate(0.05)).toBe('5%');
    expect(fmtRate(0.125)).toBe('12.5%');
  });
  it('allocates by share of spend after pins, and parses the amount field', () => {
    const ws = [{ id: 'a', share_of_spend_pct: 60 }, { id: 'b', share_of_spend_pct: 30 }, { id: 'c', share_of_spend_pct: 10 }];
    const a = allocate(600, ws, new Map([['a', 100]]));
    expect(a.get('a')).toBe(100);
    expect(a.get('b')).toBe(375);
    expect(a.get('c')).toBe(125);
    expect(allocate(null, ws, new Map()).get('a')).toBe(0);
    expect(parseUsd(' $1,200 ')).toBe(1200);
    expect(parseUsd('')).toBeNull();
    expect(parseUsd('six')).toBeNaN();
  });
});
