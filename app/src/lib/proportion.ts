// Percent agreement with a 95% Wilson interval (v2 spec §3.4): the figure Review · Agreement shows.

/** Wilson score interval for k successes out of n, in percent. n = 0 gives [0, 100]. */
export function wilson(k: number, n: number, z = 1.959964): { pct: number; low: number; high: number } {
  if (n <= 0) return { pct: 0, low: 0, high: 100 };
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { pct: p * 100, low: Math.max(0, centre - half) * 100, high: Math.min(1, centre + half) * 100 };
}
