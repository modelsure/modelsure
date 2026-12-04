import { fmtMoneyParts } from '../lib/format';

/** `$23.9k [23.1, 24.8]`. With `signed`, a change: `−$9.2k [−10.1, −8.4]`. */
export function Money({ usd, low, high, signed = false }: { usd: number; low?: number; high?: number; signed?: boolean }) {
  const p = fmtMoneyParts(usd, low, high, signed);
  return (
    <span className="money">
      {p.point}
      {p.bracket && <> <span className="bracket">[{p.bracket}]</span></>}
    </span>
  );
}
