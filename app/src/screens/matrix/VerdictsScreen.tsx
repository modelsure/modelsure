import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Button } from '../../components/Button';
import { EmptyState, ErrorLine } from '../../components/EmptyState';
import { MatrixCell } from '../../components/MatrixCell';
import { retireTag } from '../../lib/verdict';
import { plainInputFor } from '../../lib/plainInput';
import { gapWords, statusText } from '../../lib/plain';
import { Detailed } from '../../components/Detailed';
import { Term } from '../../components/Term';
import { Money } from '../../components/Money';
import { RetirementBanner } from '../../components/RetirementBanner';
import { ScaleLegend } from '../../components/ScaleLegend';
import { SkeletonRows } from '../../components/SkeletonRows';
import { VerdictLabel } from '../../components/VerdictLabel';
import { useSharedScale } from '../../components/useSharedScale';
import { fmtCount, fmtDate, fmtDateTime, fmtPct, plural } from '../../lib/format';
import { latestSignOffByWorkload } from '../../lib/signoff';
import { cellKey, parseSel, toCell, toMatrix, toSources, toWorkload } from '../../lib/href';
import { planBill, planForContender } from '../../lib/plans';
import { useTitle } from '../../lib/useTitle';
import { useReloadable } from '../../data/hooks';
import { notTestable } from '../../lib/modality';
import { AddContenderDialog } from './AddContenderDialog';
import { MatrixHeader } from './MatrixHeader';
import { buildMatrix, heldRuns, loadMatrix, priceText, verdictCounts, type MatrixData } from './model';

const BUILD_CMD = 'modelsure bench build'; // plain-ok: CLI command name

export default function VerdictsScreen() {
  useTitle('Compare models');
  const [params] = useSearchParams();
  const at = params.get('at') ?? undefined;
  const res = useReloadable((ds) => loadMatrix(ds, at), [at]);
  const [adding, setAdding] = useState(false);
  const close = useCallback(() => setAdding(false), []);

  const action = <Button variant="primary" onClick={() => setAdding(true)} disabled={!res.data}>Add model</Button>;

  if (res.status === 'error') {
    return <div className="page"><MatrixHeader /><ErrorLine>{res.error?.message}</ErrorLine></div>;
  }
  if (!res.data) {
    return (
      <div className="page">
        <MatrixHeader actions={action} meta="Loading the results" />
        <div className="section"><SkeletonRows rows={6} rowH={80} label="Loading the results" /></div>
      </div>
    );
  }
  return (
    <div className="page">
      <Verdicts data={res.data} action={action} sel={parseSel(params.get('sel'))} />
      <AddContenderDialog open={adding} onClose={close} contenders={res.data.contenders} onChanged={res.reload} />
    </div>
  );
}

function Verdicts({ data, action, sel }: { data: MatrixData; action: React.ReactNode; sel: Set<string> }) {
  const m = useMemo(() => buildMatrix(data), [data]);
  const scale = useSharedScale(m.runs);
  const { snapshot } = data;
  const counts = verdictCounts(m.runs);
  const cases = m.rows.reduce((n, r) => n + r.bench.case_count, 0);

  if (!m.runs.length || !m.rows.length) {
    return (
      <>
        <MatrixHeader actions={action} snapshots={data.snapshots} currentId={snapshot.id} />
        <EmptyState>
          No benchmark yet. Run <code>{BUILD_CMD}</code>, or import a file in <Link to={toSources()}>Traffic</Link>.
        </EmptyState>
      </>
    );
  }

  const meta = (
    <>
      {data.snapshots.length > 1 ? <>{snapshot.label}<span className="sep">·</span></> : null}
      {plural(m.rows.length, 'workload')} × {plural(m.columns.length, 'model')}<span className="sep">·</span>
      <span className="num">{fmtCount(cases)}</span> <Term id="test_case">test cases</Term><span className="sep">·</span>
      {m.sharedBaseline ? <><Term id="current_model">current model</Term> <span className="mono">{m.sharedBaseline.label}</span><span className="sep">·</span></> : null}
      results as of <span className="num">{fmtDateTime(snapshot.as_of)}</span>
    </>
  );

  return (
    <>
      <MatrixHeader actions={action} meta={meta} snapshots={data.snapshots} currentId={snapshot.id}>
        {m.retirements.length > 0 && (
          <div className="section" style={{ marginTop: 'var(--space-5)', display: 'grid', gap: 'var(--space-2)' }}>
            {m.retirements.map((r) => <RetirementBanner key={r.date} date={r.date} model={r.model ?? undefined} asOf={data.asOf} workloadIds={r.workloadIds} />)}
          </div>
        )}
        <div style={{ marginTop: 'var(--space-5)', display: 'grid', gap: 'var(--space-3)' }}>
          <p className="page-meta" style={{ color: 'var(--fg-muted)' }}>
            <span className="num">{fmtCount(m.runs.length)}</span> results:{' '}
            <Counted n={counts.switch} v="switch" />, <Counted n={counts.dont_switch} v="dont_switch" />,{' '}
            <Counted n={counts.not_enough_evidence} v="not_enough_evidence" />.
          </p>
          <ScaleLegend scale={scale} levelPct={snapshot.fdr.ci_level} margin={m.margins} comparisons={snapshot.fdr.cells > 1 ? snapshot.fdr.cells : undefined} />
        </div>
      </MatrixHeader>

      {sel.size > 0 && (
        <p className="page-meta" style={{ marginTop: 'var(--space-4)', color: 'var(--fg-muted)' }}>
          {plural(sel.size, 'result')} selected, outlined below. <Link to={toMatrix({ at: data.snapshots.length > 1 ? snapshot.id : undefined })}>Clear selection</Link>
        </p>
      )}
      <div style={{ marginTop: sel.size > 0 ? 'var(--space-2)' : 'var(--space-5)' }}>
        <Grid data={data} sel={sel} scale={scale} />
      </div>

      {m.gaps.length > 0 && (
        <ol className="gap-notes" aria-label="What we can't test">
          {m.gaps.map((g) => (
            <li key={g.n} id={`gap-${g.n}`}>
              <span className="num">note {g.n}</span>
              <span>
                {gapWords(g.affected_pct, g.issue)}.
                {g.workloadIds.length > 1 && <> Affects <span className="mono">{g.workloadIds.join(', ')}</span>.</>}
              </span>
            </li>
          ))}
        </ol>
      )}

      {m.rows.length <= 5 && <WhatBreaks data={data} />}
    </>
  );
}

function Counted({ n, v }: { n: number; v: 'switch' | 'dont_switch' | 'not_enough_evidence' }) {
  return (
    <span style={{ whiteSpace: 'nowrap' }}>
      <span className="num" style={{ color: 'var(--fg)' }}>{n}</span> <VerdictLabel verdict={v} lower />
    </span>
  );
}

function Grid({ data, sel, scale }: { data: MatrixData; sel: Set<string>; scale: ReturnType<typeof useSharedScale> }) {
  const m = useMemo(() => buildMatrix(data), [data]);
  const { snapshot } = data;
  const current = snapshot.cost_projection.current_monthly_usd;
  const held = useMemo(() => heldRuns(data.budget), [data.budget]);
  const signed = useMemo(() => latestSignOffByWorkload(data.signOffs), [data.signOffs]);
  const C = new Map(data.contenders.map((c) => [c.id, c]));
  const names = (id: string) => C.get(id)?.label ?? id;
  const status = new Map((data.dashboard?.workloads ?? []).map((w) => [w.workload_id, statusText(w, names).sentence]));

  // Roving focus: one cell is in the tab order; arrow keys move between cells.
  const first = (() => {
    for (let r = 0; r < m.rows.length; r++) {
      for (let c = 0; c < m.columns.length; c++) {
        if (sel.has(cellKey(m.rows[r]!.workload.id, m.columns[c]!.id))) return [r, c] as const;
      }
    }
    return [0, 0] as const;
  })();
  const [pos, setPos] = useState<readonly [number, number]>(first);
  const [fr, fc] = pos[0] < m.rows.length && pos[1] < m.columns.length ? pos : first;

  const onKeyDown = (e: KeyboardEvent<HTMLAnchorElement>) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-r]');
    if (!t) return;
    let r = Number(t.dataset.r);
    let c = Number(t.dataset.c);
    switch (e.key) {
      case 'ArrowRight': c = Math.min(m.columns.length - 1, c + 1); break;
      case 'ArrowLeft': c = Math.max(0, c - 1); break;
      case 'ArrowDown': r = Math.min(m.rows.length - 1, r + 1); break;
      case 'ArrowUp': r = Math.max(0, r - 1); break;
      case 'Home': c = 0; if (e.ctrlKey) r = 0; break;
      case 'End': c = m.columns.length - 1; if (e.ctrlKey) r = m.rows.length - 1; break;
      default: return;
    }
    e.preventDefault();
    setPos([r, c]);
    box.current?.querySelector<HTMLElement>(`[data-r="${r}"][data-c="${c}"] a`)?.focus();
  };

  // Bring the first selected cell into view inside the matrix box (not the page).
  const box = useRef<HTMLDivElement>(null);
  const selKey = [...sel].join(',');
  useEffect(() => {
    const b = box.current;
    const cell = b?.querySelector<HTMLElement>('.cell-link[aria-current="true"]')?.parentElement;
    if (!b || !cell) return;
    const first = b.querySelector<HTMLElement>('thead th.wl');
    const stickyW = first?.offsetWidth ?? 0;
    const headH = b.querySelector<HTMLElement>('thead')?.offsetHeight ?? 0;
    if (cell.offsetLeft + cell.offsetWidth > b.scrollLeft + b.clientWidth || cell.offsetLeft < b.scrollLeft + stickyW) {
      b.scrollLeft = cell.offsetLeft - stickyW;
    }
    if (cell.offsetTop + cell.offsetHeight > b.scrollTop + b.clientHeight) b.scrollTop = cell.offsetTop - headH;
  }, [selKey, data]);

  return (
    <div className="mx-box" ref={box} role="region" aria-label="Comparison of every workload and model. Use arrow keys to move between results." tabIndex={-1}>
      <table className="mx fixed" style={{ '--cols': m.columns.length } as React.CSSProperties}>
        <caption className="visually-hidden">
          Answer per workload and model, compared with your current model. Each result opens the test cases behind it.
        </caption>
        <thead>
          <tr>
            <th className="wl" scope="col">
              Workload
              <span className="sub">{m.sharedBaseline ? `current model ${m.sharedBaseline.label}` : 'current model per row'}</span>
            </th>
            {m.columns.map((c) => (
              <th key={c.id} className="ct" scope="col">
                {c.label}
                <span className="sub">{priceText(c)}</span>
                <span className="sub">{c.price_known === false ? 'Cost unknown' : c.price_source === 'illustrative' ? 'illustrative price' : 'verified price'}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {m.rows.map((row, ri) => (
            <tr key={row.workload.id} className={m.columns.some((c) => sel.has(cellKey(row.workload.id, c.id))) ? 'row-sel' : undefined}>
              <th className="wl" scope="row">
                <Link className="wl-name" to={toWorkload(row.workload.id)}>{row.workload.id}</Link>
                <div className="wl-meta">
                  <span className="nw"><span className="num">{row.workload.share_of_spend_pct}%</span> of your spend</span>
                  {row.workload.critical ? <> · <span className="nw">Strict</span></> : null}
                </div>
                <Detailed>
                  <div className="wl-meta">
                    <span className="nw">benchmark v{row.bench.version}</span> · <span className="nw">allowed drop {row.bench.margin_pts}</span>
                  </div>
                </Detailed>
                {!m.sharedBaseline && row.baseline && <div className="wl-meta">current model <span className="mono">{row.baseline.label}</span></div>}
                {notTestable(row.workload) && <div className="wl-gap">{notTestable(row.workload)}</div>}
                {status.get(row.workload.id) && <div className="wl-status">{status.get(row.workload.id)}</div>}
                {signed.get(row.workload.id) && (() => {
                  const so = signed.get(row.workload.id)!;
                  return <div className="wl-signoff">Decision recorded {fmtDate(so.signOff.recorded_at)} → <span className="mono">{C.get(so.to)?.label ?? so.to}</span></div>;
                })()}
                {row.gaps.map((g) => (
                  <div className="wl-gap" key={g.n}>
                    <span className="num">{g.affected_pct}%</span> of requests left out of testing (<a href={`#gap-${g.n}`}>note {g.n}</a>)
                  </div>
                ))}
              </th>
              {m.columns.map((c, ci) => {
                const run = row.runs.get(c.id) ?? null;
                const k = cellKey(row.workload.id, c.id);
                return (
                  <td key={c.id} className="cell" data-r={ri} data-c={ci} onFocus={() => setPos([ri, ci])}>
                    <MatrixCell
                      run={run}
                      bench={row.bench}
                      scale={scale}
                      href={toCell(row.workload.id, c.id)}
                      selected={sel.has(k)}
                      tag={row.recommended?.id === c.id ? row.recommended.tag : null}
                      replayLevel={row.workload.replay_level}
                      tabIndex={ri === fr && ci === fc ? 0 : -1}
                      rowName={row.workload.id}
                      colName={c.label}
                      onKeyDown={onKeyDown}
                      plain={plainInputFor({ snapshot, run, bench: row.bench, workload: row.workload, model: c, current: row.baseline ?? c,
                        asOf: data.asOf, assignments: data.assignments, withGaps: false })}
                      held={run ? null : held.get(`${row.bench.id}|${c.id}`) ?? null}
                      earlyStop={data.budget?.early_stop ?? false}
                    />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th className="wl" scope="row">
              Monthly cost if you move
              <div className="bill-sub">today <Money usd={current} /></div>
            </th>
            {m.columns.map((c) => {
              const plan = planForContender(snapshot, c.id);
              if (!plan) return <td key={c.id} className="subtle">No plan for this model</td>;
              const b = planBill(plan, current);
              return (
                <td key={c.id} className="bill">
                  <Money usd={b.usd} low={b.low} high={b.high} />
                  <div className="bill-sub">{fmtPct(b.changePct)} vs today · {plan.workloads_moved.length === m.rows.length ? 'all moved' : `${plan.workloads_moved.length} moved`}</div>
                </td>
              );
            })}
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

/** For a small comparison: the best remaining model per workload and what breaks on it (rankings). */
function WhatBreaks({ data }: { data: MatrixData }) {
  const { snapshot, contenders } = data;
  const C = new Map(contenders.map((c) => [c.id, c]));
  const W = new Map(data.workloads.map((w) => [w.id, w]));
  const B = new Map(data.benches.map((b) => [b.id, b]));
  /** "the AI judge preferred your current model", or the check's plain name (its id in Detailed). */
  const breakName = (checkId: string, workloadId: string) => {
    if (checkId === 'judge:worse') return 'AI judge preferred your current model';
    const w = W.get(workloadId);
    const check = w ? B.get(w.current_bench_id)?.checks.find((c) => c.id === checkId) : undefined;
    return <Detailed simple={check?.plain_name ?? 'a check'}><span className="mono">{checkId}</span></Detailed>;
  };
  const rows = snapshot.rankings.filter((r) => r.what_breaks.length || r.best_contender_id);
  if (!rows.length) return null;
  return (
    <section className="section" aria-labelledby="wb-title">
      <div className="section-head">
        <h2 className="section-title" id="wb-title">Best model per workload, and what breaks on it</h2>
        <span className="note">Ranked by quality first, then cost</span>
      </div>
      <div className="tbl-wrap">
        <table className="tbl">
          <thead>
            <tr>
              <th scope="col">Workload</th>
              <th scope="col">Best model</th>
              <th scope="col">Answer</th>
              <th scope="col">What breaks</th>
              <th scope="col" className="num">Test cases</th>
              <th scope="col" className="num">Rate</th>
            </tr>
          </thead>
          <tbody>
            {rows.flatMap((r) => {
              const best = r.ranked.find((x) => x.contender_id === r.best_contender_id);
              const breaks = r.what_breaks.length ? r.what_breaks : [null];
              return breaks.map((b, i) => (
                <tr key={`${r.workload_id}-${b?.check_id ?? 'none'}`}>
                  <td className="mono">{i === 0 ? r.workload_id : ''}</td>
                  <td className="mono">{i === 0 ? (C.get(r.best_contender_id)?.label ?? r.best_contender_id) : ''}</td>
                  <td>{i === 0 && best ? <VerdictLabel verdict={best.verdict} tag={r.baseline_retires_on ? retireTag(best.verdict, r.ranked.map((x) => x.verdict)) : null} /> : null}</td>
                  <td>{b ? breakName(b.check_id, r.workload_id) : <span className="subtle">nothing</span>}</td>
                  <td className="num">{b ? fmtCount(b.cases) : ''}</td>
                  <td className="num">{b ? `${b.rate_pct.toFixed(1)}%` : ''}</td>
                </tr>
              ));
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
