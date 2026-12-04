// Step 3: what was found. One row per workload: its name (editable), current model, share of spend, requests so
// far, one example request in full, and Ignore. Fewer than 100 requests sends you back to Connect with the count.
import { Fragment, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { useData } from '../../data/useData';
import { FIRST_REQUESTS_NEEDED, requestsSoFar } from '../../data/onboarding';
import { Button } from '../../components/Button';
import { ErrorLine, EmptyState } from '../../components/EmptyState';
import { SkeletonRows } from '../../components/SkeletonRows';
import { fmtCount, plural } from '../../lib/format';
import { toWelcome } from '../../lib/href';
import { notTestable } from '../../lib/modality';
import { errorText, type StepProps } from './types';
import css from './onboarding.module.css';

function Example({ caseId }: { caseId: string }) {
  const c = useData((ds) => ds.getCase(caseId), [caseId]);
  if (c.status === 'loading') return <SkeletonRows rows={1} rowH={24} />;
  if (c.status === 'error') return <ErrorLine>{c.error?.message}</ErrorLine>;
  return (
    <div>
      {c.data!.messages.map((m, i) => (
        <p key={i} className={css.message}><span className={css.role}>{m.role === 'user' ? 'User' : m.role === 'assistant' ? 'Assistant' : 'Tool'}</span><span className={css.messageText} dir="auto">{m.content}</span></p>
      ))}
      <p className={css.message}><span className={css.role}>Your current model answered</span><span className={css.messageText} dir="auto">{c.data!.baseline.output}</span></p>
    </div>
  );
}

function ExampleToggle({ caseId }: { caseId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details className={css.example} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary>Show an example request</summary>
      {open && <Example caseId={caseId} />}
    </details>
  );
}

export function WorkloadsStep({ o, go }: StepProps) {
  const data = useData(async (ds) => {
    const [workloads, contenders] = await Promise.all([ds.getWorkloads(), ds.getContenders()]);
    return { workloads, contenders };
  }, []);
  // Names and Ignore are kept on this screen only in this build (no rename method in the data source yet).
  const [names, setNames] = useState<Record<string, string>>({});
  const [ignored, setIgnored] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const total = requestsSoFar(o);

  const rows = useMemo(() => {
    if (!data.data) return [];
    const W = new Map(data.data.workloads.map((w) => [w.id, w]));
    const C = new Map(data.data.contenders.map((c) => [c.id, c.label]));
    return o.workloads_found.map((f) => {
      const w = W.get(f.workload_id);
      return { ...f, current: w ? C.get(w.baseline_contender_id) ?? w.baseline_contender_id : '', share: w?.share_of_spend_pct ?? null, unsupported: w ? notTestable(w) : null };
    });
  }, [data.data, o.workloads_found]);

  if (total < FIRST_REQUESTS_NEEDED && o.connect.via !== 'file') {
    return (
      <>
        <h1 className={css.h1}>Not enough requests yet</h1>
        <p className={css.lede}>{fmtCount(total)} of {FIRST_REQUESTS_NEEDED} requests so far. Workloads appear after {FIRST_REQUESTS_NEEDED} requests.</p>
        <div className={css.footer}><Button variant="primary" size={40} href={toWelcome('connect')}>Back to Connect</Button></div>
      </>
    );
  }

  const kept = rows.filter((r) => !ignored.has(r.workload_id) && !r.unsupported);
  const next = async () => {
    setBusy(true);
    try {
      await go('models');
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <>
      <h1 className={css.h1}>We found {plural(rows.length, 'workload')} in {fmtCount(total)} requests</h1>
      <p className={css.lede}>A workload is one job your app gives a model, such as answering refund questions. Rename one if its name is unclear, or ignore it to leave it out of testing.</p>
      <div className={css.body}>
        {data.status === 'loading' && <SkeletonRows rows={3} />}
        {data.status === 'error' && <ErrorLine>{data.error?.message}</ErrorLine>}
        {data.status === 'success' && !rows.length && <EmptyState>No workloads yet. They appear as requests arrive. <Link to={toWelcome('connect')}>Back to Connect</Link></EmptyState>}
        {data.status === 'success' && rows.length > 0 && (
          <div className={css.tableWrap}>
            <table className={`tbl ${css.table}`}>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Current model</th>
                  <th scope="col" className="num">Share of spend</th>
                  <th scope="col" className="num">Requests so far</th>
                  <th scope="col">Ignore</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const off = ignored.has(r.workload_id) || !!r.unsupported;
                  return (
                    <Fragment key={r.workload_id}>
                    <tr className={`${css.mainRow} ${off ? css.ignored : ''}`}>
                      <td>
                        <input className="input" aria-label={`Name for ${r.workload_id}`} value={names[r.workload_id] ?? r.workload_id}
                          onChange={(e) => setNames((n) => ({ ...n, [r.workload_id]: e.target.value }))} disabled={off} />
                      </td>
                      <td className="mono">{r.current}</td>
                      <td className="num">{r.share === null ? '' : `${Math.round(r.share)}%`}</td>
                      <td className="num">{fmtCount(r.requests)}</td>
                      <td>
                        <input type="checkbox" checked={off} disabled={!!r.unsupported} aria-label={`Ignore ${r.workload_id}`}
                          onChange={(e) => setIgnored((s) => { const n = new Set(s); if (e.target.checked) n.add(r.workload_id); else n.delete(r.workload_id); return n; })} />
                      </td>
                    </tr>
                    <tr className={off ? css.ignored : undefined}>
                      <td colSpan={5} className={css.exampleCell}>{r.unsupported ? <p className={css.hint}>{r.unsupported}</p> : <ExampleToggle caseId={r.example_case_id} />}</td>
                    </tr>
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {error && <p className={css.error} role="alert">{error}</p>}
      <div className={css.footer}>
        <Button variant="primary" size={40} onClick={next} disabled={busy || !kept.length}>Continue</Button>
        {!kept.length && rows.length > 0 && <span className={css.footerNote}>Keep at least one workload to test.</span>}
      </div>
    </>
  );
}
