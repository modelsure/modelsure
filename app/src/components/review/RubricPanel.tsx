import type { Rubric } from '@fixtures/types';
import { Collapsible } from '../case/Collapsible';
import { Kbd } from '../Kbd';
import { fmtDate, fmtRate } from '../../lib/format';

/**
 * The workload's rubric above the first case of a review session (spec §3.3): guidance, then the criteria with
 * the number key that ticks each. Without a rubric, the system prompt's rules stand in, and say so.
 */
export function RubricPanel({ rubric, rules, defaultOpen }: { rubric: Rubric | null; rules: string[]; defaultOpen: boolean }) {
  if (!rubric) {
    if (!rules.length) return <p className="note rubric-none">No review guidelines for this workload yet. Decide on the reply a careful agent would send.</p>;
    return (
      <Collapsible className="rubric-panel" title="Rules from the system prompt" meta={<span>no review guidelines yet · <span className="num">{rules.length}</span> rules</span>} defaultOpen={defaultOpen}>
        <ol className="rubric-rules">{rules.map((r) => <li key={r}>{r}</li>)}</ol>
      </Collapsible>
    );
  }
  return (
    <Collapsible
      className="rubric-panel"
      title={<>Review guidelines <span className="num">v{rubric.version}</span></>}
      meta={<span><span className="num">{rubric.criteria.length}</span> criteria · updated {fmtDate(rubric.updated_at)} by <span className="mono">{rubric.updated_by}</span></span>}
      defaultOpen={defaultOpen}
    >
      <p className="rubric-guidance">{rubric.guidance}</p>
      {rubric.criteria.length > 0 && (
        <ol className="rubric-criteria" aria-label="Criteria">
          {rubric.criteria.map((c, i) => (
            <li key={c.id}>
              {i < 9 ? <Kbd>{i + 1}</Kbd> : <span className="kbd-gap" />}
              <span>{c.question}{c.from_check_id && <span className="subtle"> · from <span className="mono">{c.from_check_id}</span></span>}</span>
            </li>
          ))}
        </ol>
      )}
      <p className="note">After A, B or T, press a number to tick the criterion that decided it. Optional. {fmtRate(rubric.double_review_share)} of cases also go to a second reviewer.</p>
    </Collapsible>
  );
}
