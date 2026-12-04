// One shared, symmetric scale per screen, centred on the baseline (zero = what you run today).
export interface Scale {
  /** Half-width of the domain in points; the domain is [−max, +max]. */
  max: number;
}

export const MIN_SCALE = 5;

interface Bounds { ci_low: number; ci_high: number; quality_diff_pts?: number }

/** Max absolute bound rounded up to whole points, never below ±5. */
export function sharedScale(items: Bounds[], extra: number[] = []): Scale {
  let m = 0;
  for (const r of items) {
    m = Math.max(m, Math.abs(r.ci_low), Math.abs(r.ci_high), Math.abs(r.quality_diff_pts ?? 0));
  }
  for (const v of extra) m = Math.max(m, Math.abs(v));
  return { max: Math.max(MIN_SCALE, Math.ceil(m - 1e-9)) };
}

/** Pixel position of value `v` on a bar `width` px wide, snapped to half pixels for crisp 1 px lines. */
export function scaleX(scale: Scale, v: number, width: number): number {
  const clamped = Math.max(-scale.max, Math.min(scale.max, v));
  return Math.round((width / 2 + (clamped * (width / 2)) / scale.max) * 2) / 2;
}
