import type { CheckResult } from './outcome';

const KIND: Record<string, string> = { deterministic: 'deterministic', agreement: 'agreement', rule: 'rule · checked by a model' };

/** `pass` / `fail` in text with the check name; rule checks marked "judged". Never coloured. */
export function CheckList({ results, title = 'Checks' }: { results: CheckResult[]; title?: string }) {
  if (!results.length) return null;
  const failed = results.filter((r) => r.result === 'fail').length;
  return (
    <div className="checks">
      <div className="checks-head">
        <span>{title}</span>
        <span className="subtle">{failed ? `${failed} of ${results.length} fail` : `${results.length} run`}</span>
      </div>
      <ul>
        {results.map(({ check, result }) => (
          <li key={check.id} className={`check-row check-${result}`}>
            <span className="check-result">{result}</span>
            <span className="check-id mono">{check.id}</span>
            <span className="check-kind">{KIND[check.kind] ?? check.kind}</span>
            <span className="check-desc">{check.description}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
