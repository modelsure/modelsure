import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { IntervalBar } from '../../components/IntervalBar';
import { Interval } from '../../components/Interval';
import { Pct } from '../../components/Pct';
import { PlainResult } from '../../components/PlainResult';
import { Term } from '../../components/Term';
import { MINUS, fmtCount, fmtDateTime, fmtDollars, fmtLevel, plural, runCostPct } from '../../lib/format';
import { sharedScale } from '../../lib/scale';
import { toMatrix } from '../../lib/href';
import { cellPlainInput, earlyStop, failureList, type CellData } from './model';

/** The result behind the cases: the answer in plain words, the numbers one step away, what was not tested. */
export function CellSummary({ cell, sampled, actions }: { cell: CellData; sampled: number | null; actions: ReactNode }) {
  const { run, bench, workload, contender, baseline } = cell;
  const early = earlyStop(run, bench.case_count);
  const input = cellPlainInput(cell);
  const modelName = contender?.label ?? 'unknown model';

  return (
    <header className="cell-sum">
      <nav className="crumbs" aria-label="Breadcrumb">
        <Link to={toMatrix()}>Compare</Link><span className="sep" aria-hidden="true">›</span>
        <span className="mono">{workload.id}</span><span className="sep" aria-hidden="true">›</span>
        <span className="mono">{modelName}</span>
      </nav>
      <div className="page-head">
        <div className="cell-sum-title">
          <h1 className="page-title">
            <span className="mono">{workload.id}</span> <span className="cell-x">×</span> <span className="mono">{modelName}</span>
          </h1>
          <p className="page-meta">
            Is this <Term id="model" /> as good as <Term id="current_model" />
            {baseline && <> (<span className="mono">{baseline.label}</span>)</>} on this <Term id="workload" />?
            {workload.critical && <><span className="sep">·</span><Term id="strict">Strict</Term></>}
          </p>
        </div>
        <div className="page-actions">{actions}</div>
      </div>

      {input && (run || cell.held) ? (
        <PlainResult input={input} variant="summary" extra={run ? (<>
          <div className="cell-sum-figure">
            <IntervalBar low={run.ci_low} high={run.ci_high} point={run.quality_diff_pts} verdict={run.verdict}
              scale={sharedScale([run], [run.margin_pts])} margin={run.margin_pts}
              noise={[bench.noise_floor.ci95_low, bench.noise_floor.ci95_high]} />
            <span className="cell-sum-num"><Interval point={run.quality_diff_pts} low={run.ci_low} high={run.ci_high} /> <span className="subtle">quality points vs your current model, likely range at {fmtLevel(run.ci_level)}</span></span>
            <span className="cell-sum-num">cost <Pct value={runCostPct(run)} /></span>
          </div>
          <p className="cell-sum-key">
            Bar: the centre is your current model, dashed is the allowed drop {MINUS}{run.margin_pts}, shaded is normal run-to-run variation.
            Benchmark v{bench.version} · {fmtCount(bench.case_count)} test cases.
          </p>
          <Breakdown run={run} />
          {early && (
            <p className="cell-sum-key">
              Stopped early after {fmtCount(early.n)} of {fmtCount(early.of)} test cases: the likely range at the adjusted level already settled the answer,
              so the rest of the benchmark could not change it (Bonferroni level). Saved about {fmtDollars(early.savedUsd)}.
            </p>
          )}
        </>) : undefined} />
      ) : (
        <p className="cell-sum-key">This model was not tested on <Term id="benchmark">benchmark</Term> v{bench.version} in the current results.</p>
      )}

      <ul className="cell-sum-notes">
        {run && (
          <li>
            Tested on <span className="num">{fmtCount(run.n)}</span> of <span className="num">{fmtCount(bench.case_count)}</span> <Term id="test_case">test cases</Term>
            {early ? ', stopped early when the answer was clear' : ''}.
          </li>
        )}
        {cell.held && (
          <li>
            A newer test is waiting for budget: this month's <Term id="testing_budget" /> was used up on {fmtDateTime(cell.held.held_at)}. Estimate <span className="num">{fmtDollars(cell.held.estimate_usd)}</span>;
            it runs next month or when the budget is raised. The result above is the last one that ran.
          </li>
        )}
        {/* What was left out of testing is in the summary above, one sentence per gap. */}
        <li>Your current model is a reference, not the truth: it can be wrong too.</li>
        {sampled !== null && <li>
          Full text is kept for <span className="num">{fmtCount(sampled)}</span> of <span className="num">{fmtCount(bench.case_count)}</span> test cases;
          the counts cover all {fmtCount(run?.n ?? bench.case_count)}.
        </li>}
      </ul>
    </header>
  );
}

function Breakdown({ run }: { run: NonNullable<CellData['run']> }) {
  const b = run.check_breakdown;
  const checks = failureList(b.failed_checks);
  const rules = failureList(b.rule_failures);
  return (
    <dl className="breakdown">
      <div><dt>same answer</dt><dd className="num">{fmtCount(b.agree)}</dd></div>
      <div><dt>judged better</dt><dd className="num">{fmtCount(b.judged_better)}</dd></div>
      <div><dt>judged worse</dt><dd className="num">{fmtCount(b.judged_worse)}</dd></div>
      <div><dt>ties</dt><dd className="num">{fmtCount(b.judged_tie)}{b.inconsistent_pairs ? <span className="subtle"> incl. {fmtCount(b.inconsistent_pairs)} where the two orders disagreed</span> : null}</dd></div>
      <div>
        <dt>check failures</dt>
        <dd>{checks.length ? checks.map(([id, n]) => <span key={id} className="bd-item"><span className="mono">{id}</span> <span className="num">{fmtCount(n)}</span></span>) : <span className="num">0</span>}</dd>
      </div>
      <div>
        <dt>rule failures</dt>
        <dd>{rules.length ? rules.map(([id, n]) => <span key={id} className="bd-item"><span className="mono">{id}</span> <span className="num">{fmtCount(n)}</span></span>) : <span className="num">0</span>}</dd>
      </div>
      <div><dt>AI judge model</dt><dd><span className="mono">{run.judge.model_id}</span> <span className="subtle">on {plural(run.judge.judged_cases, 'test case')}</span></dd></div>
    </dl>
  );
}
