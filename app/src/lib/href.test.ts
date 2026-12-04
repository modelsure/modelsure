import { describe, expect, it } from 'vitest';
import {
  caseNoOf, cellKey, parseSel, toAgreement, toCase, toCell, toCheckEmail, toCompare, toConnect, toCost, toHome, toLabel, toLogin, toMatrix,
  toReviewSession, toRubrics, toSettings, toSignOff, toSignup, toTraffic, toWelcome, toWorkload,
} from './href';

const from = '?scenario=fleet-cost&state=empty&at=before&other=1';

describe('href builders', () => {
  it('carry scenario and state, and nothing else from the current URL', () => {
    expect(toMatrix({}, from)).toBe('/matrix?scenario=fleet-cost&state=empty');
    expect(toCost({ plan: 'all:gemma-4-27b-it' }, from)).toBe('/matrix/cost?scenario=fleet-cost&state=empty&plan=all%3Agemma-4-27b-it');
  });
  it('encode path params (contender ids contain @ and .)', () => {
    expect(toCell('support-triage', 'claude-haiku-5-5@anthropic', '')).toBe('/cases/support-triage/claude-haiku-5-5%40anthropic');
    expect(toCase('a', 'gpt-5.4@low', 'c0214', 'worse', '')).toBe('/cases/a/gpt-5.4%40low/c0214?filter=worse');
  });
  it('builds selections the Matrix reads back', () => {
    const sel = [cellKey('a', 'x@y'), cellKey('b', 'z')];
    const url = toMatrix({ at: 'after', sel }, '');
    expect(url).toBe('/matrix?at=after&sel=a~x@y,b~z');
    expect(parseSel(new URLSearchParams(url.split('?')[1]).get('sel'))).toEqual(new Set(sel));
  });
  it('carries the demo session overrides and builds the v2 routes', () => {
    const f = '?scenario=live-capture&mode=cloud&as=reviewer&x=1';
    expect(toMatrix({}, f)).toBe('/matrix?scenario=live-capture&mode=cloud&as=reviewer');
    expect(toLabel('b-v1', 'c@x', '')).toBe('/review/b-v1?contender=c@x');
    expect(toLabel(undefined, undefined, '')).toBe('/review');
    expect(toReviewSession('b-v1', undefined, '')).toBe('/review/b-v1');
    expect(toRubrics('loan-eligibility', '')).toBe('/review/rubrics/loan-eligibility');
    expect(toAgreement('loan-eligibility-v2', '')).toBe('/review/agreement?bench=loan-eligibility-v2');
    expect(toConnect('litellm', '')).toBe('/sources/connect?via=litellm');
    expect(toSignOff('recommended', '')).toBe('/matrix/cost?plan=recommended&signoff=1');
  });
  it('builds the v3 routes: Home, the Cloud flow and the kept URLs behind Compare and Traffic', () => {
    const f = '?scenario=onboarding&mode=cloud&step=models';
    expect(toHome(f)).toBe('/?scenario=onboarding&mode=cloud');
    expect(toSignup('')).toBe('/signup');
    expect(toLogin('')).toBe('/login');
    expect(toCheckEmail(f)).toBe('/check-email?scenario=onboarding&mode=cloud');
    expect(toWelcome('connect', f)).toBe('/welcome/connect?scenario=onboarding&mode=cloud');
    expect(toCompare('')).toBe('/matrix');
    expect(toTraffic('')).toBe('/sources');
    expect(toSettings('organisation', '')).toBe('/settings#organisation');
  });
  it('builds workload diffs and case numbers', () => {
    expect(toWorkload('loan-eligibility', { from: 'loan-eligibility-v2', to: 'loan-eligibility-v3' }, '')).toBe('/sources/loan-eligibility?diff=loan-eligibility-v2..loan-eligibility-v3');
    expect(caseNoOf('support-triage-v1:c0214')).toBe('c0214');
  });
});

import { changesFor } from './snapshots';
import type { Run, Snapshot } from '@fixtures/types';

describe('changesFor', () => {
  const run = (id: string, c: string, v: Run['verdict']) => ({ id, bench_id: 'b', contender_id: c, verdict: v }) as Run;
  const snap = (id: string, as_of: string, runs: Run[]) => ({ id, as_of, runs }) as Snapshot;
  const s1 = snap('before', '2026-12-02', [run('r1', 'x', 'switch')]);
  const s2 = snap('after', '2026-12-03', [run('r1', 'x', 'switch'), run('r2', 'y', 'not_enough_evidence')]);
  it('reads an old event against the first snapshot that has its runs', () => {
    const r = changesFor([s1, s2], ['r1'], '2026-11-24');
    expect(r.atSnapshotId).toBe('before');
    expect(r.changes[0]!.before).toBeNull();
  });
  it('marks cells of a new column as new', () => {
    const r = changesFor([s1, s2], ['r2'], '2026-12-03');
    expect(r.atSnapshotId).toBe('after');
    expect(r.changes.map((c) => [c.before, c.after])).toEqual([[null, 'not_enough_evidence']]);
  });
});
