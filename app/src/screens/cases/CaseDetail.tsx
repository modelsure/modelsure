import { forwardRef, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { Case, CurationAction, Label, Rubric } from '@fixtures/types';
import {
  BenchContext, CaseOutputPanel, CheckList, Collapsible, Conversation, JudgeBlock,
  checkResults, comparable, diffText, fmtScore, formatOutput, outcomeScore, outcomeWord, stratumWeight,
} from '../../components/case';
import { CurateForm, CurationList } from '../../components/review';
import { fmtCount, fmtDateTime } from '../../lib/format';
import { caseNoOf, toAgreement, toCuration, toReview } from '../../lib/href';
import { Detailed } from '../../components/Detailed';
import { Term } from '../../components/Term';
import { HUMAN_WORD, caseReview, criteriaText, curationFor } from '../review/reviewModel';
import type { CellData } from './model';

/** What reviews and corrections say about this test case; editors can correct it for the next benchmark version. */
export interface CaseReviewProps { rubric: Rubric | null; curation: CurationAction[]; canCurate: boolean; onCurated: () => void }

function tokens(t: Case['baseline']['tokens']): string {
  return `${fmtCount(t.input)} in · ${fmtCount(t.output)} out${t.reasoning ? ` · ${fmtCount(t.reasoning)} reasoning` : ''} tokens`;
}

/** One test case: input, the two answers side by side with differences marked, checks, AI judge, any review. */
export const CaseDetail = forwardRef<HTMLHeadingElement, {
  c: Case;
  cell: CellData;
  contenderId: string;
  position: { index: number; total: number } | null;
  nav: ReactNode;
  review: CaseReviewProps;
}>(function CaseDetail({ c, cell, contenderId, position, nav, review }, headingRef) {
  const entry = c.contenders[contenderId];
  const [marks, setMarks] = useState(true);
  const base = useMemo(() => formatOutput(c.baseline.output), [c]);
  const cont = useMemo(() => (entry?.output != null ? formatOutput(entry.output) : null), [entry]);
  const diff = useMemo(() => (cont ? diffText(comparable(base), comparable(cont)) : null), [base, cont]);

  if (!entry) {
    return <p className="empty">This test case has no answer from {cell.contender?.label ?? contenderId}. It was not run on this test case.</p>;
  }

  // Segments are computed on `comparable` text; for tool calls that text starts with the tool name line.
  const segs = (f: typeof base, s: NonNullable<typeof diff>['a']) => (f.kind === 'tool_call' ? dropFirstLine(s) : s);
  const weight = stratumWeight(cell.bench, c.stratum);
  // Labels show once the snapshot on screen includes them (agent-tools collects them between two snapshots).
  const firstLabels = cell.bench.labels.filter((l) => !l.second_review).length;
  const labels = cell.labelsInEffect >= firstLabels ? caseReview(cell.bench, c.id) : { first: null, second: null };
  const toolChanged = cont && base.kind === 'tool_call' && cont.kind === 'tool_call' && base.tool !== cont.tool;

  return (
    <article className="case" aria-labelledby={`case-${c.id}`}>
      <header className="case-head">
        <div>
          <h2 className="case-title" id={`case-${c.id}`} ref={headingRef} tabIndex={-1}>
            Test case <span className="mono">{caseNoOf(c.id)}</span>
            {position && <span className="case-pos"> · {position.index + 1} of {position.total} in this list</span>}
          </h2>
          <p className="page-meta">
            <span className="mono">{c.id}</span><span className="sep">·</span><Term id="traffic_types">traffic type</Term> <span className="mono">{c.stratum}</span>
            {weight !== null && <Detailed><span className="sep">·</span>weight <span className="num">{weight.toFixed(2)}</span></Detailed>}
            <span className="sep">·</span>{outcomeWord(entry.outcome)}, counts <span className="num" style={{ whiteSpace: 'pre' }}>{fmtScore(outcomeScore(entry.outcome))}</span>
          </p>
        </div>
        <div className="case-nav">{nav}</div>
      </header>

      <section className="case-input" aria-label="Input">
        <h3 className="case-panel-title">Input</h3>
        <BenchContext systemPrompt={cell.bench.system_prompt} tools={cell.bench.tools} />
        <Conversation messages={c.messages} />
      </section>

      <div className="case-outputs-head">
        <h3 className="visually-hidden">Outputs</h3>
        {diff && !diff.same && !diff.skipped && (
          <label className="check">
            <input type="checkbox" checked={marks} onChange={(e) => setMarks(e.target.checked)} />
            <span>Mark words that differ</span>
          </label>
        )}
        {diff?.skipped && <span className="note">Answers too long to compare word by word; read them in full.</span>}
        {toolChanged && <span className="note">Different tool called: <span className="mono">{base.kind === 'tool_call' ? base.tool : ''}</span> → <span className="mono">{cont?.kind === 'tool_call' ? cont.tool : ''}</span></span>}
      </div>
      <div className="case-outputs">
        <CaseOutputPanel
          title="Your current model"
          sub={cell.baseline?.label}
          output={base}
          segments={marks && diff && !diff.same ? segs(base, diff.a) : undefined}
          tone="del"
          meta={tokens(c.baseline.tokens)}
        />
        <CaseOutputPanel
          title={cell.contender?.label ?? contenderId}
          sub="model compared"
          output={cont ?? base}
          note={cont ? (diff?.same ? "Same text as your current model's answer." : undefined) : "Identical to your current model's answer."}
          segments={marks && cont && diff && !diff.same ? segs(cont, diff.b) : undefined}
          tone="ins"
          meta={tokens(entry.tokens)}
          checks={<CheckList results={checkResults(cell.bench.checks, entry.failed_checks, entry.outcome)} title="Checks on this model" />}
        />
      </div>

      <JudgeBlock entry={entry} judgeModel={entry.judge ? cell.run?.judge.model_id : undefined} />

      <ReviewState c={c} cell={cell} first={labels.first} second={labels.second} review={review} />
    </article>
  );
});

function ReviewState({ c, cell, first, second, review }: { c: Case; cell: CellData; first: Label | null; second: Label | null; review: CaseReviewProps }) {
  const actions = curationFor(review.curation, c.id);
  const next = cell.bench.version + 1;
  const line = (l: Label, role: string) => {
    const crit = criteriaText(l.criteria, review.rubric);
    return (
      <li>
        <span className="subtle">{role}</span> {l.reviewer ? <span className="mono">{l.reviewer}</span> : 'a reviewer'}: <b>{HUMAN_WORD[l.human]}</b>
        {crit.length > 0 && <> · decided by {crit.join('; ')}</>}
        <span className="subtle"> · {fmtDateTime(l.labelled_at)}</span>
      </li>
    );
  };
  return (
    <section className="case-review" aria-labelledby={`rev-${c.id}`}>
      <h3 className="case-panel-title" id={`rev-${c.id}`}>Reviews and corrections</h3>
      {first ? (
        <ul className="case-review-lines">
          {line(first, 'First review')}
          {second && line(second, 'Second review, agreement only')}
          <li className="subtle">
            The AI judge said {HUMAN_WORD[first.judge]}.
            {second && second.human !== first.human && <> The reviewers disagree: <Link to={toAgreement(cell.bench.id)}>see agreement</Link>.</>}
          </li>
        </ul>
      ) : <p className="muted">Not reviewed. Test cases are reviewed from an assignment in the <Link to={toReview()}>review queue</Link>.</p>}
      {actions.length > 0 && <CurationList actions={actions} showCase={false} />}
      {review.canCurate ? (
        <Collapsible title={`Correct for v${next}`} meta={<span>approve, remove, or mark your current model's answer wrong; v{cell.bench.version} does not change</span>}>
          <CurateForm benchId={cell.bench.id} caseId={c.id} nextVersion={next} onDone={review.onCurated} />
        </Collapsible>
      ) : actions.length > 0 && <p className="note"><Link to={toCuration(cell.bench.id)}>All corrections on this benchmark</Link></p>}
    </section>
  );
}

function dropFirstLine(segs: { text: string; changed: boolean }[]): { text: string; changed: boolean }[] {
  const out: { text: string; changed: boolean }[] = [];
  let dropping = true;
  for (const s of segs) {
    if (!dropping) { out.push(s); continue; }
    const i = s.text.indexOf('\n');
    if (i === -1) continue;
    dropping = false;
    const rest = s.text.slice(i + 1);
    if (rest) out.push({ text: rest, changed: s.changed });
  }
  return out;
}
