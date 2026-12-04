import type { Case } from '@fixtures/types';
import { fmtScore, outcomeScore, type Outcome } from './outcome';

type Entry = Case['contenders'][string];

const SIDE: Record<'contender' | 'baseline' | 'tie', string> = { contender: 'model better', baseline: 'current model better', tie: 'tie' };

function whyNotJudged(o: Outcome): string {
  switch (o) {
    case 'agree': return "Not sent to the AI judge: the answer matches your current model's on every check.";
    case 'check_fail': return 'Not sent to the AI judge: a check failed, which counts as worse.';
    case 'rule_fail': return 'Not compared pairwise: a rule check, answered by a model, failed, which counts as worse.';
    default: return 'No AI judge decision recorded for this test case.';
  }
}

/** The AI judge's decision with both presentation orders, its reason, and what the test case counts for. */
export function JudgeBlock({ entry, judgeModel }: { entry: Entry; judgeModel?: string }) {
  const j = entry.judge;
  const score = outcomeScore(entry.outcome);
  return (
    <section className="judge" aria-label="AI judge decision">
      <div className="judge-head">
        <h3 className="case-panel-title">AI judge</h3>
        {judgeModel && <span className="mono subtle">{judgeModel}</span>}
        <span className="judge-score">counts <span className="num">{fmtScore(score)}</span></span>
      </div>
      {j ? (
        <dl className="judge-orders">
          <div>
            <dt>Current model shown first</dt>
            <dd>{j.consistent_both_orders ? SIDE[j.winner] : 'differs from the other order'}</dd>
          </div>
          <div>
            <dt>Model shown first</dt>
            <dd>{j.consistent_both_orders ? SIDE[j.winner] : 'differs from the other order'}</dd>
          </div>
          <div>
            <dt>Decision</dt>
            <dd><b>{j.consistent_both_orders ? SIDE[j.winner] : 'inconsistent → tie'}</b></dd>
          </div>
        </dl>
      ) : (
        <p className="judge-none">{whyNotJudged(entry.outcome)}</p>
      )}
      <p className="judge-reason" dir="auto">{entry.reason}</p>
    </section>
  );
}
