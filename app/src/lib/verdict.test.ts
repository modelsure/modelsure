import { describe, expect, it } from 'vitest';
import { deriveVerdict } from './verdict';

describe('deriveVerdict (fixtures/types.ts rule)', () => {
  it('switch when the low end clears the margin', () => {
    expect(deriveVerdict(-1.3, 0.5, 5)).toBe('switch');
    expect(deriveVerdict(-5, 0.5, 5)).toBe('switch'); // boundary: ci_low ≥ −margin
  });
  it("don't switch when the high end is below the margin", () => {
    expect(deriveVerdict(-4.6, -2.1, 2)).toBe('dont_switch');
  });
  it('not enough evidence when the interval crosses the margin', () => {
    expect(deriveVerdict(-3.8, 2.0, 2)).toBe('not_enough_evidence');
    expect(deriveVerdict(-6, -5, 5)).toBe('not_enough_evidence'); // ci_high = −margin is not below it
  });
});
