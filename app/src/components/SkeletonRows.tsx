/** Static --bg-subtle bars while data loads. No shimmer, no spinner. */
export function SkeletonRows({ rows, rowH = 40, label = 'Loading' }: { rows: number; rowH?: number; label?: string }) {
  const widths = [38, 22, 30, 18, 26];
  return (
    <div className="skeleton" role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        <div className="skeleton-row" key={i} style={{ height: rowH }}>
          <span className="skeleton-bar" style={{ width: `${widths[i % widths.length]}%` }} />
          <span className="skeleton-bar" style={{ width: '12%' }} />
          <span className="skeleton-bar" style={{ width: '16%' }} />
        </div>
      ))}
    </div>
  );
}
