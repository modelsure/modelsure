import { describe, expect, it } from 'vitest';
import type { Label, ReviewAssignment } from '@fixtures/types';
import {
  caseReview, criteriaText, criterionId, curationFor, judgeAgreement, nextAssignment, parseShare, rubricHistory, rubricProblem, sortAssignments,
} from './reviewModel';

const L = (o: Partial<Label>): Label => ({ case_id: 'b:c1', contender_id: 'x', human: 'tie', judge: 'tie', labelled_at: '2026-12-01T00:00:00Z', ...o });

describe('review model', () => {
  it('separates the first review from the second on a case', () => {
    const bench = { labels: [L({ reviewer: 'zoya' }), L({ reviewer: 'kiran', second_review: true, human: 'contender' }), L({ case_id: 'b:c2' })] };
    const r = caseReview(bench, 'b:c1');
    expect(r.first?.reviewer).toBe('zoya');
    expect(r.second?.reviewer).toBe('kiran');
    expect(caseReview(bench, 'b:c9')).toEqual({ first: null, second: null });
  });
  it('computes judge agreement on first labels only', () => {
    const a = judgeAgreement([L({}), L({ human: 'baseline' }), L({ second_review: true, human: 'baseline' })])!;
    expect(a.agreed).toBe(1);
    expect(a.n).toBe(2);
    expect(a.pct).toBe(50);
    expect(judgeAgreement([])).toBeNull();
  });
  it('names criteria by their question', () => {
    expect(criteriaText(['language', 'zz'], { criteria: [{ id: 'language', question: 'Answers in the user\'s language', from_check_id: null }] }))
      .toEqual(['Answers in the user\'s language', 'zz']);
    expect(criteriaText(undefined, null)).toEqual([]);
  });
  it('orders assignments and picks the next open one', () => {
    const A = (id: string, o: Partial<ReviewAssignment>): ReviewAssignment => ({
      id, bench_id: 'b', contender_id: 'x', reviewer: 'r', case_ids: ['1', '2'], done: 0, double_reviewed: 0, assigned_by: 'k',
      assigned_at: '', due_on: null, status: 'open', ...o,
    });
    const list = [A('a', { status: 'done', done: 2 }), A('b', {}), A('c', { due_on: '2026-12-08' }), A('d', { done: 2 })];
    expect(sortAssignments(list).map((a) => a.id)).toEqual(['c', 'b', 'd', 'a']);
    expect(nextAssignment(list)?.id).toBe('c');
    expect(nextAssignment([list[0]!])).toBeNull();
  });
  it('validates a rubric draft and writes the fix', () => {
    const ok = { guidance: 'Pick the careful reply.', criteria: [{ id: 'a', question: 'States the rate', from_check_id: null }], share: '20' };
    expect(rubricProblem(ok)).toBeNull();
    expect(rubricProblem({ ...ok, guidance: ' ' })).toMatch(/^Write the guidance/);
    expect(rubricProblem({ ...ok, criteria: [{ id: 'a', question: '', from_check_id: null }] })).toBe('Write criterion 1 as a yes or no question, or remove it.');
    expect(rubricProblem({ ...ok, share: '120' })).toMatch(/^Enter a double-review share/);
    expect(rubricProblem({ ...ok, criteria: Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, question: 'q', from_check_id: null })) })).toMatch(/9 criteria or fewer/);
    expect(parseShare('20%')).toBe(0.2);
  });
  it('makes stable criterion ids', () => {
    expect(criterionId('Makes no eligibility promise at all', [])).toBe('makes-no-eligibility-promise');
    expect(criterionId('States the rate', ['states-the-rate'])).toBe('states-the-rate-2');
    expect(criterionId('???', [])).toBe('criterion');
  });
  it('reads rubric versions and curation from their lists', () => {
    const act = [
      { at: '2026-12-01T12:10:00Z', actor: 'dev.kiran', action: 'rubric.updated' as const, summary: 'Rubric v1 for loan-eligibility', refs: [] },
      { at: '2026-12-02T12:10:00Z', actor: 'dev.kiran', action: 'rubric.updated' as const, summary: 'v2', refs: ['loan-eligibility'] },
      { at: '2026-12-02T12:10:00Z', actor: 'dev.kiran', action: 'rubric.updated' as const, summary: 'v1', refs: ['card-block'] },
    ];
    expect(rubricHistory(act, 'loan-eligibility').map((a) => a.summary)).toEqual(['v2', 'Rubric v1 for loan-eligibility']);
    const cur = [
      { id: '2', bench_id: 'b', case_id: 'b:c1', action: 'remove' as const, note: '', by: '', at: '2026-12-03', applies_to_version: 3 },
      { id: '1', bench_id: 'b', case_id: 'b:c1', action: 'approve' as const, note: '', by: '', at: '2026-12-02', applies_to_version: 3 },
    ];
    expect(curationFor(cur, 'b:c1').map((c) => c.id)).toEqual(['1', '2']);
  });
});
