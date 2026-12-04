import type { Verdict } from '@fixtures/types';
import type { Scale } from '../lib/scale';
import { scaleX } from '../lib/scale';
import { fmtInterval, fmtSigned } from '../lib/format';
import { verdictVar } from '../lib/verdict';

/**
 * 184 × 16 interval plot on the screen's shared symmetric scale. Layers back to front (guidelines §6):
 * run-to-run variation band, track, dashed allowed drop, zero line (your current model), range in the answer colour with
 * end ticks, point estimate.
 */
export function IntervalBar({ low, high, point, verdict, scale, margin, noise, width = 184, height = 16 }: {
  low: number;
  high: number;
  point: number;
  verdict: Verdict | null;
  scale: Scale;
  margin: number;
  noise?: [number, number];
  width?: number;
  height?: number;
}) {
  const x = (v: number) => scaleX(scale, v, width);
  const m = height / 2;
  const c = verdict ? verdictVar(verdict) : 'var(--data-interval)';
  const label = `Quality ${fmtInterval(point, low, high)} points compared with your current model; allowed drop ${fmtSigned(-margin, { digits: 0 })}`;
  return (
    <svg className="ibar" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}>
      {noise && <rect x={x(noise[0])} y={2} width={Math.max(0, x(noise[1]) - x(noise[0]))} height={height - 4} fill="var(--data-noise)" />}
      <line x1={0} x2={width} y1={m} y2={m} stroke="var(--data-track)" strokeWidth={1} />
      <line x1={x(-margin)} x2={x(-margin)} y1={2} y2={height - 2} stroke="var(--data-margin)" strokeWidth={1} strokeDasharray="2 2" />
      <line x1={x(0)} x2={x(0)} y1={0} y2={height} stroke="var(--data-baseline)" strokeWidth={1} />
      <line x1={x(low)} x2={x(high)} y1={m} y2={m} stroke={c} strokeWidth={2} />
      <line x1={x(low)} x2={x(low)} y1={m - 3} y2={m + 3} stroke={c} strokeWidth={1.5} />
      <line x1={x(high)} x2={x(high)} y1={m - 3} y2={m + 3} stroke={c} strokeWidth={1.5} />
      <rect x={x(point) - 1} y={m - 5} width={2} height={10} fill="var(--data-point)" />
    </svg>
  );
}
