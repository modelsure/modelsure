import { describe, expect, it } from 'vitest';
import { matchRoutes } from 'react-router';
import { routes } from './routeTable';

const leaf = (path: string) => matchRoutes(routes, path)?.at(-1)?.route;

describe('routes (docs/12 §5, §6.1)', () => {
  it('/ is Home, no longer a redirect to the matrix', () => {
    expect(leaf('/')?.path).toBe('/');
    expect((leaf('/')?.element as { type?: { name?: string } })?.type?.name).toBe('HomeScreen');
  });
  it('keeps every existing URL', () => {
    for (const p of ['/matrix', '/matrix/cost', '/matrix/watch', '/cases', '/cases/w/c', '/cases/w/c/c0001', '/review', '/review/rubrics',
      '/review/rubrics/w', '/review/agreement', '/review/curation', '/review/b-v1', '/label', '/label/b-v1', '/sources', '/sources/live',
      '/sources/capture', '/sources/connect', '/sources/w', '/settings']) {
      expect(leaf(p)?.path, p).not.toBe('*');
    }
  });
  it('adds the Cloud flow outside the app shell', () => {
    for (const p of ['/signup', '/login', '/check-email', '/welcome', '/welcome/org', '/welcome/results']) expect(leaf(p)?.path, p).not.toBe('*');
    const shellOf = (p: string) => matchRoutes(routes, p)!.map((m) => (m.route.element as { type?: { name?: string } } | undefined)?.type?.name);
    expect(shellOf('/welcome/connect')).not.toContain('Root');
    expect(shellOf('/')).toContain('Root');
  });
  it('sends unknown paths to Not found', () => {
    expect(leaf('/nope')?.path).toBe('*');
  });
});
