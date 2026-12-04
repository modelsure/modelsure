import { useCallback, useState } from 'react';
import type { Bench, Contender, Member, ReviewAssignment } from '@fixtures/types';
import type { DataSource } from '../../data/DataSource';
import { useSession } from '../../data/context';
import { useReloadable } from '../../data/hooks';
import { Button } from '../../components/Button';
import { EmptyState, ErrorLine } from '../../components/EmptyState';
import { SkeletonRows } from '../../components/SkeletonRows';
import { AssignmentRow } from '../../components/review';
import { Term } from '../../components/Term';
import { fmtCount, plural } from '../../lib/format';
import { canEdit, isReviewer } from '../../lib/roles';
import { toReviewSession, toSettings } from '../../lib/href';
import { useTitle } from '../../lib/useTitle';
import { AssignDialog, type AssignPreset } from './AssignDialog';
import { CellsToReview } from './CellsToReview';
import { ReviewHead } from './ReviewNav';
import { nextAssignment, sortAssignments } from './reviewModel';

interface QueueData { assignments: ReviewAssignment[]; benches: Map<string, Bench>; contenders: Map<string, Contender>; members: Member[] }

async function loadQueue(ds: DataSource, reviewer: string | undefined): Promise<QueueData> {
  const [assignments, contenders, members] = await Promise.all([
    ds.listAssignments(reviewer ? { reviewer } : undefined), ds.getContenders(), ds.getMembers(),
  ]);
  const ids = [...new Set(assignments.map((a) => a.bench_id))];
  const benches = await Promise.all(ids.map((id) => ds.getBench(id)));
  return { assignments: sortAssignments(assignments), benches: new Map(benches.map((b) => [b.id, b])), contenders: new Map(contenders.map((c) => [c.id, c])), members };
}

/** `/review`: who reviews what, and how far they are (spec §3.3). A reviewer sees only their own rows. */
export default function QueueScreen() {
  useTitle('Review');
  const session = useSession();
  const me = session.data?.member;
  const reviewer = !!me && isReviewer(me.role);
  const editor = !!me && canEdit(me.role);
  // Wait for the session (a reviewer's queue is filtered to them); if it fails, the queue's own error shows.
  const ready = session.status !== 'loading';
  const res = useReloadable((ds) => (ready ? loadQueue(ds, reviewer ? me!.handle : undefined) : new Promise<QueueData>(() => {})), [ready, me?.handle, reviewer]);
  const [assigning, setAssigning] = useState<AssignPreset | null | false>(false);
  const [notice, setNotice] = useState<string | null>(null);
  const close = useCallback(() => setAssigning(false), []);
  const { reload } = res;

  const d = res.data;
  const next = d ? nextAssignment(d.assignments) : null;
  const open = d?.assignments.filter((a) => a.status === 'open') ?? [];
  const done = d?.assignments.reduce((n, a) => n + a.done, 0) ?? 0;
  const total = d?.assignments.reduce((n, a) => n + a.case_ids.length, 0) ?? 0;
  const people = new Set(d?.assignments.map((a) => a.reviewer) ?? []).size;

  const actions = reviewer
    ? next && <Button variant="primary" href={toReviewSession(next.bench_id, next.contender_id)}>Open next</Button>
    : editor && (
      <>
        <Button href={toSettings('members')}>Invite reviewer</Button>
        <Button variant="primary" onClick={() => setAssigning(null)}>Assign cases</Button>
      </>
    );

  const meta = d && d.assignments.length > 0
    ? <>{reviewer ? 'Your assignments' : plural(people, 'reviewer')}<span className="sep">·</span>{plural(open.length, 'open assignment')}<span className="sep">·</span><span className="num">{fmtCount(done)}</span> of <span className="num">{fmtCount(total)}</span> cases reviewed</>
    : reviewer ? 'The cases assigned to you. Model names stay hidden.' : 'Who reviews what, and how far they are';

  let body;
  if (res.status === 'error') body = <ErrorLine>{res.error?.message}</ErrorLine>;
  else if (!d) body = <div className="section"><SkeletonRows rows={4} rowH={40} label="Loading the review queue" /></div>;
  else if (!d.assignments.length) {
    body = <EmptyState>Nothing assigned. Assign cases from a result that says not enough evidence, or from a workload not checked by a person yet.</EmptyState>;
  } else {
    body = (
      <section className="section" aria-labelledby="asg-title">
        <div className="section-head">
          <h2 className="section-title" id="asg-title">Assignments</h2>
          <span className="note">{reviewer ? 'Sides are shuffled per case and model names are not shown.' : <>Double-reviewed cases go to a second reviewer; only the first <Term id="review" /> corrects the <Term id="ai_judge" />.</>}</span>
        </div>
        <div className="tbl-wrap">
          <table className="tbl queue-tbl">
            <thead>
              <tr>
                <th scope="col">Workload</th>
                {!reviewer && <th scope="col">Model</th>}
                <th scope="col">Reviewer</th>
                <th scope="col">Reviewed</th>
                <th scope="col" className="num">Double-reviewed</th>
                <th scope="col" className="num">Due</th>
                <th scope="col"><span className="visually-hidden">Open</span></th>
              </tr>
            </thead>
            <tbody>
              {d.assignments.map((a) => {
                const b = d.benches.get(a.bench_id);
                return (
                  <AssignmentRow key={a.id} a={a} workloadId={b?.workload_id ?? a.bench_id} benchVersion={b?.version ?? null}
                    contender={reviewer ? null : d.contenders.get(a.contender_id)?.label ?? a.contender_id}
                    reviewer={d.members.find((m) => m.handle === a.reviewer)} href={toReviewSession(a.bench_id, a.contender_id)} />
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    );
  }

  return (
    <div className="page review-page">
      <ReviewHead title="Review" meta={meta} actions={actions} current={0} />
      {notice && <p className="note review-notice" role="status">{notice}</p>}
      {body}
      {!reviewer && me && (
        <section className="section" aria-labelledby="cells-title">
          <div className="section-head">
            <h2 className="section-title" id="cells-title">Results that need people</h2>
            <span className="note">Not enough evidence, with cases the AI judge decided that a person can review. Least certain first.</span>
          </div>
          <CellsToReview onAssign={editor ? (r) => setAssigning({ benchId: r.run.bench_id, contenderId: r.run.contender_id }) : undefined} />
        </section>
      )}
      {reviewer && d && d.assignments.length > 0 && !next && (
        <p className="muted review-foot">Every assigned case is reviewed. Your reviews are saved.</p>
      )}
      <AssignDialog open={assigning !== false} preset={assigning || null} onClose={close}
        onAssigned={(a) => { setAssigning(false); setNotice(`${plural(a.case_ids.length, 'case')} of ${a.bench_id} assigned to ${a.reviewer}.`); reload(); }} />
    </div>
  );
}
