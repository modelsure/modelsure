import { describe, expect, it } from 'vitest';
import { sharedScale, scaleX } from './scale';

describe('sharedScale', () => {
  it('never goes below ±5', () => {
    expect(sharedScale([{ ci_low: -1.3, ci_high: 0.5 }]).max).toBe(5);
    expect(sharedScale([]).max).toBe(5);
  });
  it('rounds the largest absolute bound up to whole points, symmetric', () => {
    expect(sharedScale([{ ci_low: -3.1, ci_high: 0.5 }, { ci_low: -1, ci_high: 7.2 }]).max).toBe(8);
    expect(sharedScale([{ ci_low: -21.4, ci_high: 2 }]).max).toBe(22);
    expect(sharedScale([{ ci_low: -6, ci_high: 0 }]).max).toBe(6);
  });
  it('includes extra values such as margins', () => {
    expect(sharedScale([{ ci_low: -1, ci_high: 1 }], [5]).max).toBe(5);
  });
});

describe('scaleX', () => {
  const s = { max: 6 };
  it('puts zero at the centre', () => expect(scaleX(s, 0, 184)).toBe(92));
  it('maps the domain ends to the edges', () => {
    expect(scaleX(s, -6, 184)).toBe(0);
    expect(scaleX(s, 6, 184)).toBe(184);
  });
  it('clamps values outside the domain', () => expect(scaleX(s, -20, 184)).toBe(0));
  it('snaps to half pixels', () => expect(scaleX(s, 1, 184) * 2 % 1).toBe(0));
});
