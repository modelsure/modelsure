import { categorySlots, type CategoryItem } from '../lib/categories';

/** A 10 px square in the category's colour, placed before its text label. */
export function CatSwatch({ slot }: { slot: number | undefined }) {
  if (!slot) return null;
  return <span className="cat-sq" aria-hidden="true" style={{ background: `var(--cat-${slot})` }} />;
}

/**
 * A labelled stacked bar of categories (brand §8.7): one segment per category in rank order, a legend
 * with the label and share under it.
 */
export function CategoryBar({ items, label, format }: { items: CategoryItem[]; label: string; format?: (v: number) => string }) {
  const total = items.reduce((n, it) => n + it.value, 0);
  if (!total || items.length < 2) return null;
  const slots = categorySlots(items);
  const groups = new Map<number, { label: string; value: number }>();
  for (const it of items) {
    const s = slots.get(it.key)!;
    const g = groups.get(s);
    if (g) { g.label = 'other'; g.value += it.value; } else groups.set(s, { label: it.label, value: it.value });
  }
  const rows = [...groups.entries()].sort((a, b) => a[0] - b[0]);
  const pct = (v: number) => Math.round((v / total) * 100);
  return (
    <figure className="catbar">
      <div className="catbar-stack" role="img" aria-label={`${label}: ${rows.map(([, g]) => `${g.label} ${pct(g.value)}%`).join(', ')}`}>
        {rows.map(([s, g]) => <i key={s} style={{ flexGrow: g.value, background: `var(--cat-${s})` }} />)}
      </div>
      <figcaption className="catbar-legend" aria-hidden="true">
        {rows.map(([s, g]) => (
          <span key={s} className="catbar-item">
            <CatSwatch slot={s} />
            <span className="catbar-name">{g.label}</span>
            <span className="num">{format ? format(g.value) : `${pct(g.value)}%`}</span>
          </span>
        ))}
      </figcaption>
    </figure>
  );
}
