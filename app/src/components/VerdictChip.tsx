import type { Verdict } from '@fixtures/types';
import { sentence, verdictWord } from '../lib/format';
import { VerdictMark } from './VerdictMark';

/** 24 px chip on the verdict's -bg. */
export function VerdictChip({ verdict }: { verdict: Verdict }) {
  return (
    <span className={`chip chip-${verdict}`}>
      <VerdictMark verdict={verdict} />
      {sentence(verdictWord(verdict))}
    </span>
  );
}
