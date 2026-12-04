import { describe, expect, it } from 'vitest';
import type { Bench, Source } from '@fixtures/types';
import { WAYS_IN, bodiesPct, docsUrl, parseDiffParam, versionState } from './sourcesModel';

const b = (id: string, version: number) => ({ id, version }) as Bench;

describe('sources model', () => {
  it('links every source kind to its docs page on modelsure.dev', () => {
    const kinds: Source['kind'][] = ['file', 'otlp', 'sdk-init', 'litellm-callback', 'bedrock-logs', 'vertex-logs'];
    for (const k of kinds) expect(docsUrl(k)).toMatch(/^https:\/\/modelsure\.dev\/docs\/connect\/[a-z-]+#what-we-cant-test$/);
    expect(docsUrl('litellm-callback')).toContain('/litellm-otel#');
  });
  it('gives every way in a command and a docs slug', () => {
    for (const w of WAYS_IN) {
      expect(w.code.length).toBeGreaterThan(0);
      expect(w.slug).toMatch(/^[a-z-]+$/);
    }
  });
  it('states versions relative to the one in use', () => {
    const v2 = b('w-v2', 2), v3 = b('w-v3', 3), v4 = b('w-v4', 4);
    expect(versionState(v3, v3)).toBe('current');
    expect(versionState(v2, v3)).toBe('superseded');
    expect(versionState(v4, v3)).toBe('proposed');
  });
  it('parses ?diff= against known versions only', () => {
    const vs = [b('w-v3', 3), b('w-v2', 2)];
    expect(parseDiffParam('w-v2..w-v3', vs)).toEqual({ from: vs[1], to: vs[0] });
    expect(parseDiffParam('w-v2..w-v9', vs)).toBeNull();
    expect(parseDiffParam('w-v2..w-v2', vs)).toBeNull();
    expect(parseDiffParam(null, vs)).toBeNull();
  });
  it('rounds body capture to whole percent', () => {
    expect(bodiesPct({ records_ingested: 6223552, bodies_captured: 311178 } as Source)).toBe(5);
    expect(bodiesPct({ records_ingested: 0, bodies_captured: 0 } as Source)).toBe(0);
  });
});
