import { describe, expect, it } from 'vitest';
import { FixtureDataSource, isScenarioAvailable, loadScenario } from './FixtureDataSource';
import { dataSourceFor } from './context';
import { signOffRefusal } from '../lib/signoff';

describe('v2 data source', () => {
  it('reads the deployment and a session member; ?mode= and ?as= override it', async () => {
    const ds = new FixtureDataSource('first-run');
    const s = await ds.getSession();
    expect(s.deployment.mode).toBe('self_hosted');
    expect(s.deployment.version).toBe('0.4.0');
    // Self-hosted Community has no roles: the person at the app can use all of it.
    expect(s.member.role).toBe('admin');
    const cloud = await new FixtureDataSource('first-run', { mode: 'cloud' }).getSession();
    expect(cloud.deployment.mode).toBe('cloud');
    expect(cloud.deployment.ingest_url).toBe('https://ingest.us.modelsure.dev/ingest/v1/traces');
    expect(cloud.deployment.provider_keys.every((k) => k.storage === 'encrypted' && k.last4?.length === 4)).toBe(true);
    const rev = await new FixtureDataSource('fleet-cost', { as: 'reviewer' }).getSession();
    expect(rev.member.role).toBe('reviewer');
    expect(rev.member.invited_by).toBeTruthy();
  });

  it('keeps one data source per scenario, state and override', () => {
    expect(dataSourceFor('fleet-cost', null, 'cloud', 'labeller')).toBe(dataSourceFor('fleet-cost', null, 'cloud', 'reviewer'));
    expect(dataSourceFor('fleet-cost', null, null, null)).not.toBe(dataSourceFor('fleet-cost', null, 'cloud', null));
  });

  it('derives budget spend from this month\'s runs and validates a save', async () => {
    const ds = new FixtureDataSource('first-run');
    const b = await ds.getBudget();
    expect(b.monthly_usd).toBeNull();
    expect(b.max_run_usd).toBe(25);
    await expect(ds.saveBudget({ monthly_usd: Number.NaN, allocation: 'share_of_spend', early_stop: true, workloads: [] }))
      .rejects.toThrow('Enter a monthly amount in dollars, for example 600.');
    const saved = await ds.saveBudget({ monthly_usd: 600, allocation: 'share_of_spend', early_stop: true, workloads: [] });
    expect(saved.monthly_usd).toBe(600);
    expect(saved.workloads.reduce((n, w) => n + w.allocated_usd, 0)).toBeCloseTo(600, 0);
    expect((await ds.getActivity()).at(-1)!.action).toBe('budget.changed');
  });

  it('refuses a sign-off on a plan that moves a non-switch cell, with the exact text', async () => {
    const ds = new FixtureDataSource('forced-migration', { as: 'approver' });
    const snap = await ds.getSnapshot();
    const whatIf = snap.cost_projection.plans.find((p) => p.kind === 'what_if')!;
    await expect(ds.recordSignOff({ snapshotId: snap.id, planId: whatIf.id, note: 'x', format: 'patch' })).rejects.toThrow(/whose answer is not switch|what-if/);
    expect(signOffRefusal(1)).toBe('This plan moves 1 workload whose answer is not switch. A decision covers switch results, or the closest option when your current model retires.');
  });

  it('records a sign-off on the cheapest safe plan, newest first, and logs it', async () => {
    const ds = new FixtureDataSource('fleet-cost', { as: 'approver' });
    const snap = await ds.getSnapshot();
    const plan = snap.cost_projection.plans.find((p) => p.kind === 'cheapest_safe')!;
    await expect(ds.recordSignOff({ snapshotId: snap.id, planId: plan.id, note: ' ', format: 'litellm' })).rejects.toThrow('Write a note');
    const so = await ds.recordSignOff({ snapshotId: snap.id, planId: plan.id, note: 'Ship it.', format: 'litellm' });
    expect(so.diff_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(so.moves.every((m) => m.verdict === 'switch' || m.least_bad)).toBe(true);
    expect((await ds.listSignOffs())[0]!.id).toBe(so.id);
    expect((await ds.getActivity()).at(-1)!.action).toBe('signoff.recorded');
    const viewer = new FixtureDataSource('fleet-cost', { as: 'viewer' });
    await expect(viewer.recordSignOff({ snapshotId: snap.id, planId: plan.id, note: 'x', format: 'litellm' })).rejects.toThrow('Only an approver');
  });

  it('invites a reviewer by review link on self-hosted Community', async () => {
    const ds = new FixtureDataSource('first-run');
    const r = await ds.invite({ email: null, role: 'reviewer', workloadIds: null, languages: ['hi-Latn'] });
    expect(r.member.access).toBe('review_link');
    expect(r.reviewLink).toMatch(/\/review\?link=/);
    await expect(ds.invite({ email: null, role: 'editor', workloadIds: null, languages: [] })).rejects.toThrow('reviewers only');
  });

  it('live-capture: present, or clearly not available', async () => {
    if (!isScenarioAvailable('live-capture')) {
      await expect(loadScenario('live-capture')).rejects.toThrow('not available in this build');
      return;
    }
    const ds = new FixtureDataSource('live-capture');
    expect((await ds.getSession()).deployment.mode).toBe('cloud');
    expect(await ds.getLive()).not.toBeNull();
    expect((await ds.listSignOffs()).length).toBeGreaterThan(0);
    const a = (await ds.listAssignments({ reviewer: 'reviewer.zoya' }))[0]!;
    const ag = await ds.getAgreement(a.bench_id);
    expect(ag && [Math.round(ag.pct), Math.round(ag.ci95_low), Math.round(ag.ci95_high)]).toEqual([83, 55, 95]);
  });
});
