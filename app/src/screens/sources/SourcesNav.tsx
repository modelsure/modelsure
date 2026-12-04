import type { ReactNode } from 'react';
import { SegmentedControl } from '../../components/SegmentedControl';
import { toCapture, toConnect, toLive, toSources } from '../../lib/href';
import '../../styles/traffic-plain.css';

/**
 * Page head for the Traffic place (docs/12 §4, §6.1): views Today · Sources · Sampling · Connect. URLs are unchanged
 * (`/sources/live` is Today, `/sources/capture` is Sampling). `question` is the one line saying what the page answers.
 * `current`: 0 Sources, 1 Today, 2 Sampling, 3 Connect, -1 none.
 */
export function SourcesHead({ title, question, meta, actions, current }: {
  title: ReactNode; question?: ReactNode; meta?: ReactNode; actions?: ReactNode; current: 0 | 1 | 2 | 3 | -1;
}) {
  const order = [1, 0, 2, 3];
  return (
    <>
      <header className="page-head">
        <div>
          <h1 className="page-title">{title}</h1>
          {question && <p className="page-question">{question}</p>}
          {meta && <p className="page-meta">{meta}</p>}
        </div>
        {actions && <div className="page-actions">{actions}</div>}
      </header>
      <div className="page-bar">
        <SegmentedControl label="Traffic" current={current < 0 ? -1 : order.indexOf(current)} items={[
          { label: 'Today', href: toLive() },
          { label: 'Sources', href: toSources() },
          { label: 'Sampling', href: toCapture() },
          { label: 'Connect', href: toConnect() },
        ]} />
      </div>
    </>
  );
}
