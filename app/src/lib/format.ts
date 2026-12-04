// The only place numbers become text (build plan §3.4). Brand rules: true minus (U+2212), always signed,
// a thin space in place of the sign for exactly 0, one decimal for quality points, whole percent for cost.
import type { Verdict } from '@fixtures/types';

export const MINUS = '−';
export const THIN = ' ';

/** Rounds half away from zero to `digits`, and never returns −0. */
function round(v: number, digits: number): number {
  const f = 10 ** digits;
  const r = Math.sign(v) * Math.round(Math.abs(v) * f) / f;
  return r === 0 ? 0 : r;
}

export interface SignedOpts { digits?: number; zero?: string }

/** `+0.5`, `−1.3`, and `0.0` for exactly zero (after rounding), so signed columns align. */
export function fmtSigned(v: number, opts: SignedOpts = {}): string {
  const digits = opts.digits ?? 1;
  const r = round(v, digits);
  const body = Math.abs(r).toFixed(digits);
  if (r > 0) return `+${body}`;
  if (r < 0) return `${MINUS}${body}`;
  return `${opts.zero ?? THIN}${body}`;
}

/** `−0.4 [−1.3, +0.5]`. Zero inside the bracket carries no sign. */
export function fmtInterval(point: number, low: number, high: number, digits = 1): string {
  return `${fmtSigned(point, { digits })} [${fmtBracket(low, high, digits)}]`;
}

export function fmtBracket(low: number, high: number, digits = 1): string {
  return `${fmtSigned(low, { digits, zero: '' })}, ${fmtSigned(high, { digits, zero: '' })}`;
}

/** A figure that was measured or priced; null, undefined and NaN were not. */
const known = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

/** Whole percent, signed: `−46%`, `+12%`, `0%`. */
export function fmtPct(v: number | null | undefined): string {
  return known(v) ? `${fmtSigned(v, { digits: 0 })}%` : 'unknown';
}

/** `18,204`. */
export function fmtCount(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

interface MoneyUnit { div: number; suffix: string; digits: number }
function moneyUnit(abs: number): MoneyUnit {
  if (abs >= 1e6) return { div: 1e6, suffix: 'M', digits: 2 };
  if (abs >= 1e3) return { div: 1e3, suffix: 'k', digits: 1 };
  if (abs >= 100) return { div: 1, suffix: '', digits: 0 };
  return { div: 1, suffix: '', digits: 2 };
}

function moneyBody(v: number, u: MoneyUnit): string {
  const r = round(v / u.div, u.digits);
  return Math.abs(r).toLocaleString('en-US', { minimumFractionDigits: u.digits, maximumFractionDigits: u.digits });
}

export interface MoneyParts { point: string; bracket: string | null }

/**
 * `$23.9k [23.1, 24.8]`. The bracket uses the unit and decimals of the point and omits `$` and the unit.
 * With `signed`, changes read `−$9.2k [−10.1, −8.4]`.
 */
export function fmtMoneyParts(usd: number, low?: number, high?: number, signed = false): MoneyParts {
  const ref = Math.max(Math.abs(usd), Math.abs(low ?? 0), Math.abs(high ?? 0));
  const u = moneyUnit(Math.abs(usd) || ref);
  const sign = (v: number) => {
    const r = round(v / u.div, u.digits);
    if (!signed) return r < 0 ? MINUS : '';
    return r > 0 ? '+' : r < 0 ? MINUS : THIN;
  };
  const point = `${sign(usd)}$${moneyBody(usd, u)}${u.suffix}`;
  if (low === undefined || high === undefined) return { point, bracket: null };
  const b = (v: number) => {
    const r = round(v / u.div, u.digits);
    const s = r < 0 ? MINUS : signed && r > 0 ? '+' : '';
    return `${s}${moneyBody(v, u)}`;
  };
  return { point, bracket: `${b(low)}, ${b(high)}` };
}

export function fmtMoney(usd: number, low?: number, high?: number, signed = false): string {
  const p = fmtMoneyParts(usd, low, high, signed);
  return p.bracket ? `${p.point} [${p.bracket}]` : p.point;
}

/** Per-million-token price: `$0.30`. */
export function fmtPrice(perM: number): string {
  return `$${perM.toFixed(2)}`;
}

/** Interval level: 0.95 → `95%`, 0.975521 → `97.6%`. */
export function fmtLevel(level: number): string {
  const pct = round(level * 100, 1);
  return `${Number.isInteger(pct) ? pct.toFixed(0) : pct.toFixed(1)}%`;
}

export function verdictWord(v: Verdict): string {
  switch (v) {
    case 'switch': return 'switch';
    case 'dont_switch': return "don't switch";
    case 'not_enough_evidence': return 'not enough evidence';
  }
}

/** Sentence case for a phrase that starts a label: `don't switch` → `Don't switch`. */
export function sentence(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** `2026-11-24`. Dates are shown in UTC, the zone the fixtures and the engine use. */
export function fmtDate(iso: string): string {
  return iso.slice(0, 10);
}

/** `2026-11-24 14:00 UTC`. */
export function fmtDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
}

/** `2m ago` relative to `now` (the data's as_of, never the wall clock). */
export function fmtAgo(iso: string, now: string): string {
  const ms = new Date(now).getTime() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return '';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

/** Days from `from` to `to`, whole days, for "in 41 days". */
export function daysBetween(from: string, to: string): number {
  return Math.round((new Date(to).getTime() - new Date(from).getTime()) / 86_400_000);
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${fmtCount(n)} ${n === 1 ? one : many}`;
}

/** `a`, `a and b`, `a, b and c`. */
export function listJoin(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

export interface ProportionParts { point: string; bracket: string; n: string }

/**
 * A proportion with its interval and sample size, all in whole percent: `83% [55, 95] n=12`.
 * Inputs are percentages (0–100), as in Agreement.pct / ci95_low / ci95_high.
 */
export function fmtProportionParts(pct: number, low: number, high: number, n: number): ProportionParts {
  const p = (v: number) => String(round(Math.min(100, Math.max(0, v)), 0));
  return { point: `${p(pct)}%`, bracket: `${p(low)}, ${p(high)}`, n: `n=${fmtCount(n)}` };
}

export function fmtProportion(pct: number, low: number, high: number, n: number): string {
  const x = fmtProportionParts(pct, low, high, n);
  return `${x.point} [${x.bracket}] ${x.n}`;
}

/** `2026-12` → `December`. Budget months are named, never numbered, in the UI. */
export function fmtMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  if (!y || !m) return month;
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
}

/** A share 0–1 as a whole or one-decimal percent without sign: 0.05 → `5%`, 0.125 → `12.5%`. */
export function fmtRate(share: number): string {
  const pct = round(share * 100, 1);
  return `${Number.isInteger(pct) ? pct.toFixed(0) : pct.toFixed(1)}%`;
}

/** Whole dollars for budgets and estimates: `$212`, `$1,240`. */
export function fmtDollars(usd: number): string {
  const r = Math.round(usd);
  return `${r < 0 ? MINUS : ''}$${fmtCount(Math.abs(r))}`;
}

/** An estimate with its range in whole dollars: `$31 [26, 38]`. */
export function fmtDollarRange(usd: number, low: number, high: number): string {
  return `${fmtDollars(usd)} [${fmtCount(Math.round(low))}, ${fmtCount(Math.round(high))}]`;
}

// ---- Plain words (docs/12 §3.1). Percent whole, dollars whole with commas, half away from zero.

/** Whole dollars, no sign: `$1,234`. */
function dollarsAbs(usd: number): string {
  return `$${fmtCount(Math.abs(round(usd, 0)))}`;
}

/**
 * A cost figure the engine could not work out (no price for the model) arrives as null. It reads as unknown, never
 * as "about the same": an unknown price is not a price of zero.
 */
export const COST_UNKNOWN = 'cost unknown';

/** A run's cost change in percent, or null when a model has no known price (`price_known: false`). */
export function runCostPct(run: { cost_delta_pct: number; price_known?: boolean }): number | null {
  return run.price_known === false ? null : run.cost_delta_pct;
}

/** `about the same cost` (|x| < 2) · `49% cheaper` · `48% pricier` · `cost unknown`. */
export function costWords(pct: number | null | undefined): string {
  if (!known(pct)) return COST_UNKNOWN;
  const r = round(pct, 0);
  if (Math.abs(r) < 2) return 'about the same cost';
  return r < 0 ? `${Math.abs(r)}% cheaper` : `${r}% pricier`;
}

/** Cost words inside a sentence: `49% cheaper` · `costs 48% more` · `about the same cost` · `cost unknown`. */
export function costPhrase(pct: number | null | undefined): string {
  if (!known(pct)) return COST_UNKNOWN;
  const r = round(pct, 0);
  if (Math.abs(r) < 2) return 'about the same cost';
  return r < 0 ? `${Math.abs(r)}% cheaper` : `costs ${r}% more`;
}

/** `saves about $276 a month` · `about $128 more a month` · `about the same cost` (|s| < 1) · `cost unknown`. */
export function moneyWords(savingUsd: number | null | undefined): string {
  if (!known(savingUsd)) return COST_UNKNOWN;
  if (Math.abs(savingUsd) < 1) return 'about the same cost';
  return savingUsd > 0 ? `saves about ${dollarsAbs(savingUsd)} a month` : `about ${dollarsAbs(savingUsd)} more a month`;
}

/** `about $1,748 a month`. */
export function aboutMonthly(usd: number): string {
  return `about ${dollarsAbs(usd)} a month`;
}

/**
 * A quality range in words, one decimal: both below zero `likely between 4.1 and 12.6 points worse`; straddling
 * `likely between 4.0 points worse and 0.1 points better`; both at or above zero `likely between 0.3 and 2.1 points better`.
 */
export function rangeWords(low: number, high: number): string {
  const a = round(low, 1);
  const b = round(high, 1);
  const f = (v: number) => Math.abs(v).toFixed(1);
  if (b < 0) return `likely between ${f(b)} and ${f(a)} points worse`;
  if (a < 0) return `likely between ${f(a)} points worse and ${f(b)} points better`;
  return `likely between ${f(a)} and ${f(b)} points better`;
}

/** Whole days from one date to another, by UTC calendar day: 2026-12-04 → 2027-01-28 is 55. */
export function daysLeft(fromIso: string, toIso: string): number {
  const d = (s: string) => Date.parse(`${s.slice(0, 10)}T00:00:00Z`);
  return Math.round((d(toIso) - d(fromIso)) / 86_400_000);
}
