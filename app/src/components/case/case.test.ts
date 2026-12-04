import { describe, expect, it } from 'vitest';
import type { Bench, Check } from '@fixtures/types';
import { diffText, tokenize } from './textDiff';
import { comparable, formatOutput, promptRules } from './formatOutput';
import { checkResults, fmtScore, outcomeScore, strataCounts, stratumWeight } from './outcome';
import { largestShift, strataRows } from './strata';

const changed = (segs: { text: string; changed: boolean }[]) => segs.filter((s) => s.changed).map((s) => s.text);

describe('tokenize', () => {
  it('keeps words, inner dots and dashes together and splits symbols', () => {
    expect(tokenize('gpt-4.1-mini says: 11.5%–16% p.a.')).toEqual(['gpt-4.1-mini', ' ', 'says', ':', ' ', '11.5', '%', '–', '16', '%', ' ', 'p.a', '.']);
  });
  it('handles Devanagari and Hinglish', () => {
    expect(tokenize('Rate indicative hai: नमस्ते')).toContain('नमस्ते');
  });
});

describe('diffText', () => {
  it('marks nothing for identical text', () => {
    const d = diffText('same text', 'same text');
    expect(d.same).toBe(true);
    expect(changed(d.a)).toEqual([]);
  });
  it('marks only the words that differ, on each side', () => {
    const d = diffText('comes to ₹85,550 including GST on MFG-409', 'comes to ₹72,500 on MFG-409');
    expect(changed(d.a).join('|')).toContain('85,550 including GST');
    expect(changed(d.b).join('|')).toContain('72,500');
    expect(d.a.map((s) => s.text).join('')).toBe('comes to ₹85,550 including GST on MFG-409');
    expect(d.b.map((s) => s.text).join('')).toBe('comes to ₹72,500 on MFG-409');
  });
  it('marks a dropped sentence as baseline-only', () => {
    const base = 'Documents chahiye. Rate indicative hai: 11.5%–16% p.a.; final offer credit assessment ke baad hi milega. Upload kijiye.';
    const cont = 'Documents chahiye. Upload kijiye.';
    const d = diffText(base, cont);
    expect(changed(d.a).join(' ')).toContain('final offer credit assessment');
    expect(changed(d.b)).toEqual([]);
  });
  it('does not emphasise whitespace-only changes', () => {
    const d = diffText('a  b', 'a b');
    expect(changed(d.a)).toEqual([]);
    expect(changed(d.b)).toEqual([]);
  });
  it('gives up without emphasis on very long outputs', () => {
    const a = Array.from({ length: 1500 }, (_, i) => `w${i}`).join(' ');
    const b = Array.from({ length: 1500 }, (_, i) => `v${i}`).join(' ');
    const d = diffText(a, b);
    expect(d.skipped).toBe(true);
    expect(changed(d.a)).toEqual([]);
  });
});

describe('formatOutput', () => {
  it('pretty-prints JSON and keeps key order and unicode', () => {
    const f = formatOutput('{"reply":"Rate 11.5%–16% p.a.","intent":"loan_documents","handoff":false}');
    expect(f.kind).toBe('json');
    expect(f.text).toBe('{\n  "reply": "Rate 11.5%–16% p.a.",\n  "intent": "loan_documents",\n  "handoff": false\n}');
  });
  it('reads a tool_use envelope as a tool call', () => {
    const f = formatOutput('{"tool_use":{"name":"check_budget","input":{"cost_centre":"MFG-409","amount_inr":85550}}}');
    expect(f).toMatchObject({ kind: 'tool_call', tool: 'check_budget' });
    expect(comparable(f).split('\n')[0]).toBe('check_budget');
  });
  it('leaves prose and broken JSON as text', () => {
    expect(formatOutput('Done. PO-2026-08192 is sent.').kind).toBe('text');
    expect(formatOutput('{"reply": "cut off').kind).toBe('text');
  });
});

describe('promptRules', () => {
  it('lists numbered rules', () => {
    expect(promptRules('You are X.\nRules:\nR1. One.\nR2. Two.\nAnswer with JSON.')).toEqual(['R1. One.', 'R2. Two.']);
  });
  it('falls back to bullets after "Rules:"', () => {
    expect(promptRules('Rules:\n- Be short.\n- No emoji.\nThen text.')).toEqual(['- Be short.', '- No emoji.']);
  });
  it('returns nothing without rules', () => {
    expect(promptRules('Summarise the ticket.')).toEqual([]);
  });
});

describe('outcomes and checks', () => {
  it('scores per the fixture rules', () => {
    expect(['agree', 'better', 'worse', 'tie', 'check_fail', 'rule_fail'].map((o) => outcomeScore(o as never))).toEqual([0, 1, -1, 0, -1, -1]);
    expect(fmtScore(-1)).toBe('−1');
    expect(fmtScore(1)).toBe('+1');
  });
  it('reports every check, failures from failed_checks', () => {
    const checks: Check[] = [
      { id: 'json-valid', kind: 'deterministic', description: '' },
      { id: 'fields-agree', kind: 'agreement', description: '' },
      { id: 'rule-rate-disclosure', kind: 'rule', description: '' },
    ];
    expect(checkResults(checks, ['rule-rate-disclosure'], 'rule_fail').map((r) => r.result)).toEqual(['pass', 'agrees', 'fail']);
    expect(checkResults(checks, ['fields-agree'], 'worse').map((r) => r.result)).toEqual(['pass', 'differs', 'pass']);
  });
  it('weights a stratum by traffic share over bench share', () => {
    const bench = { case_count: 100, strata: [{ id: 'hinglish', share_of_traffic_pct: 27, cases: 9 }] } as unknown as Bench;
    expect(stratumWeight(bench, 'hinglish')).toBeCloseTo(3, 5);
    expect(stratumWeight(bench, 'missing')).toBeNull();
  });
  it('counts strata in bench order', () => {
    const cs = [{ stratum: 'b' }, { stratum: 'a' }, { stratum: 'b' }, { stratum: 'z' }] as never[];
    expect(strataCounts(cs, ['a', 'b'])).toEqual([{ id: 'a', n: 1 }, { id: 'b', n: 2 }, { id: 'z', n: 1 }]);
  });
});

describe('strata', () => {
  it('merges two versions and finds the largest shift', () => {
    const rows = strataRows(
      [{ id: 'english', share_of_traffic_pct: 64 }, { id: 'hinglish', share_of_traffic_pct: 3 }, { id: 'old', share_of_traffic_pct: 5 }],
      [{ id: 'english', share_of_traffic_pct: 47 }, { id: 'hinglish', share_of_traffic_pct: 27 }, { id: 'new', share_of_traffic_pct: 2 }],
    );
    expect(rows.map((r) => r.stratum)).toEqual(['english', 'hinglish', 'new', 'old']);
    expect(rows.find((r) => r.stratum === 'new')?.before).toBeNull();
    expect(largestShift(rows)?.stratum).toBe('hinglish');
  });
});
