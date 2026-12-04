import { fmtPct } from '../lib/format';

/** `−46%`: whole percent, signed. */
export function Pct({ value }: { value: number }) {
  return <span className="pct">{fmtPct(value)}</span>;
}
