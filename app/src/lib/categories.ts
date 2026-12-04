/**
 * Categorical colours (brand §3): `--cat-1..6` in rank order, largest first, at most six; the sixth is
 * "other". Every series carries its text label. Never a verdict, never a number's colour.
 */
export interface CategoryItem { key: string; label: string; value: number }

/** Rank items by value, largest first, and give each its `--cat-N` slot (1–5; 6 for everything after the fifth).
 *  Fewer than two items get no slot. */
export function categorySlots(items: CategoryItem[]): Map<string, number> {
  // One category needs no colour: there is nothing to tell apart.
  if (items.length < 2) return new Map();
  const ranked = [...items].sort((a, b) => b.value - a.value || a.key.localeCompare(b.key));
  const many = ranked.length > 6;
  return new Map(ranked.map((it, i) => [it.key, many && i >= 5 ? 6 : i + 1]));
}
