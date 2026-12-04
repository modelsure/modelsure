// Strata shares between two bench versions. Pure.
export interface StrataRow { stratum: string; before: number | null; after: number | null }

/** Merge two strata lists (share of traffic, %) into rows, in the newer version's order, then removed ones. */
export function strataRows(before: { id: string; share_of_traffic_pct: number }[], after: { id: string; share_of_traffic_pct: number }[]): StrataRow[] {
  const b = new Map(before.map((s) => [s.id, s.share_of_traffic_pct]));
  const rows: StrataRow[] = after.map((s) => ({ stratum: s.id, before: b.get(s.id) ?? null, after: s.share_of_traffic_pct }));
  for (const s of before) if (!after.some((a) => a.id === s.id)) rows.push({ stratum: s.id, before: s.share_of_traffic_pct, after: null });
  return rows;
}

/** The row that moved most, by absolute change in share. */
export function largestShift(rows: StrataRow[]): StrataRow | null {
  let best: StrataRow | null = null;
  let d = -1;
  for (const r of rows) {
    const x = Math.abs((r.after ?? 0) - (r.before ?? 0));
    if (x > d) { d = x; best = r; }
  }
  return best && d > 0 ? best : null;
}
