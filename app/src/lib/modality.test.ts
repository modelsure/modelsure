import { describe, expect, it } from 'vitest';
import { notTestable } from './modality';

describe('non-text workloads', () => {
  it('are text unless they say otherwise', () => {
    expect(notTestable({})).toBeNull();
    expect(notTestable({ modality: 'text' })).toBeNull();
  });
  it('say in one plain sentence why they are not tested', () => {
    expect(notTestable({ modality: 'image' })).toBe('Not supported yet: ModelSure tests text answers only, and this workload makes images.');
    expect(notTestable({ modality: 'video' })).toBe('Not supported yet: ModelSure tests text answers only, and this workload makes videos.');
    expect(notTestable({ modality: 'audio' })).toBe('Not supported yet: ModelSure tests text answers only, and this workload makes audio.');
    expect(notTestable({ modality: 'mixed' })).toBe('Not supported yet: ModelSure tests text answers only, and this workload takes images or audio as input.');
  });
});
