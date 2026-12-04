import { Link } from 'react-router';
import type { Member, ReviewAssignment } from '@fixtures/types';
import { ProgressLine } from '../ProgressLine';
import { fmtCount, fmtDate } from '../../lib/format';

/**
 * One row of Review · Queue (spec §3.3): workload · contender (hidden from reviewers) · reviewer · progress ·
 * double-reviewed · due · Open. `contender` is null when the viewer is a reviewer.
 */
export function AssignmentRow({ a, workloadId, benchVersion, contender, reviewer, href, openLabel = 'Open' }: {
  a: ReviewAssignment;
  workloadId: string;
  benchVersion: number | null;
  contender: string | null;
  reviewer: Member | undefined;
  href: string;
  openLabel?: string;
}) {
  const total = a.case_ids.length;
  const left = Math.max(0, total - a.done);
  return (
    <tr>
      <td>
        <span className="mono">{workloadId}</span>
        {benchVersion !== null && <div className="subtle">benchmark v{benchVersion}</div>}
      </td>
      {contender !== null && <td className="mono">{contender}</td>}
      <td>
        <span className="mono">{a.reviewer}</span>
        {reviewer && (
          <div className="subtle">
            {reviewer.joined_at ? reviewer.role : 'invited, not joined'}
            {reviewer.languages.length > 0 && <> · <span className="mono">{reviewer.languages.join(', ')}</span></>}
          </div>
        )}
      </td>
      <td className="asg-progress">
        <ProgressLine done={Math.min(a.done, total)} total={total} label={`${a.reviewer}: ${a.done} of ${total} reviewed`} />
      </td>
      <td className="num">{fmtCount(a.double_reviewed)}</td>
      <td className="num">{a.due_on ? fmtDate(a.due_on) : <span className="subtle">none</span>}</td>
      <td className="nw">
        {a.status === 'done' || left === 0
          ? <span className="subtle">done</span>
          : <Link to={href} aria-label={`${openLabel}: ${workloadId}, ${a.reviewer}, ${left} cases left`}>{openLabel}</Link>}
      </td>
    </tr>
  );
}
