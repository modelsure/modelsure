import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useSession } from '../../data/context';
import { EmptyState } from '../../components/EmptyState';
import { SegmentedControl } from '../../components/SegmentedControl';
import { isReviewer } from '../../lib/roles';
import { toAgreement, toCuration, toReview, toRubrics } from '../../lib/href';
import './review.css';

/** Queue · Guidelines · Agreement · Corrections (docs/12 §4). A reviewer has the queue only, so no control. */
export function ReviewHead({ title, meta, actions, current }: { title: ReactNode; meta?: ReactNode; actions?: ReactNode; current: 0 | 1 | 2 | 3 }) {
  const session = useSession();
  const reviewer = !!session.data && isReviewer(session.data.member.role);
  return (
    <>
      <header className="page-head">
        <div>
          <h1 className="page-title">{title}</h1>
          {meta && <p className="page-meta">{meta}</p>}
        </div>
        {actions && <div className="page-actions">{actions}</div>}
      </header>
      {!reviewer && (
        <div className="page-bar">
          <SegmentedControl label="Review" current={current} items={[
            { label: 'Queue', href: toReview() },
            { label: 'Guidelines', href: toRubrics() },
            { label: 'Agreement', href: toAgreement() },
            { label: 'Corrections', href: toCuration() },
          ]} />
        </div>
      )}
    </>
  );
}

/** Guidelines, Agreement and Corrections are for editors and up; a reviewer sees the one line from spec §3.2. */
export function NotForReviewers({ title, children }: { title: string; children: ReactNode }) {
  const session = useSession();
  const m = session.data?.member;
  if (m && isReviewer(m.role)) {
    return (
      <div className="page">
        <h1 className="page-title">{title}</h1>
        <EmptyState>Your access covers review. Ask {m.invited_by} for more. <Link to={toReview()}>Open your review queue</Link>.</EmptyState>
      </div>
    );
  }
  return <>{children}</>;
}
