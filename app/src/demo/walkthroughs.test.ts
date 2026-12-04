import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Scenario } from '@fixtures/types';
import { WALKTHROUGHS, currentStep, stepHref } from './walkthroughs';

const load = (id: string): Scenario =>
  JSON.parse(readFileSync(new URL(`../../../fixtures/data/${id}.json`, import.meta.url), 'utf8')) as Scenario;

describe('walkthroughs', () => {
  it('cover the eight scenarios in story order', () => {
    expect(WALKTHROUGHS.map((w) => w.id)).toEqual(['first-run', 'forced-migration', 'fleet-cost', 'agent-tools', 'watch-release', 'regression-caught', 'live-capture', 'onboarding']);
  });

  it('D8 walks every onboarding step in order and ends on Home', () => {
    const w = WALKTHROUGHS.find((x) => x.id === 'onboarding')!;
    expect(w.steps.map((s) => s.path)).toEqual(['/signup', '/welcome/org', '/welcome/connect', '/welcome/workloads', '/welcome/models', '/welcome/budget', '/welcome/results', '/']);
    expect(stepHref(w, w.steps[2]!)).toBe('/welcome/connect?scenario=onboarding&step=connect');
  });

  it('no step points at the old /label route', () => {
    for (const w of WALKTHROUGHS) for (const step of w.steps) expect(step.path.startsWith('/label'), `${w.id}: ${step.title}`).toBe(false);
  });

  // Every deep link must land on real fixture data: a fixture regeneration that renames an id fails here.
  for (const w of WALKTHROUGHS) {
    it(`${w.id}: every step points at ids that exist`, () => {
      const s = load(w.id);
      const W = new Map(s.workloads.map((x) => [x.id, x]));
      const C = new Set(s.contenders.map((x) => x.id));
      for (const step of w.steps) {
        const parts = step.path.split('/').filter(Boolean).map(decodeURIComponent);
        const p = step.params ?? {};
        if (p.at) expect(s.snapshots.map((x) => x.id), step.title).toContain(p.at);
        if (p.sel) for (const k of p.sel.split(',')) {
          const [wl, ct] = k.split('~');
          expect(W.has(wl!), `${step.title}: ${wl}`).toBe(true);
          expect(C.has(ct!), `${step.title}: ${ct}`).toBe(true);
        }
        if (parts[0] === 'cases') {
          const wl = W.get(parts[1]!);
          expect(wl, `${step.title}: workload ${parts[1]}`).toBeDefined();
          expect(C.has(parts[2]!), `${step.title}: contender ${parts[2]}`).toBe(true);
          const cases = s.cases.filter((c) => c.bench_id === wl!.current_bench_id && c.contenders[parts[2]!]);
          expect(cases.length, `${step.title}: case text`).toBeGreaterThan(0);
          if (parts[3]) expect(cases.some((c) => c.id.endsWith(`:${parts[3]}`)), `${step.title}: ${parts[3]}`).toBe(true);
          if (p.stratum) expect(cases.some((c) => c.stratum === p.stratum)).toBe(true);
          if (p.filter === 'failed_checks') {
            expect(cases.some((c) => ['check_fail', 'rule_fail'].includes(c.contenders[parts[2]!]!.outcome)), `${step.title}: failures`).toBe(true);
          }
        }
        if (parts[0] === 'sources' && parts[1] && !['live', 'capture', 'connect'].includes(parts[1])) expect(W.has(parts[1]), step.title).toBe(true);
        if (parts[0] === 'sources' && parts[1] === 'live') expect(s.live, `${step.title}: live`).toBeTruthy();
        if (p.bench) expect(s.benches.some((b) => b.id === p.bench), `${step.title}: ${p.bench}`).toBe(true);
        if (parts[0] === 'review' && parts[1] === 'rubrics' && parts[2]) expect(s.rubrics?.some((r) => r.workload_id === parts[2]), step.title).toBe(true);
        if (parts[0] === 'review' && parts[1] && !['rubrics', 'agreement', 'curation'].includes(parts[1])) {
          expect(s.benches.some((b) => b.id === parts[1]), step.title).toBe(true);
          expect(C.has(p.contender!), step.title).toBe(true);
          if (p.as === 'reviewer') {
            expect(s.review_assignments?.some((a) => a.bench_id === parts[1] && a.contender_id === p.contender), `${step.title}: assignment`).toBe(true);
          }
        }
        if (p.plan) expect(s.snapshots.at(-1)!.cost_projection.plans.some((x) => x.id === p.plan), step.title).toBe(true);
        if (p.diff) for (const id of p.diff.split('..')) expect(s.benches.some((b) => b.id === id), id).toBe(true);
      }
    });
  }

  it('builds deep links in the step scenario and finds the step back from the URL', () => {
    const w = WALKTHROUGHS.find((x) => x.id === 'agent-tools')!;
    const label = w.steps.findIndex((s) => s.path.startsWith('/review/'));
    const href = stepHref(w, w.steps[label]!);
    expect(href).toBe('/review/procurement-agent-v1?scenario=agent-tools&contender=claude-haiku-5-5@bedrock');
    const [path, search] = href.split('?');
    expect(currentStep(w, path!, `?${search}&state=error`)).toBe(label);
    expect(currentStep(w, '/settings', '')).toBe(-1);
    // A path shared by two steps resolves to the one whose params match.
    const back = w.steps.findIndex((s) => s.params?.sel);
    expect(currentStep(w, '/matrix', '?scenario=agent-tools&sel=procurement-agent~claude-haiku-5-5@bedrock')).toBe(back);
    expect(currentStep(w, '/matrix', '?scenario=agent-tools')).toBe(0);
  });
});
