import type { ReactNode } from 'react';
import type { Rubric } from '@fixtures/types';
import { Kbd } from '../Kbd';

/**
 * The rubric's criteria as toggles for the label just given: press 1–9 (or click) to tick the criterion that
 * decided it. Ticked reads as a filled square and aria-pressed; no colour.
 */
export function CriteriaKeys({ criteria, ticked, onToggle, lead }: {
  criteria: Rubric['criteria'];
  ticked: string[];
  onToggle: (id: string) => void;
  lead: ReactNode;
}) {
  if (!criteria.length) return null;
  return (
    <div className="criteria-keys" role="group" aria-label="What decided it">
      <p className="criteria-lead">{lead}</p>
      <ul>
        {criteria.slice(0, 9).map((c, i) => {
          const on = ticked.includes(c.id);
          return (
            <li key={c.id}>
              <button type="button" className="criteria-key" aria-pressed={on} onClick={() => onToggle(c.id)}>
                <Kbd>{i + 1}</Kbd>
                <span className={`criteria-box${on ? ' is-on' : ''}`} aria-hidden="true" />
                <span>{c.question}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
