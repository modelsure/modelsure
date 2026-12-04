import { Link } from 'react-router';
import type { EvalBudget } from '@fixtures/types';
import { fmtDollars, fmtMonth } from '../lib/format';
import { toSettings } from '../lib/href';

/**
 * One line, no chart (docs/12 §4):
 * `Testing budget December · $32 of $600 used · $45 booked for the next run · 0 waiting · Budget settings`.
 * Without a monthly maximum: `Testing budget December · no monthly maximum · $212 used · runs over $25 ask first`.
 */
export function BudgetLine({ budget, link = true }: { budget: EvalBudget; link?: boolean }) {
  const month = fmtMonth(budget.month);
  const held = budget.held_runs.length;
  return (
    <p className="budget-line">
      <span>Testing budget{month ? ` ${month}` : ''}</span>
      {budget.monthly_usd === null ? (
        <>
          <Sep /><span>no monthly maximum</span>
          <Sep /><span><span className="num">{fmtDollars(budget.spent_usd)}</span> used</span>
          <Sep /><span>runs over <span className="num">{fmtDollars(budget.max_run_usd)}</span> ask first</span>
        </>
      ) : (
        <>
          <Sep /><span><span className="num">{fmtDollars(budget.spent_usd)}</span> of <span className="num">{fmtDollars(budget.monthly_usd)}</span> used</span>
          <Sep /><span><span className="num">{fmtDollars(budget.committed_usd)}</span> booked for the next run</span>
          <Sep /><span><span className="num">{held}</span> waiting</span>
        </>
      )}
      {link && <><Sep /><Link to={toSettings('budget')}>Budget settings</Link></>}
    </p>
  );
}

function Sep() {
  return <span className="sep" aria-hidden="true">·</span>;
}
