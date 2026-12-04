// Pure helpers for blind labelling: a per-session seed, which side each output sits on, queue order, keys.
import type { Label } from '@fixtures/types';

/** FNV-1a, 32 bit. Stable across browsers; enough to scatter case ids. */
export function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Which output is shown on the left for this case. Fixed for a seed, so undo shows the same layout. */
export function baselineOnLeft(seed: string, caseId: string): boolean {
  return (hash(`${seed}|${caseId}`) & 1) === 0;
}

/** Cases in a seeded order that says nothing about their outcome. */
export function shuffled<T extends { id: string }>(items: T[], seed: string): T[] {
  return [...items].sort((a, b) => hash(`${seed}#${a.id}`) - hash(`${seed}#${b.id}`) || a.id.localeCompare(b.id));
}

export type Choice = 'left' | 'right' | 'tie' | 'skip' | 'undo' | 'help';

/** A left better · B right better · T tie · S skip · U undo · ? keys. Number keys belong to the rubric criteria. */
export function keyToChoice(key: string): Choice | null {
  switch (key.toLowerCase()) {
    case 'a': return 'left';
    case 'b': return 'right';
    case 't': return 'tie';
    case 's': return 'skip';
    case 'u': return 'undo';
    case '?': return 'help';
    default: return null;
  }
}

/** The label to store, given the side chosen and where the baseline sat. */
export function toHuman(choice: 'left' | 'right' | 'tie', baselineLeft: boolean): Label['human'] {
  if (choice === 'tie') return 'tie';
  const leftIs: Label['human'] = baselineLeft ? 'baseline' : 'contender';
  const rightIs: Label['human'] = baselineLeft ? 'contender' : 'baseline';
  return choice === 'left' ? leftIs : rightIs;
}

const SEED_KEY = 'ms-label-seed';

/** One seed per browser session. */
export function sessionSeed(): string {
  try {
    let s = sessionStorage.getItem(SEED_KEY);
    if (!s) {
      s = Math.random().toString(36).slice(2, 10);
      sessionStorage.setItem(SEED_KEY, s);
    }
    return s;
  } catch {
    return 'session';
  }
}

/** `1`–`9` → the index of the rubric criterion it ticks, when the rubric has that many; else null. */
export function keyToCriterion(key: string, count: number): number | null {
  if (!/^[1-9]$/.test(key)) return null;
  const i = Number(key) - 1;
  return i < Math.min(9, count) ? i : null;
}

/** Ticks or unticks one criterion id, keeping the rubric's order. */
export function toggleCriterion(ticked: string[], id: string, order: string[]): string[] {
  const next = ticked.includes(id) ? ticked.filter((x) => x !== id) : [...ticked, id];
  return order.filter((x) => next.includes(x));
}
