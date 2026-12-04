import { useCallback, useEffect, useRef } from 'react';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router';
import type { Case } from '@fixtures/types';
import { useData } from '../../data/useData';
import { useSession } from '../../data/context';
import { useReloadable } from '../../data/hooks';
import { canEdit } from '../../lib/roles';
import { Button } from '../../components/Button';
import { EmptyState, ErrorLine } from '../../components/EmptyState';
import { Kbd } from '../../components/Kbd';
import { SegmentedControl } from '../../components/SegmentedControl';
import { SkeletonRows } from '../../components/SkeletonRows';
import { fmtScore, outcomeScore, outcomeWord, strataCounts } from '../../components/case';
import { cellKey, caseNoOf, toCell, toMatrix, toReviewSession, toWorkload } from '../../lib/href';
import { useTitle } from '../../lib/useTitle';
import { CaseDetail } from './CaseDetail';
import { CellSummary } from './CellSummary';
import { FILTERS, asFilter, casesHref, lastCell, loadCell, rememberCell, type CellData } from './model';
import './cases.css';
import '../../styles/cases-plain.css';

export default function CasesScreen() {
  const { workloadId, contenderId } = useParams();
  if (!workloadId || !contenderId) return <NoCell />;
  return <Cell key={`${workloadId}|${contenderId}`} workloadId={workloadId} contenderId={contenderId} />;
}

/** `/cases`: the last opened cell from this session, else how to open one. */
function NoCell() {
  useTitle('Cases');
  const last = lastCell();
  if (last) return <Navigate to={toCell(last.w, last.c)} replace />;
  return (
    <div className="page">
      <h1 className="page-title">Cases</h1>
      <EmptyState>Open a result in <Link to={toMatrix()}>Compare models</Link> to see its test cases.</EmptyState>
    </div>
  );
}

function Cell({ workloadId, contenderId }: { workloadId: string; contenderId: string }) {
  const { caseNo } = useParams();
  const [params] = useSearchParams();
  const filter = asFilter(params.get('filter'));
  const stratum = params.get('stratum');
  const navigate = useNavigate();
  useTitle(`Test cases · ${workloadId} × ${contenderId}`);

  const cell = useData((ds) => loadCell(ds, workloadId, contenderId), [workloadId, contenderId]);
  const benchId = cell.data?.bench.id;
  const lists = useData(async (ds) => {
    if (!benchId) return null;
    const [all, worse, disagreements, failed_checks] = await Promise.all(
      (['all', 'worse', 'disagreements', 'failed_checks'] as const).map((f) => ds.listCases({ benchId, contenderId, filter: f })),
    );
    return { all: all!, worse: worse!, disagreements: disagreements!, failed_checks: failed_checks! };
  }, [benchId, contenderId]);

  const session = useSession();
  const canCurate = !!session.data && canEdit(session.data.member.role);
  const workloadOf = cell.data?.workload.id;
  const reviewInfo = useReloadable(async (ds) => {
    if (!benchId || !workloadOf) return null;
    const [rubric, curation] = await Promise.all([ds.getRubric(workloadOf), ds.listCuration(benchId)]);
    return { rubric, curation };
  }, [benchId, workloadOf]);

  useEffect(() => {
    if (cell.status === 'success') rememberCell(workloadId, contenderId);
  }, [cell.status, workloadId, contenderId]);

  const inFilter = lists.data?.[filter] ?? [];
  const visible = stratum ? inFilter.filter((c) => c.stratum === stratum) : inFilter;
  const openIdx = caseNo ? visible.findIndex((c) => caseNoOf(c.id) === caseNo) : -1;
  const shownIdx = caseNo ? openIdx : visible.length ? 0 : -1;

  // A case opened by link may sit outside the current filter: fetch it directly.
  const caseId = cell.data && caseNo ? `${cell.data.bench.id}:${caseNo}` : null;
  const direct = useData((ds) => (caseId && lists.data && openIdx === -1 ? ds.getCase(caseId) : Promise.resolve(null)), [caseId, !!lists.data, openIdx]);
  const shown: Case | null = shownIdx >= 0 ? visible[shownIdx]! : direct.data ?? null;

  const href = useCallback((no?: string) => casesHref({ workloadId, contenderId, caseNo: no, filter, stratum }), [workloadId, contenderId, filter, stratum]);
  const listRef = useRef<HTMLOListElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const focusDetail = useRef(false);

  const move = useCallback((d: number) => {
    if (!visible.length) return;
    const from = caseNo ? openIdx : d > 0 ? -1 : 0;
    const next = Math.max(0, Math.min(visible.length - 1, from + d));
    if (next === openIdx && caseNo) return;
    navigate(href(caseNoOf(visible[next]!.id)), { replace: true });
  }, [visible, caseNo, openIdx, navigate, href]);

  const close = useCallback(() => {
    if (caseNo) navigate(href(), { replace: false });
    else navigate(toMatrix({ sel: [cellKey(workloadId, contenderId)] }));
  }, [caseNo, navigate, href, workloadId, contenderId]);

  // Keys: J/K or arrows (inside the list) move, Enter opens (a link), Esc closes, R opens a review session.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest('input, textarea, select, [contenteditable="true"]') && e.key !== 'Escape') return;
      if (document.querySelector('dialog[open]')) return;
      const inList = !!t?.closest('.case-list');
      switch (e.key) {
        case 'j': case 'J': move(1); break;
        case 'k': case 'K': move(-1); break;
        case 'ArrowDown': if (!inList) return; move(1); break;
        case 'ArrowUp': if (!inList) return; move(-1); break;
        case 'r': case 'R': if (!cell.data) return; navigate(toReviewSession(cell.data.bench.id, contenderId)); break;
        case 'Escape': if (t?.closest('input, textarea, select')) return; close(); break;
        default: return;
      }
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [move, close, navigate, cell.data, contenderId]);

  // Keep the current row in view; carry focus with it when the list has focus; Enter moves focus to the case.
  useEffect(() => {
    const list = listRef.current;
    const row = list?.querySelector<HTMLElement>('a.case-item.is-shown');
    if (!row) return;
    row.scrollIntoView({ block: 'nearest' });
    if (list?.contains(document.activeElement) && document.activeElement !== row && !focusDetail.current) row.focus();
    if (focusDetail.current) { focusDetail.current = false; headingRef.current?.focus(); }
  }, [shown?.id]);

  if (cell.status === 'error') {
    return (
      <div className="page">
        <h1 className="page-title">Cases</h1>
        <ErrorLine>{cell.error?.message}</ErrorLine>
        <p className="muted"><Link to={toMatrix()}>Open Compare models</Link> and choose a result.</p>
      </div>
    );
  }
  if (!cell.data) {
    return (
      <div className="page">
        <h1 className="page-title">Cases</h1>
        <p className="page-meta">Loading the result</p>
        <div className="section"><SkeletonRows rows={8} rowH={40} label="Loading cases" /></div>
      </div>
    );
  }

  const c = cell.data;
  const actions = (
    <>
      <Button href={toMatrix({ sel: [cellKey(workloadId, contenderId)] })}>Compare models</Button>
      <Button variant="primary" href={toReviewSession(c.bench.id, contenderId)}>Review these cases</Button>
    </>
  );
  const counts = lists.data;
  const strata = strataCounts(inFilter, c.bench.strata.map((s) => s.id));

  return (
    <div className="page cases-page">
      <CellSummary cell={c} sampled={counts ? counts.all.length : null} actions={actions} />

      <div className="cases-bar">
        <Switchers cell={c} contenderId={contenderId} />
        <SegmentedControl
          label="Outcome"
          current={FILTERS.findIndex((f) => f.id === filter)}
          items={FILTERS.map((f) => ({
            label: `${f.label}${counts ? ` ${counts[f.id].length}` : ''}`,
            href: casesHref({ workloadId, contenderId, filter: f.id, stratum }),
          }))}
        />
        {strata.length > 1 && (
          <SegmentedControl
            label="Traffic type"
            current={stratum ? strata.findIndex((s) => s.id === stratum) + 1 : 0}
            items={[
              { label: 'All traffic types', href: casesHref({ workloadId, contenderId, filter }) },
              ...strata.map((s) => ({ label: `${s.id} ${s.n}`, href: casesHref({ workloadId, contenderId, filter, stratum: s.id }) })),
            ]}
          />
        )}
      </div>

      {lists.status === 'error' && <ErrorLine>{lists.error?.message}</ErrorLine>}
      {!lists.data && lists.status !== 'error' && <SkeletonRows rows={8} rowH={40} label="Loading cases" />}
      {lists.data && (lists.data.all.length === 0 ? (
        <EmptyState>
          No test case text is kept for this result. The counts above cover every test case; open another model, or <Link to={toWorkload(workloadId)}>the workload's benchmark</Link>.
        </EmptyState>
      ) : (
        <div className="cases-grid" data-open={caseNo ? 'true' : undefined}>
          <div className="case-list-col">
            <p className="case-list-head">
              <span>{visible.length} {visible.length === 1 ? 'case' : 'cases'}, worst first</span>
              <span className="case-keys" aria-hidden="true"><Kbd>J</Kbd><Kbd>K</Kbd> move · <Kbd>R</Kbd> review</span>
            </p>
            {visible.length === 0 ? (
              <EmptyState>No case matches. <Link to={casesHref({ workloadId, contenderId })}>Show all cases</Link>.</EmptyState>
            ) : (
              <ol className="case-list" ref={listRef} aria-label="Cases, worst first. J and K move between cases.">
                {visible.map((k, i) => {
                  const e = k.contenders[contenderId]!;
                  const isShown = i === shownIdx;
                  return (
                    <li key={k.id}>
                      <Link
                        className={`case-item${isShown ? ' is-shown' : ''}`}
                        to={href(caseNoOf(k.id))}
                        aria-current={isShown && caseNo ? 'true' : undefined}
                        tabIndex={isShown || (shownIdx === -1 && i === 0) ? 0 : -1}
                        onClick={() => { focusDetail.current = true; }}
                      >
                        <span className="ci-top">
                          <span className="mono ci-no">{caseNoOf(k.id)}</span>
                          <span className="ci-stratum">{k.stratum}</span>
                          <span className="ci-outcome">{outcomeWord(e.outcome)}</span>
                          <span className="num ci-score">{fmtScore(outcomeScore(e.outcome))}</span>
                        </span>
                        <span className="ci-reason">{e.reason}</span>
                      </Link>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
          <div className="case-detail-col">
            {caseNo && <Link className="case-back" to={href()}>All cases</Link>}
            {direct.status === 'error' && caseNo && openIdx === -1 ? (
              <ErrorLine>{direct.error?.message}</ErrorLine>
            ) : shown ? (
              <CaseDetail
                ref={headingRef}
                c={shown}
                cell={c}
                contenderId={contenderId}
                position={shownIdx >= 0 ? { index: shownIdx, total: visible.length } : null}
                nav={<CaseNav prev={shownIdx > 0 ? href(caseNoOf(visible[shownIdx - 1]!.id)) : null}
                  next={shownIdx >= 0 && shownIdx < visible.length - 1 ? href(caseNoOf(visible[shownIdx + 1]!.id)) : null}
                  close={caseNo ? href() : null} />}
                review={{ rubric: reviewInfo.data?.rubric ?? null, curation: reviewInfo.data?.curation ?? [], canCurate, onCurated: reviewInfo.reload }}
              />
            ) : caseNo ? <SkeletonRows rows={6} rowH={40} label="Loading the case" /> : null}
          </div>
        </div>
      ))}
    </div>
  );
}

function CaseNav({ prev, next, close }: { prev: string | null; next: string | null; close: string | null }) {
  return (
    <>
      {prev ? <Button variant="ghost" size={28} href={prev}>Previous <Kbd>K</Kbd></Button> : <Button variant="ghost" size={28} disabled>Previous <Kbd>K</Kbd></Button>}
      {next ? <Button variant="ghost" size={28} href={next}>Next <Kbd>J</Kbd></Button> : <Button variant="ghost" size={28} disabled>Next <Kbd>J</Kbd></Button>}
      {close && <Button variant="ghost" size={28} href={close}>Close <Kbd>Esc</Kbd></Button>}
    </>
  );
}

/** Workload and model pickers: plain selects, each change opens that result. */
function Switchers({ cell, contenderId }: { cell: CellData; contenderId: string }) {
  const navigate = useNavigate();
  const columns = cell.columns.some((c) => c.id === contenderId) || !cell.contender ? cell.columns : [cell.contender, ...cell.columns];
  return (
    <div className="switchers">
      <label className="field-inline">
        <span>Workload</span>
        <select value={cell.workload.id} onChange={(e) => navigate(toCell(e.target.value, contenderId))}>
          {[...cell.workloads].sort((a, b) => a.id.localeCompare(b.id)).map((w) => <option key={w.id} value={w.id}>{w.id}</option>)}
        </select>
      </label>
      <label className="field-inline">
        <span>Model</span>
        <select value={contenderId} onChange={(e) => navigate(toCell(cell.workload.id, e.target.value))}>
          {columns.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
        </select>
      </label>
    </div>
  );
}
