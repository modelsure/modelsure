import type { Verdict } from '@fixtures/types';

/**
 * The rule from fixtures/types.ts (Run): ci_low ≥ −margin → switch; ci_high < −margin → don't switch;
 * otherwise not enough evidence. Screens show Run.verdict as given; this is used only where the app
 * itself moves an interval (in-session labels in fixture mode) and in tests.
 */
export function deriveVerdict(ciLow: number, ciHigh: number, marginPts: number): Verdict {
  if (ciLow >= -marginPts) return 'switch';
  if (ciHigh < -marginPts) return 'dont_switch';
  return 'not_enough_evidence';
}

export const VERDICTS: Verdict[] = ['switch', 'dont_switch', 'not_enough_evidence'];

/** CSS custom property holding the verdict colour. */
export function verdictVar(v: Verdict): string {
  return v === 'switch' ? 'var(--verdict-switch)' : v === 'dont_switch' ? 'var(--verdict-dont-switch)' : 'var(--verdict-insufficient)';
}

/** Tag on a row's recommended model while the current model retires (docs/12 §2.1: "least bad" is now "closest option"). */
export type RetireTag = 'best available' | 'closest option';

/**
 * `best available` when the recommended model is a switch; `closest option` only when no model on the
 * row is a switch. A non-switch pick on a row that has a switch gets no tag.
 */
export function retireTag(recommended: Verdict | undefined, rowVerdicts: Iterable<Verdict>): RetireTag | null {
  if (!recommended) return null;
  if (recommended === 'switch') return 'best available';
  for (const v of rowVerdicts) if (v === 'switch') return null;
  return 'closest option';
}
