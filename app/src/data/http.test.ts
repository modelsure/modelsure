import { describe, expect, it } from 'vitest';
import { errorFrom } from './HttpDataSource';
import { parseRuntimeConfig } from './runtimeConfig';

describe('parseRuntimeConfig', () => {
  it('reads what modelsure serve injects', () => {
    const c = parseRuntimeConfig('{"data":"http","capabilities":{"runs":true,"importFile":true}}', 'fixture');
    expect(c.data).toBe('http');
    expect(c.capabilities?.runs).toBe(true);
  });
  it('reads what modelsure demo injects', () => {
    expect(parseRuntimeConfig('{"data":"fixture"}', 'http')).toEqual({ data: 'fixture', capabilities: null, signIn: null });
  });
  it('reads the ways of signing in a Cloud server offers', () => {
    expect(parseRuntimeConfig('{"data":"http","signIn":["google","okta"]}', 'fixture').signIn).toEqual(['google']);
  });
  it('falls back to the build setting with no tag or a broken one', () => {
    expect(parseRuntimeConfig(null, 'fixture').data).toBe('fixture');
    expect(parseRuntimeConfig('{not json', 'http').data).toBe('http');
    expect(parseRuntimeConfig('{"data":"other"}', 'fixture').data).toBe('fixture');
  });
});

describe('errorFrom', () => {
  it("uses the server's own sentence", async () => {
    const res = new Response('{"ok":false,"error":"Enter a model id, for example gpt-5-mini."}', { status: 400 });
    expect((await errorFrom(res, '/api/v1/add-contender')).message).toBe('Enter a model id, for example gpt-5-mini.');
  });
  it('explains a refused browser plainly', async () => {
    const res = new Response('', { status: 403 });
    expect((await errorFrom(res, '/api/v1/get-session')).message).toMatch(/did not let this browser in/);
  });
  it('never shows raw HTML', async () => {
    const res = new Response('<html>Bad gateway</html>', { status: 502 });
    const message = (await errorFrom(res, '/api/v1/get-workloads')).message;
    expect(message).not.toMatch(/</);
    expect(message).toMatch(/502/);
  });
});
