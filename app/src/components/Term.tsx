import { useId, type ReactNode } from 'react';
import { term, termHref, type TermId } from '../lib/terms';

/**
 * The first use of a §2.1 term on a screen (docs/12 §2.2.7): dotted underline, the tooltip on hover and focus,
 * and a link to the term's docs anchor. `children` replaces the label ("test cases" for "test case").
 */
export function Term({ id, children }: { id: TermId; children?: ReactNode }) {
  const t = term(id);
  const tip = useId();
  return (
    <a className="term" href={termHref(id)} target="_blank" rel="noreferrer" aria-describedby={tip}>
      {children ?? t.label}
      <span className="term-tip" role="tooltip" id={tip}>{t.tooltip}.</span>
    </a>
  );
}
