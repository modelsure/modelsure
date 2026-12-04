import { describe, expect, it } from 'vitest';
import { baselineOnLeft, hash, keyToChoice, keyToCriterion, shuffled, toggleCriterion, toHuman } from './labelModel';

describe('label model', () => {
  it('maps letter keys in any case; numbers are left to the criteria', () => {
    expect(['a', 'A', 'b', 'B', 't', 's', 'u', '?', 'x', '1', '2'].map(keyToChoice))
      .toEqual(['left', 'left', 'right', 'right', 'tie', 'skip', 'undo', 'help', null, null, null]);
  });
  it('maps 1-9 to the criteria the rubric has', () => {
    expect(['1', '3', '4', '0', '9', 'a'].map((k) => keyToCriterion(k, 3))).toEqual([0, 2, null, null, null, null]);
    expect(keyToCriterion('9', 12)).toBe(8);
  });
  it('toggles criteria in rubric order', () => {
    const order = ['disclosure', 'language', 'no-promise'];
    expect(toggleCriterion([], 'no-promise', order)).toEqual(['no-promise']);
    expect(toggleCriterion(['no-promise'], 'disclosure', order)).toEqual(['disclosure', 'no-promise']);
    expect(toggleCriterion(['disclosure', 'no-promise'], 'disclosure', order)).toEqual(['no-promise']);
  });
  it('turns a side into a stored label using where the baseline sat', () => {
    expect(toHuman('left', true)).toBe('baseline');
    expect(toHuman('left', false)).toBe('contender');
    expect(toHuman('right', true)).toBe('contender');
    expect(toHuman('right', false)).toBe('baseline');
    expect(toHuman('tie', true)).toBe('tie');
  });
  it('keeps sides fixed for a seed and mixes them across cases', () => {
    const ids = Array.from({ length: 40 }, (_, i) => `b:c${i}`);
    const sides = ids.map((id) => baselineOnLeft('s1', id));
    expect(ids.map((id) => baselineOnLeft('s1', id))).toEqual(sides);
    const left = sides.filter(Boolean).length;
    expect(left).toBeGreaterThan(8);
    expect(left).toBeLessThan(32);
  });
  it('shuffles deterministically per seed without losing items', () => {
    const items = Array.from({ length: 20 }, (_, i) => ({ id: `c${i}` }));
    const a = shuffled(items, 'x');
    expect(shuffled(items, 'x')).toEqual(a);
    expect([...a].sort((p, q) => p.id.localeCompare(q.id, 'en', { numeric: true }))).toEqual(items);
    expect(a.map((x) => x.id)).not.toEqual(items.map((x) => x.id));
  });
  it('hashes stably', () => {
    expect(hash('abc')).toBe(hash('abc'));
    expect(hash('abc')).not.toBe(hash('abd'));
  });
});
