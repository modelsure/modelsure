import { describe, expect, it } from 'vitest';
import { fillFor, labelEvery, longDay, niceTicks, shortDay, stack, topK, totals } from './chartMath';

describe('chart math', () => {
  it('picks round ticks from zero at or above the maximum', () => {
    expect(niceTicks(87)).toEqual([0, 25, 50, 75, 100]);
    expect(niceTicks(3767)).toEqual([0, 1000, 2000, 3000, 4000]);
    expect(niceTicks(0)).toEqual([0, 1]);
  });
  it('stacks series bottom-up and totals each day', () => {
    const s = [{ id: 'a', label: 'a', values: [1, 2] }, { id: 'b', label: 'b', values: [3, 0] }];
    expect(stack(s, 2)[0]).toEqual([{ id: 'a', y0: 0, y1: 1 }, { id: 'b', y0: 1, y1: 4 }]);
    expect(totals(s, 2)).toEqual([4, 2]);
  });
  it('keeps the top k by total and sums the rest into other', () => {
    const s = ['a', 'b', 'c', 'd'].map((id, i) => ({ id, label: id, values: [i, i] }));
    const t = topK(s, 2);
    expect(t.map((x) => x.id)).toEqual(['d', 'c', 'other']);
    expect(t[2]!.values).toEqual([1, 1]);
    expect(t[2]!.label).toBe('Other (2)');
    expect(topK(s, 3).map((x) => x.id)).toEqual(['d', 'c', 'b', 'a']);
  });
  it('labels the first and last day and spaces the rest', () => {
    expect(labelEvery(14, 5)).toEqual([0, 4, 8, 13]);
    expect(labelEvery(3, 5)).toEqual([0, 1, 2]);
  });
  it('formats days and fills', () => {
    expect(shortDay('2026-11-20')).toBe('Nov 20');
    expect(longDay('2026-12-03')).toBe('Thu 2026-12-03');
    expect(fillFor({ id: 'other' }, 1)).toBe('var(--cat-6)');
    expect(fillFor({ id: 'x' }, 0)).toBe('var(--cat-1)');
  });
});
