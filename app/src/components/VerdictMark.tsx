import type { Verdict } from '@fixtures/types';
import { verdictVar } from '../lib/verdict';

/** Disc (switch), 2 px cross (don't switch), 1.5 px ring (not enough evidence). Decorative: always next to the word. */
export function VerdictMark({ verdict, size = 10 }: { verdict: Verdict; size?: number }) {
  const c = verdictVar(verdict);
  return (
    <svg width={size} height={size} viewBox="0 0 10 10" aria-hidden="true" focusable="false">
      {verdict === 'switch' && <circle cx="5" cy="5" r="5" fill={c} />}
      {verdict === 'dont_switch' && (
        <path d="M1.5 1.5L8.5 8.5M8.5 1.5L1.5 8.5" stroke={c} strokeWidth="2" strokeLinecap="square" fill="none" />
      )}
      {verdict === 'not_enough_evidence' && <circle cx="5" cy="5" r="4.25" fill="none" stroke={c} strokeWidth="1.5" />}
    </svg>
  );
}
