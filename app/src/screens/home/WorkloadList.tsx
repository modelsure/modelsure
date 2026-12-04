// Panel 1: is each workload on the right model? One scannable row per workload: name and current model, a status
// chip, a recommendation in a few words, monthly cost now → with the named model and the difference, one action.
// The full plain sentence (§6.4) is one click away in the row's expansion.
import { Fragment, useState } from 'react';
import { Link } from 'react-router';
import type { Dashboard, WorkloadStatus } from '@fixtures/types';
import { VerdictChip } from '../../components/VerdictChip';
import { recommendation, statusText } from '../../lib/plain';
import { fmtCount, fmtDate, fmtDollars } from '../../lib/format';
import { toWorkload } from '../../lib/href';
import { fmtDelta, monthlyDelta, resultHref, sortWorkloads, statusCounts, statusHref, type HomeV4 } from './homeModel';
import { StatusChip, StatusCount } from './StatusChip';
import css from './home.module.css';

type Names = (id: string) => string;

/** Rows shown before "Show all": enough for a team, short enough to keep the rest of Home in reach. */
export const FIRST_ROWS = 8;

const COUNT_LABEL: Record<WorkloadStatus['kind'], [string, string]> = {
  retiring: ['must move', 'must move'],
  better_option: ['better option', 'better options'],
  needs_review: ['needs review', 'need review'],
  decided: ['decision recorded', 'decisions recorded'],
  right_model: ['on the right model', 'on the right model'],
  no_results: ['no results yet', 'no results yet'],
};

export function WorkloadList({ d, names, v4 = null }: { d: Dashboard; names: Names; v4?: HomeV4 | null }) {
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [all, setAll] = useState(false);
  const rows = sortWorkloads(d.workloads);
  const shown = all ? rows : rows.slice(0, FIRST_ROWS);
  const counts = statusCounts(d.workloads);
  const toggle = (id: string) => setOpen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  return (
    <section className={css.section} aria-labelledby="home-workloads">
      <div className={css.sectionHead}>
        <h2 className={css.sectionTitle} id="home-workloads">Workloads <span className={css.titleCount}>{fmtCount(d.workloads.length)}</span></h2>
        <ul className={css.counts} aria-label="Workloads by status">
          {counts.map((c) => <li key={c.kind}><StatusCount kind={c.kind} n={c.n} label={COUNT_LABEL[c.kind][c.n === 1 ? 0 : 1]} /></li>)}
        </ul>
      </div>
      <div className={css.wl} role="table" aria-labelledby="home-workloads" aria-rowcount={rows.length + 1}>
        <div className={`${css.wrow} ${css.whead}`} role="row">
          <span role="columnheader" className={css.cName}>Workload</span>
          <span role="columnheader" className={css.cStatus}>Status</span>
          <span role="columnheader" className={css.cRec}>Recommendation</span>
          <span role="columnheader" className={css.cMoney}>Now<span className={css.unit}> / mo</span></span>
          <span role="columnheader" className={css.cMoney}>If moved</span>
          <span role="columnheader" className={css.cMoney}>Change</span>
          <span role="columnheader" className={css.cAction}><span className="visually-hidden">Action</span></span>
        </div>
        {shown.map((w) => {
          const isOpen = open.has(w.workload_id);
          return (
            <Fragment key={w.workload_id}>
              <Row w={w} d={d} names={names} open={isOpen} onToggle={() => toggle(w.workload_id)} v4={v4} />
              {isOpen && <Expansion w={w} names={names} v4={v4} />}
            </Fragment>
          );
        })}
      </div>
      {rows.length > FIRST_ROWS && (
        <div className={css.more}>
          <button type="button" className="btn btn-ghost btn-28" onClick={() => setAll((a) => !a)} aria-expanded={all}>
            {all ? `Show the first ${FIRST_ROWS}` : `Show all ${fmtCount(rows.length)} workloads`}
          </button>
          {!all && <span className={css.moreNote}>{fmtCount(rows.length - FIRST_ROWS)} more, most urgent first</span>}
        </div>
      )}
    </section>
  );
}

function Row({ w, d, names, open, onToggle, v4 }: {
  w: WorkloadStatus; d: Dashboard; names: Names; open: boolean; onToggle: () => void; v4: HomeV4 | null;
}) {
  // A limit broken or a post-switch mismatch changes what to do, so it replaces the note; anything else stays in the expansion.
  const flag = v4?.flags.get(w.workload_id) ?? null;
  const check = v4?.checks.get(w.workload_id);
  // A decision covering several workloads is checked as a whole: its sentence is in the expansion, not on one row.
  const alert = flag ?? (check?.status === 'prediction_missed' && check.moves === 1 ? check.head.toLowerCase() : null);
  const t = statusText(w, names);
  const r = recommendation(w, names);
  const delta = monthlyDelta(w);
  const exp = `home-w-${w.workload_id}`;
  return (
    <div className={`${css.wrow} ${open ? css.wrowOpen : ''}`} role="row">
      <span role="rowheader" className={css.cName}>
        <button type="button" className={css.disclose} aria-expanded={open} aria-controls={exp} aria-label={`${open ? 'Hide' : 'Show'} details for ${w.workload_id}`} onClick={onToggle}>
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M3.5 2 6.5 5 3.5 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
        <span className={css.nameBlock}>
          <Link to={toWorkload(w.workload_id)} className={css.wname}>{w.workload_id}</Link>
          <span className={css.wcurrent}>on <span className="mono">{names(w.current_contender_id)}</span></span>
        </span>
      </span>
      <span role="cell" className={css.cStatus}><StatusChip s={w} /></span>
      <span role="cell" className={css.cRec}>
        <span className={css.rec}>{r.verb}{r.model && <> <span className={css.recModel}>{r.model}</span></>}</span>
        {alert ? <span className={`${css.recNote} ${css.recAlert}`}>{alert}</span> : r.note && <span className={css.recNote}>{r.note}</span>}
      </span>
      <span role="cell" className={`${css.cMoney} ${css.now}`}><span className={css.mLabel}>Now </span>{fmtDollars(w.monthly_now_usd)}</span>
      <span role="cell" className={`${css.cMoney} ${css.after}`}>
        {delta !== null ? <><span className={css.mLabel}>If moved </span>{fmtDollars(w.monthly_model_usd!)}</>
          : w.model_id ? <><span className={css.mLabel}>If moved </span>unknown</>
          : <span className={css.nil} aria-label="no change">—</span>}
      </span>
      <span role="cell" className={`${css.cMoney} ${css.delta}`}>
        {delta !== null && <><span className={css.mLabel}>Change </span>{fmtDelta(delta)}</>}
      </span>
      <span role="cell" className={css.cAction}>
        <Link to={statusHref(w, d.spend.best_plan_id)} className={css.action} aria-label={`${t.action}: ${w.workload_id}`}>{t.action}</Link>
      </span>
    </div>
  );
}

function Expansion({ w, names, v4 }: { w: WorkloadStatus; names: Names; v4: HomeV4 | null }) {
  const t = statusText(w, names);
  const cs = v4?.costSpeed.get(w.workload_id);
  const flag = v4?.flags.get(w.workload_id);
  const check = v4?.checks.get(w.workload_id);
  const result = resultHref(w);
  return (
    <div className={css.wexp} role="row" id={`home-w-${w.workload_id}`}>
      <div role="cell" className={css.wexpBody}>
        <p className={css.wexpHead}>{t.headline}</p>
        <p className={css.wexpText}>{t.sentence}</p>
        {flag && <p className={`${css.wexpText} ${css.recAlert}`}>Good enough on quality, but {flag}. Left out of the best total.</p>}
        {check && <p className={`${css.wexpText}${check.status === 'prediction_missed' ? ` ${css.recAlert}` : ''}`}>{check.moves > 1 ? `Post-switch check of the decision: ${check.text.charAt(0).toLowerCase()}${check.text.slice(1)}` : check.text}</p>}
        <dl className={css.facts}>
          {w.model_id && w.model_verdict && (
            <div><dt>Answer for <span className="mono">{names(w.model_id)}</span></dt><dd><VerdictChip verdict={w.model_verdict} /></dd></div>
          )}
          {cs && w.model_id && <div><dt><span className="mono">{names(w.model_id)}</span></dt><dd>{cs}</dd></div>}
          {w.retires_on && <div><dt><span className="mono">{names(w.current_contender_id)}</span> retires</dt><dd className="num">{fmtDate(w.retires_on)}</dd></div>}
          {w.decided_on && <div><dt>Recorded</dt><dd><span className="num">{fmtDate(w.decided_on)}</span>{w.approver ? ` by ${w.approver}` : ''}</dd></div>}
        </dl>
        <p className={css.wexpLinks}>
          {result && <Link to={result}>See the test cases for {w.model_id ? names(w.model_id) : 'this model'}</Link>}
          <Link to={toWorkload(w.workload_id)}>Open {w.workload_id}</Link>
        </p>
      </div>
    </div>
  );
}
