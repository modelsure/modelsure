import { describe, expect, it } from 'vitest';
import { AVAILABLE_SCENARIO_IDS, FixtureDataSource, SCENARIO_IDS, isScenarioAvailable, loadModels, loadScenario } from './FixtureDataSource';
import { findProblems, findWarnings } from './validate';
import { deriveVerdict } from '../lib/verdict';

describe('fixtures', () => {
  it('lists the eight scenarios in story order, and has the six v1 files', () => {
    expect(SCENARIO_IDS).toEqual(['first-run', 'forced-migration', 'fleet-cost', 'agent-tools', 'watch-release', 'regression-caught', 'live-capture', 'onboarding']);
    for (const id of SCENARIO_IDS.slice(0, 6)) expect(isScenarioAvailable(id), id).toBe(true);
  });

  for (const id of AVAILABLE_SCENARIO_IDS) {
    describe(id, () => {
      it('has no broken references', async () => {
        const [s, models] = await Promise.all([loadScenario(id), loadModels()]);
        expect(findProblems(s, models)).toEqual([]);
        const w = findWarnings(s);
        if (w.length) console.warn(`[fixture warning] ${id}:\n  ${w.join('\n  ')}`);
      });
      it('carries verdicts that follow the documented rule', async () => {
        const s = await loadScenario(id);
        for (const snap of s.snapshots) for (const r of snap.runs) {
          expect(r.verdict, r.id).toBe(deriveVerdict(r.ci_low, r.ci_high, r.margin_pts));
        }
      });
      it('serves the last snapshot by default (agent-tools: the one before labels), by id as stored, newest events first', async () => {
        const ds = new FixtureDataSource(id);
        // The onboarding scenario shows runs from its Results step on (docs/12 §7.2).
        if (id === 'onboarding') ds.setDemoStep('results');
        const s = await loadScenario(id);
        const snap = await ds.getSnapshot();
        const last = s.snapshots[s.snapshots.length - 1]!;
        expect(snap.id).toBe(id === 'agent-tools' ? s.snapshots[s.snapshots.length - 2]!.id : last.id);
        expect(await ds.getSnapshot(last.id)).toEqual(last);
        const ev = await ds.getWatchEvents();
        for (let i = 1; i < ev.length; i++) expect(ev[i - 1]!.detected_at >= ev[i]!.detected_at).toBe(true);
      });
      it('exports a diff for every plan', async () => {
        const ds = new FixtureDataSource(id);
        if (id === 'onboarding') ds.setDemoStep('results');
        const snap = await ds.getSnapshot();
        for (const p of snap.cost_projection.plans) {
          const text = await ds.exportDiff(p.id, 'litellm');
          expect(text).toContain(`--plan ${p.id}`);
          if (p.workloads_moved.length) expect(text).toContain('+++ b/config.yaml');
        }
      });
    });
  }
});

describe('demo states', () => {
  it('empty returns no runs', async () => {
    const ds = new FixtureDataSource('fleet-cost', { state: 'empty' });
    expect((await ds.getSnapshot()).runs).toEqual([]);
    expect(await ds.getWorkloads()).toEqual([]);
  });
  it('error throws text written as the fix', async () => {
    const ds = new FixtureDataSource('fleet-cost', { state: 'error' });
    await expect(ds.getWatchEvents()).rejects.toThrow('Model feed off. Watch runs on schedule only.');
  });
});

describe('labels in fixture mode (agent-tools)', () => {
  it('moves the interval from the before run to the after run as labels are added', async () => {
    const ds = new FixtureDataSource('agent-tools');
    const s = await loadScenario('agent-tools');
    const before = s.snapshots[0]!;
    const after = s.snapshots[s.snapshots.length - 1]!;
    const resolved = after.runs.find((r) => r.verdict === 'switch')!;
    const start = before.runs.find((r) => r.bench_id === resolved.bench_id && r.contender_id === resolved.contender_id)!;

    const st0 = await ds.getLabelState(resolved.bench_id, resolved.contender_id);
    expect(st0.done).toBe(0);
    expect(st0.target).toBeGreaterThan(0);
    expect([st0.ci_low, st0.ci_high]).toEqual([start.ci_low, start.ci_high]);
    expect((await ds.getSnapshot()).runs.find((r) => r.id === resolved.id)!.verdict).toBe(start.verdict);

    // The target is the bench's label_target; labels attach to the bench, so every contender's judged pairs count.
    const bench = s.benches.find((b) => b.id === resolved.bench_id)!;
    expect(st0.target).toBe(bench.label_target);
    const ids = [...new Set(before.runs.filter((r) => r.bench_id === resolved.bench_id).map((r) => r.contender_id))];
    let st = st0;
    for (const cid of ids) {
      const cases = await ds.listCases({ benchId: resolved.bench_id, contenderId: cid, filter: 'disagreements' });
      for (const c of cases.filter((x) => x.contenders[cid]?.judge)) {
        if (st.done >= st.target) break;
        await ds.submitLabel({ benchId: resolved.bench_id, contenderId: cid, caseId: c.id, human: 'tie' });
        st = await ds.getLabelState(resolved.bench_id, resolved.contender_id);
      }
    }
    expect(st.done).toBe(30);
    expect(st.done).toBe(st.target);
    expect([st.ci_low, st.ci_high]).toEqual([resolved.ci_low, resolved.ci_high]);
    expect(st.verdict).toBe('switch');
    expect((await ds.getSnapshot()).runs.find((r) => r.id === resolved.id)!.verdict).toBe('switch');

    st = await ds.undoLabel(resolved.bench_id, resolved.contender_id);
    expect(st.done).toBe(st.target - 1);
  });
});
