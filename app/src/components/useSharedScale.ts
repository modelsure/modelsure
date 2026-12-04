import { useMemo } from 'react';
import type { Run } from '@fixtures/types';
import { sharedScale, type Scale } from '../lib/scale';

/** One symmetric domain for every bar on the screen: max abs bound rounded up to whole points, min ±5. */
export function useSharedScale(runs: Run[]): Scale {
  return useMemo(() => sharedScale(runs, runs.map((r) => r.margin_pts)), [runs]);
}
