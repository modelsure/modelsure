import { Link } from 'react-router';
import { daysLeft, fmtDate, plural } from '../lib/format';
import { toWorkload } from '../lib/href';

const DETAIL = 'Each row marks its best available model, or its closest option when none is proven as good.';

/** "{model} retires on {date}, in {d} days. Staying is not an option." (docs/12 §4), with the workloads it applies to. */
export function RetirementBanner({ date, workloadIds, model, asOf }: { date: string; workloadIds: string[]; model?: string; asOf?: string }) {
  const d = asOf ? daysLeft(asOf, date) : null;
  return (
    <div className="banner" role="note">
      <strong>
        {model ? <span className="mono">{model}</span> : 'Your current model'} retires on <span className="num">{fmtDate(date)}</span>
        {d !== null && d >= 0 ? <>, in <span className="num">{d}</span> days</> : null}. Staying is not an option.
      </strong>
      <span className="banner-detail">
        {workloadIds.length > 6 ? (
          <>{plural(workloadIds.length, 'workload')} use it. {DETAIL}</>
        ) : (
          <>
            Used by{' '}
            {workloadIds.map((id, i) => (
              <span key={id}>
                <Link className="mono" to={toWorkload(id)}>{id}</Link>
                {i < workloadIds.length - 2 ? ', ' : i === workloadIds.length - 2 ? ' and ' : ''}
              </span>
            ))}
            . {DETAIL}
          </>
        )}
      </span>
    </div>
  );
}
