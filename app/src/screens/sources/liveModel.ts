// Sources · Live: pure helpers (v2 spec §3.3, §3.4). Live describes incoming records and bench freshness;
// it never shows a verdict.
import type { BenchFreshness, LiveState } from '@fixtures/types';
import { wilson } from '../../lib/proportion';

/** Status words (docs/12 §2.1 "still matches your traffic"). The status keys stay as the engine writes them. */
export const FRESHNESS_WORD: Record<BenchFreshness['status'], string> = {
  current: 'Matches',
  drifting: 'Changing',
  refresh_proposed: 'Refresh suggested',
};

/**
 * Share of today's sampled bodies whose stratum is in the bench, with its 95% Wilson interval. `n` is the
 * bodies sampled today for the workload (what `covers_pct` was computed on).
 */
export function coverage(f: Pick<BenchFreshness, 'covers_pct'>, n: number): { pct: number; low: number; high: number; n: number } {
  if (n <= 0) return { pct: f.covers_pct, low: 0, high: 100, n: 0 };
  const k = Math.round((f.covers_pct / 100) * n);
  const w = wilson(k, n);
  return { pct: f.covers_pct, low: w.low, high: w.high, n };
}

/** Status from the figures, as the engine sets it (§3.4): drifting above half the threshold, proposed above it. */
export function freshnessStatus(jsBits: number, threshold: number, newClusterPct = 0, clusterLimitPct = 5): BenchFreshness['status'] {
  if (jsBits > threshold || newClusterPct >= clusterLimitPct) return 'refresh_proposed';
  if (jsBits > 0.5 * threshold) return 'drifting';
  return 'current';
}

/** `0.075` bits: three decimals, never signed. */
export function fmtBits(v: number): string {
  return v.toFixed(3);
}

/** Workloads that need a look first: refresh proposed, then drifting, then by records today. */
export function sortLive(ws: LiveState['workloads']): LiveState['workloads'] {
  const rank = { refresh_proposed: 0, drifting: 1, current: 2 } as const;
  return [...ws].sort((a, b) => rank[a.freshness.status] - rank[b.freshness.status] || b.records_today - a.records_today || a.workload_id.localeCompare(b.workload_id));
}

/** `Mon 2026-12-07 02:00 UTC`. */
export function fmtRunAt(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const day = d.toLocaleString('en-US', { weekday: 'short', timeZone: 'UTC' });
  const p = (n: number) => String(n).padStart(2, '0');
  return `${day} ${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
}

/** Workload ids reserved by Sources routes; a new workload cannot take them (§3.1). */
export const RESERVED_WORKLOAD_IDS = ['live', 'capture', 'connect'];

/** The first problem with a proposed workload name, written as the fix; null when it can be used. */
export function workloadNameProblem(name: string, taken: string[]): string | null {
  const n = name.trim();
  if (!n) return 'Enter a name, for example fastag-recharge.';
  if (!/^[a-z0-9][a-z0-9-]{1,47}$/.test(n)) return 'Use lower-case letters, digits and hyphens, 2 to 48 characters, for example fastag-recharge.';
  if (RESERVED_WORKLOAD_IDS.includes(n)) return `${n} is reserved. Pick another name.`;
  if (taken.includes(n)) return `${n} is already a workload. Pick another name.`;
  return null;
}
