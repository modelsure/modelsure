// Eval budget arithmetic (v2 spec §3.4). Allocation = monthly × share of spend; pinned workloads take their
// amount first and the rest is split by share.
import type { EvalBudget, Workload } from '@fixtures/types';

/** Allocated USD per workload. `pins` holds the pinned amounts. */
export function allocate(monthlyUsd: number | null, workloads: Pick<Workload, 'id' | 'share_of_spend_pct'>[], pins: Map<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  if (monthlyUsd === null) { for (const w of workloads) out.set(w.id, 0); return out; }
  let pinned = 0;
  for (const w of workloads) if (pins.has(w.id)) { out.set(w.id, pins.get(w.id)!); pinned += pins.get(w.id)!; }
  const rest = workloads.filter((w) => !pins.has(w.id));
  const shareSum = rest.reduce((n, w) => n + w.share_of_spend_pct, 0);
  const left = Math.max(0, monthlyUsd - pinned);
  for (const w of rest) out.set(w.id, shareSum > 0 ? Math.round((left * w.share_of_spend_pct / shareSum) * 100) / 100 : 0);
  return out;
}

/** Budget left this month; null without a monthly budget. */
export function budgetLeft(b: Pick<EvalBudget, 'monthly_usd' | 'spent_usd' | 'committed_usd'>): number | null {
  return b.monthly_usd === null ? null : Math.max(0, b.monthly_usd - b.spent_usd - b.committed_usd);
}

/** Parses the monthly amount field: `600`, `$600`, `1,200`. null for an empty field; NaN when not a number. */
export function parseUsd(text: string): number | null {
  const t = text.trim().replace(/^\$/, '').replace(/,/g, '');
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : NaN;
}
