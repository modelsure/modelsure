import type { Verdict } from '@fixtures/types';
import type { Scale } from '../lib/scale';
import { MINUS, fmtCount, fmtLevel, listJoin } from '../lib/format';
import { useDetail } from '../lib/detail';
import { VerdictLabel } from './VerdictLabel';
import { IntervalBar } from './IntervalBar';
import { ShowNumbers } from './ShowNumbers';
import { Term } from './Term';

const KEYS: Verdict[] = ['switch', 'dont_switch', 'not_enough_evidence'];

/**
 * Once per screen (docs/12 §4): Simple says what every answer compares, with how the bars read one step away;
 * Detailed states the domain, the range level, the allowed drop(s) and how many results the level is widened for.
 */
export function ScaleLegend({ scale, levelPct, margin, comparisons }: {
  scale: Scale;
  /** Range level as a fraction, e.g. 0.975 (shown as 97.5%). */
  levelPct: number;
  /** One allowed drop or all in use on the screen, in points. */
  margin: number | number[];
  /** Results compared at once (the level is widened for them); omit when not adjusted. */
  comparisons?: number;
}) {
  const { level } = useDetail();
  const margins = [...new Set(Array.isArray(margin) ? margin : [margin])].sort((a, b) => b - a);
  const marginText = listJoin(margins.map((m) => `${MINUS}${m}`));
  const detail = (
    <span className="legend-scale">
      <span aria-hidden="true">
        <IntervalBar low={-1.6 * scale.max / 6} high={1.0 * scale.max / 6} point={-0.3 * scale.max / 6} verdict={null}
          scale={scale} margin={margins[0] ?? 0} noise={[-0.5 * scale.max / 6, 0.5 * scale.max / 6]} width={120} />
        <span className="legend-axis"><span>{MINUS}{scale.max}</span><span>0</span><span>+{scale.max}</span></span>
      </span>
      <span>
        Quality vs your current model, points · likely ranges at {fmtLevel(levelPct)}
        {comparisons ? `, widened for ${fmtCount(comparisons)} results compared at once` : ''} · centre: your current model · dashed: allowed drop {marginText}
        {margins.length > 1 ? ' (per row)' : ''} · shaded: normal run-to-run variation · scale ±{scale.max}
      </span>
    </span>
  );
  return (
    <div className="legend">
      <div className="legend-keys" aria-hidden="true">
        {KEYS.map((v) => <VerdictLabel key={v} verdict={v} />)}
      </div>
      {level === 'detailed' ? detail : (
        <div className="legend-simple">
          <span>
            Each <Term id="answers" /> compares a <Term id="model" /> with <Term id="current_model" /> on the same <Term id="test_case">test cases</Term>.
            {' '}Cost is shown beside it and never changes it.
          </span>
          <ShowNumbers>{detail}</ShowNumbers>
        </div>
      )}
    </div>
  );
}
