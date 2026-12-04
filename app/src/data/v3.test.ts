import { afterEach, describe, expect, it, vi } from 'vitest';
import { FixtureDataSource, resetSession } from './FixtureDataSource';
import { dataSourceFor } from './context';
import { DEMO_INGEST_KEY, orgNameFromEmail, requestsSoFar, revealed } from './onboarding';

afterEach(() => {
  vi.useRealTimers();
  resetSession('onboarding');
  resetSession('live-capture');
});

describe('v3 data source: account, Home, preferences', () => {
  it('derives a Cloud account for live-capture and none in self-hosted', async () => {
    const acc = await new FixtureDataSource('live-capture').getAccount();
    expect(acc?.orgs.map((o) => o.name)).toEqual(['Halden Group']);
    expect(acc?.billing).toEqual({ connected: false, plan: null });
    expect(await new FixtureDataSource('live-capture', { mode: 'self_hosted' }).getAccount()).toBeNull();
    expect(await new FixtureDataSource('first-run').getAccount()).toBeNull();
  });

  it('creates and switches organisations in memory, and checks the name', async () => {
    const ds = new FixtureDataSource('live-capture');
    await expect(ds.createOrg({ name: '  ' })).rejects.toThrow('Enter a name, for example Halden Payments.');
    const a = await ds.createOrg({ name: 'Halden Cards' });
    expect(a.current_org_id).toBe('org-halden-cards');
    expect(a.orgs.find((o) => o.id === 'org-halden-cards')?.role).toBe('admin');
    const b = await ds.switchOrg(a.orgs[0]!.id);
    expect(b.current_org_id).toBe(a.orgs[0]!.id);
    await expect(ds.switchOrg('nope')).rejects.toThrow('not found');
  });

  it('serves the live-capture dashboard and nothing in the empty state', async () => {
    const d = await new FixtureDataSource('live-capture').getDashboard();
    expect(d?.workloads).toHaveLength(6);
    expect(d?.series?.days).toHaveLength(14);
    expect(await new FixtureDataSource('live-capture', { state: 'empty' }).getDashboard()).toBeNull();
    await expect(new FixtureDataSource('live-capture', { state: 'error' }).getDashboard()).rejects.toThrow('Home unavailable');
  });

  it('starts on Simple and keeps the saved display level', async () => {
    const ds = new FixtureDataSource('live-capture');
    expect(await ds.getPreferences()).toEqual({ detail: 'simple' });
    await ds.savePreferences({ detail: 'detailed' });
    expect(await ds.getPreferences()).toEqual({ detail: 'detailed' });
    await expect(ds.savePreferences({ detail: 'x' as 'simple' })).rejects.toThrow('Choose Simple or Detailed.');
  });

  it('checks the sign-in address without sending anything', async () => {
    const ds = new FixtureDataSource('onboarding');
    await expect(ds.requestSignIn({ email: 'nope', intent: 'create' })).rejects.toThrow('Enter an email address, for example dev@company.com.');
    expect(await ds.requestSignIn({ email: 'dev@company.com', intent: 'create' })).toEqual({ stub: true });
    expect((await ds.getOnboarding())?.email).toBe('dev@company.com');
  });
});

describe('v3 data source: onboarding', () => {
  it('starts a fresh sign-up at the first step with nothing to show yet', async () => {
    const ds = new FixtureDataSource('onboarding');
    const o = await ds.getOnboarding();
    expect(o?.step).toBe('org');
    expect(o?.connect.key_last4).toBeNull();
    expect(o?.connect.arrivals).toEqual([]);
    expect(await ds.getSources()).toEqual([]);
    expect(await ds.getWorkloads()).toEqual([]);
    expect((await ds.getSnapshot()).runs).toEqual([]);
    expect(await ds.getDashboard()).toBeNull();
    expect(await new FixtureDataSource('live-capture').getOnboarding()).toBeNull();
  });

  it('replays the requests after a key is created, then reveals workloads, runs and Home step by step', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-04T10:00:00Z') });
    const ds = new FixtureDataSource('onboarding');
    await ds.saveOnboarding({ step: 'connect' });
    expect(await ds.createIngestKey()).toEqual(DEMO_INGEST_KEY);
    expect((await ds.getOnboarding())?.connect.key_last4).toBe('4f2a');
    expect(requestsSoFar((await ds.getOnboarding())!)).toBe(0);
    vi.advanceTimersByTime(3000 + 2 * 60_000 / 60); // two fixture minutes after the first request
    const mid = (await ds.getOnboarding())!;
    expect(mid.connect.first_request_at).toBe('2026-12-04T08:14:00Z');
    expect(requestsSoFar(mid)).toBeGreaterThan(0);
    expect(requestsSoFar(mid)).toBeLessThan(100);
    expect((await ds.getSources()).length).toBeGreaterThan(0);
    vi.advanceTimersByTime(10_000);
    expect(requestsSoFar((await ds.getOnboarding())!)).toBeGreaterThanOrEqual(100);

    await ds.saveOnboarding({ step: 'workloads' });
    expect((await ds.getWorkloads()).map((w) => w.id)).toEqual(['refund-status', 'chargeback-summary', 'merchant-faq']);
    expect((await ds.suggestModels({ workloadIds: [] })).map((s) => s.model_id)).toContain('claude-haiku-5-5');
    await expect(ds.saveOnboarding({ chosen_model_ids: [] })).rejects.toThrow('Choose at least one model.');
    await expect(ds.saveOnboarding({ monthlyUsd: -1 })).rejects.toThrow('Enter a monthly amount in dollars, for example 100.');
    await ds.saveOnboarding({ monthlyUsd: 150, sampleRate: 0.1, step: 'results' });
    expect((await ds.getBudget()).monthly_usd).toBe(150);
    expect((await ds.getCapture()).default_sample_rate).toBe(0.1);
    expect((await ds.getSnapshot()).runs.length).toBe(6);
    expect((await ds.getDashboard())?.workloads.map((w) => w.kind)).toEqual(['better_option', 'needs_review', 'right_model']);
    await ds.saveOnboarding({ step: 'done' });
    expect(await ds.getOnboarding()).toBeNull();
    await expect(ds.saveOnboarding({ step: 'org' })).rejects.toThrow('Setup is already finished');
  });

  it('a file counts at once, and ?step= jumps to a step with the requests in', async () => {
    const ds = new FixtureDataSource('onboarding');
    await ds.saveOnboarding({ via: 'file' });
    expect(requestsSoFar((await ds.getOnboarding())!)).toBe(112);
    resetSession('onboarding');
    const jumped = dataSourceFor('onboarding', null, null, null, 'models');
    const o = await jumped.getOnboarding();
    expect(o?.step).toBe('models');
    expect(requestsSoFar(o!)).toBe(112);
    expect(o?.connect.key_last4).toBe('4f2a');
  });
});

describe('onboarding helpers', () => {
  it('names the organisation from the email domain', () => {
    expect(orgNameFromEmail('asha.example@halden-payments.example')).toBe('Halden Payments');
    expect(orgNameFromEmail('nobody')).toBe('');
  });
  it('reveals nothing before the key and everything once all is set', () => {
    const a = [{ at: '2026-12-04T08:14:00Z', requests: 1 }, { at: '2026-12-04T08:20:00Z', requests: 112 }];
    expect(revealed(a, { keyAt: null, all: false }, 0)).toEqual([]);
    expect(revealed(a, { keyAt: null, all: true }, 0)).toEqual(a);
    expect(revealed(a, { keyAt: 0, all: false }, 3000)).toEqual([a[0]]);
    expect(revealed(a, { keyAt: 0, all: false }, 3000 + 6000)).toEqual(a);
  });
});
