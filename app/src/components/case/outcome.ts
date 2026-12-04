import type { Bench, Case, Check } from '@fixtures/types';

export type Outcome = Case['contenders'][string]['outcome'];

/** Plain words for a case outcome, compared with what you run today. */
export function outcomeWord(o: Outcome): string {
  switch (o) {
    case 'agree': return 'same answer';
    case 'better': return 'judged better';
    case 'worse': return 'judged worse';
    case 'tie': return 'judged a tie';
    case 'check_fail': return 'check fails';
    case 'rule_fail': return 'rule fails';
  }
}

/** Score per case from fixtures/README: agree 0, better +1, worse −1, tie 0, check or rule failure −1. */
export function outcomeScore(o: Outcome): number {
  switch (o) {
    case 'better': return 1;
    case 'worse': case 'check_fail': case 'rule_fail': return -1;
    default: return 0;
  }
}

/** `+1`, `−1`, ` 0`. */
export function fmtScore(s: number): string {
  return s > 0 ? `+${s}` : s < 0 ? `−${-s}` : ' 0';
}

export interface CheckResult { check: Check; result: 'pass' | 'fail' | 'differs' | 'agrees' }

/**
 * Result of every bench check on the contender's output. `failed_checks` lists the failures; every other
 * check passed. An agreement check reads "agrees", or "differs" when the case went to the judge.
 */
export function checkResults(checks: Check[], failed: string[], outcome: Outcome): CheckResult[] {
  const judged = outcome === 'better' || outcome === 'worse' || outcome === 'tie';
  return checks.map((check) => {
    if (failed.includes(check.id)) return { check, result: check.kind === 'agreement' ? 'differs' : 'fail' };
    if (check.kind === 'agreement') return { check, result: judged ? 'differs' : 'agrees' };
    return { check, result: 'pass' };
  });
}

/**
 * How much one case of a stratum counts towards the interval: its share of live traffic divided by its
 * share of the bench. 1.00 means the bench samples it in proportion.
 */
export function stratumWeight(bench: Bench, stratum: string): number | null {
  const s = bench.strata.find((x) => x.id === stratum);
  if (!s || !s.cases || !bench.case_count) return null;
  return (s.share_of_traffic_pct / 100) / (s.cases / bench.case_count);
}

/** Counts per stratum, in the bench's stratum order, then any others in first-seen order. */
export function strataCounts(cases: Case[], order: string[] = []): { id: string; n: number }[] {
  const m = new Map<string, number>();
  for (const c of cases) m.set(c.stratum, (m.get(c.stratum) ?? 0) + 1);
  const ids = [...order.filter((id) => m.has(id)), ...[...m.keys()].filter((id) => !order.includes(id))];
  return ids.map((id) => ({ id, n: m.get(id)! }));
}
