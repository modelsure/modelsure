import type { ReactNode } from 'react';
import { useLocation, useSearchParams } from 'react-router';
import { SegmentedControl } from '../../components/SegmentedControl';
import { DetailToggle } from '../../components/DetailToggle';
import { toCost, toMatrix, toWatch } from '../../lib/href';

/** Title "Compare models" and the question it answers, the Results · Cost · Watch views, the results-as-of switch
 * (when the scenario has several), the Simple · Detailed toggle, actions. */
export function MatrixHeader({ meta, actions, snapshots, currentId, children }: {
  meta?: ReactNode;
  actions?: ReactNode;
  snapshots?: { id: string; label: string }[];
  /** Id of the snapshot on screen; defaults to `?at=` or the last snapshot. */
  currentId?: string;
  children?: ReactNode;
}) {
  const [params] = useSearchParams();
  const { pathname } = useLocation();
  const at = params.get('at') ?? undefined;
  const plan = params.get('plan') ?? undefined;
  const views = [
    { label: 'Results', href: toMatrix({ at }) },
    { label: 'Cost', href: toCost({ at, plan }) },
    { label: 'Watch', href: toWatch() },
  ];
  const isCost = pathname === '/matrix/cost';
  const atIdx = snapshots && snapshots.length > 1
    ? Math.max(0, (currentId ?? at) ? snapshots.findIndex((s) => s.id === (currentId ?? at)) : snapshots.length - 1)
    : -1;

  return (
    <header>
      <div className="page-head">
        <div>
          <h1 className="page-title">Compare models</h1>
          <p className="page-question">Which model each workload should run, compared with your current model.</p>
          {meta && <p className="page-meta">{meta}</p>}
        </div>
        {actions && <div className="page-actions">{actions}</div>}
      </div>
      <div className="page-bar">
        <SegmentedControl items={views} label="Compare views" />
        {snapshots && atIdx >= 0 && (
          <SegmentedControl
            label="Results as of"
            current={atIdx}
            items={snapshots.map((s) => ({ label: s.label, href: isCost ? toCost({ at: s.id, plan }) : toMatrix({ at: s.id }) }))}
          />
        )}
        <DetailToggle />
      </div>
      {children}
    </header>
  );
}
