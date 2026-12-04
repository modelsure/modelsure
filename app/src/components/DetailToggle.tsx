import type { DetailLevel } from '@fixtures/types';
import { useDetail } from '../lib/detail';

const ITEMS: { level: DetailLevel; label: string }[] = [{ level: 'simple', label: 'Simple' }, { level: 'detailed', label: 'Detailed' }];

/** Simple · Detailed (docs/12 §2.2.2). Writes the same setting as Settings → Display and the account menu. */
export function DetailToggle({ label = 'Show results' }: { label?: string }) {
  const { level, setLevel } = useDetail();
  return (
    <div className="seg seg-buttons" role="group" aria-label={label}>
      {ITEMS.map((it) => (
        <button key={it.level} type="button" aria-pressed={level === it.level} onClick={() => setLevel(it.level)}>{it.label}</button>
      ))}
    </div>
  );
}
