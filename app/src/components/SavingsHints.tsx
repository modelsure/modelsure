import { useState } from 'react';
import type { CostOptimizationHint } from '@fixtures/types';
import { hintText, sortHints } from '../lib/plain';
import { fmtCount, fmtDollars } from '../lib/format';

const FIRST = 3;

/**
 * "Savings without changing models" (docs/13 §4): batch, prompt caching, token count difference and under-used
 * reserved capacity, from the cost projection's plain summaries. At most three; the rest one click away. Renders
 * nothing when there are no hints.
 */
export function SavingsHints({ hints, id = 'savings-hints' }: { hints: CostOptimizationHint[] | undefined; id?: string }) {
  const [all, setAll] = useState(false);
  if (!hints?.length) return null;
  const sorted = sortHints(hints);
  const shown = all ? sorted : sorted.slice(0, FIRST);
  const total = hints.reduce((n, h) => n + (h.estimated_monthly_saving_usd ?? 0), 0);
  return (
    <section className="hints" aria-labelledby={id}>
      <div className="hints-head">
        <h2 className="hints-title" id={id}>Savings without changing models</h2>
        {total >= 1 && <span className="hints-total">up to about <span className="num">{fmtDollars(total)}</span> a month</span>}
      </div>
      <ul className="hints-list">
        {shown.map((h) => {
          const t = hintText(h);
          return (
            <li key={`${h.kind}-${h.workload_ids.join(',')}`}>
              <span>{t.text}</span>
              {t.money && <span className="hints-money">{t.money}</span>}
            </li>
          );
        })}
      </ul>
      {sorted.length > FIRST && (
        <button type="button" className="hints-more" aria-expanded={all} onClick={() => setAll((a) => !a)}>
          {all ? 'Show fewer' : `${fmtCount(sorted.length - FIRST)} more`}
        </button>
      )}
    </section>
  );
}
