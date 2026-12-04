import type { Verdict } from '@fixtures/types';
import { sentence, verdictWord } from '../lib/format';
import type { RetireTag } from '../lib/verdict';
import { VerdictMark } from './VerdictMark';

/**
 * Mark + word in the answer colour (always shape + word + colour); while the current model retires, the recommended
 * model gets a 2 px-radius text tag: `best available` on a switch, `closest option` when nothing on the row is a switch.
 */
export function VerdictLabel({ verdict, tag = null, lower = false }: { verdict: Verdict; tag?: RetireTag | null; lower?: boolean }) {
  const word = verdictWord(verdict);
  return (
    <>
      <span className={`verdict verdict-${verdict}`}>
        <VerdictMark verdict={verdict} />
        <span className="verdict-word">{lower ? word : sentence(word)}</span>
      </span>
      {tag && <RetireTagText tag={tag} />}
    </>
  );
}

export function RetireTagText({ tag }: { tag: RetireTag }) {
  return <span className="tag">{tag}</span>;
}
