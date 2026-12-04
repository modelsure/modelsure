// A meter on a fixed maximum: used (solid ink) then booked (hatched), on a hairline track. Not a gauge: a
// straight bar from zero, with its numbers as text beside it.
import css from './charts.module.css';

export function Meter({ used, booked = 0, max, label }: { used: number; booked?: number; max: number; label: string }) {
  const u = max > 0 ? Math.min(100, (used / max) * 100) : 0;
  const b = max > 0 ? Math.max(0, Math.min(100 - u, (booked / max) * 100)) : 0;
  return (
    <div className={css.meter} role="img" aria-label={label}>
      <span className={css.meterUsed} style={{ width: `${u}%` }} />
      {b > 0 && <span className={css.meterBooked} style={{ left: `${u}%`, width: `${b}%` }} />}
    </div>
  );
}
