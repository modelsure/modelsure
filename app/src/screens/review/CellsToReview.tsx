import { Link, Navigate } from 'react-router';
import type { Run } from '@fixtures/types';
import type { DataSource } from '../../data/DataSource';
import { useData } from '../../data/useData';
import { Button } from '../../components/Button';
import { EmptyState, ErrorLine } from '../../components/EmptyState';
import { Interval } from '../../components/Interval';
import { SkeletonRows } from '../../components/SkeletonRows';
import { VerdictLabel } from '../../components/VerdictLabel';
import { Detailed } from '../../components/Detailed';
import { Term } from '../../components/Term';
import { fmtCount } from '../../lib/format';
import { toReviewSession } from '../../lib/href';

export interface CellRow { run: Run; workloadId: string; contender: string; target: number; done: number; judgeOnly: boolean; benchVersion: number; caseCount: number }

/** Cells that say not enough evidence and have judged cases a person can label, widest interval first. */
async function loadCellsToReview(ds: DataSource, benchId?: string): Promise<CellRow[]> {
  const [snap, workloads, contenders] = await Promise.all([ds.getSnapshot(), ds.getWorkloads(), ds.getContenders()]);
  const C = new Map(contenders.map((c) => [c.id, c.label]));
  const runs = snap.runs.filter((r) => r.verdict === 'not_enough_evidence' && (!benchId || r.bench_id === benchId));
  const rows = await Promise.all(runs.map(async (run) => {
    const [st, bench] = await Promise.all([ds.getLabelState(run.bench_id, run.contender_id), ds.getBench(run.bench_id)]);
    const workloadId = workloads.find((w) => w.current_bench_id === run.bench_id)?.id ?? bench.workload_id;
    return {
      run, workloadId, contender: C.get(run.contender_id) ?? run.contender_id, target: st.target, done: st.done,
      judgeOnly: run.calibration_mode === 'judge_only', benchVersion: bench.version, caseCount: bench.case_count,
    };
  }));
  return rows.filter((r) => r.target > 0).sort((a, b) => (b.run.ci_high - b.run.ci_low) - (a.run.ci_high - a.run.ci_low));
}

/**
 * The cells review can move (editors only; reviewers never see intervals or contender names). `onAssign` opens
 * the assign dialog for a cell; `redirectSingle` jumps straight into the only cell of a bench.
 */
export function CellsToReview({ benchId, onAssign, redirectSingle = false }: { benchId?: string; onAssign?: (r: CellRow) => void; redirectSingle?: boolean }) {
  const res = useData((ds) => loadCellsToReview(ds, benchId), [benchId]);
  if (res.status === 'error') return <ErrorLine>{res.error?.message}</ErrorLine>;
  if (!res.data) return <SkeletonRows rows={4} rowH={40} label="Loading results to review" />;
  const rows = res.data;
  if (redirectSingle && benchId && rows.length === 1) return <Navigate to={toReviewSession(benchId, rows[0]!.run.contender_id)} replace />;
  if (!rows.length) return <EmptyState>No result needs people right now: every result has an answer, or its cases are fully checked without the AI judge.</EmptyState>;
  return (
    <>
      <div className="tbl-wrap">
        <table className="tbl">
          <thead>
            <tr>
              <th scope="col">Workload</th>
              <th scope="col">Model</th>
              <th scope="col">Answer</th>
              <Detailed><th scope="col" className="num">Quality vs current model</th></Detailed>
              <th scope="col" className="num">Test cases</th>
              <th scope="col" className="num">Reviews</th>
              <th scope="col"><span className="visually-hidden">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={`${r.run.bench_id}|${r.run.contender_id}`}>
                <td><span className="mono">{r.workloadId}</span><div className="subtle">benchmark v{r.benchVersion}</div></td>
                <td className="mono">{r.contender}</td>
                <td><VerdictLabel verdict={r.run.verdict} />{r.judgeOnly && <span className="subtle"> · not checked by a person yet</span>}</td>
                <Detailed><td className="num"><Interval point={r.run.quality_diff_pts} low={r.run.ci_low} high={r.run.ci_high} /></td></Detailed>
                <td className="num">{fmtCount(r.run.n)}</td>
                <td className="num">{fmtCount(Math.min(r.done, r.target))} / {fmtCount(r.target)}</td>
                <td className="nw cells-actions">
                  {onAssign && <Button size={28} onClick={() => onAssign(r)} aria-label={`Assign cases of ${r.workloadId} × ${r.contender}`}>Assign</Button>}
                  <Link to={toReviewSession(r.run.bench_id, r.run.contender_id)} aria-label={`Review ${r.workloadId} × ${r.contender} yourself`}>Review yourself</Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="note" style={{ marginTop: 'var(--space-3)' }}>
        <Detailed simple={<>Least certain results first.</>}>Quality points compared with <Term id="current_model" />, with the <Term id="likely_range" /> used on Compare. Least certain first.</Detailed>{' '}
        Reviews attach to the <Term id="benchmark" /> and are reused by every model tested on it.
      </p>
    </>
  );
}
