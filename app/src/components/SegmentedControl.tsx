import { Link, useLocation } from 'react-router';

export interface SegmentItem { label: string; href: string }

/**
 * Links styled as a segmented control (Verdicts · Cost · Watch). The current item gets aria-current.
 * By default the item whose path equals the current path is current; pass `current` (an index) to override,
 * e.g. for items that differ only in their query string.
 */
export function SegmentedControl({ items, current, label }: { items: SegmentItem[]; current?: number; label?: string }) {
  const { pathname } = useLocation();
  const idx = current ?? items.findIndex((it) => it.href.split('?')[0] === pathname);
  return (
    <nav className="seg" aria-label={label}>
      {items.map((it, i) => (
        <Link key={it.label} to={it.href} aria-current={i === idx ? 'page' : undefined}>{it.label}</Link>
      ))}
    </nav>
  );
}
