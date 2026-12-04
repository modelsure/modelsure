import { fmtPct } from '../lib/format';

/** `−46%`: whole percent, signed; `unknown` when there is no figure. */
export function Pct({ value }: { value: number | null }) {
  return <span className="pct">{fmtPct(value)}</span>;
}
