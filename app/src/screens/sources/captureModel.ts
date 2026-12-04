// Sources · Capture: what a change to sampling or storage does, in records, before it is saved (v2 spec §3.3).
// docs/13 §2.4: a daily capture cap per workload plus a maximum share of traffic, whichever keeps fewer.
// Sampling changes what is stored, never what runs spend: runs replay frozen benches.
import type { CaptureSettings } from '@fixtures/types';
import { MINUS, fmtCount } from '../../lib/format';

/** `5` or `5%` or `12.5` → 0.05 / 0.125. Empty or outside 0–100 is NaN. */
export function parseRate(text: string): number {
  const t = text.trim().replace(/%$/, '').trim();
  if (!t) return NaN;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? Math.round(n * 1000) / 100000 : NaN;
}

/** 0.05 → `5`, 0.125 → `12.5` (for an input field). */
export function rateText(share: number): string {
  const pct = Math.round(share * 1000) / 10;
  return Number.isInteger(pct) ? String(pct) : pct.toFixed(1);
}

/** Positive whole number, or NaN. Empty is null (no cap). */
export function parseCount(text: string): number | null {
  const t = text.trim().replace(/,/g, '');
  if (!t) return null;
  const n = Number(t);
  return Number.isInteger(n) && n > 0 ? n : NaN;
}

/** docs/13 §2.4: the daily capture cap per workload and the maximum share of traffic, by default. */
export const DEFAULT_DAILY_CAP = 200;
export const DEFAULT_MAX_SHARE = 0.05;
/** Average size of one request kept in full (prompt and answer), for the bandwidth estimate. */
export const AVG_KEPT_KB = 15;

/** The daily capture cap in effect: the saved one, else the default. */
export function dailyCap(c: Pick<CaptureSettings, 'max_bodies_per_workload_per_day'>): number {
  const n = c.max_bodies_per_workload_per_day;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : DEFAULT_DAILY_CAP;
}

/** Requests kept in full a day for one workload: at most `share` of its traffic and at most `cap`. */
export function keptPerDay(perDay: number, share: number, cap: number | null = null): number {
  const bySh = Math.round(perDay * share);
  return cap === null ? bySh : Math.min(cap, bySh);
}

/** Full requests a day for one workload. Paused workloads store none (metadata continues). */
export function bodiesPerDay(w: Pick<CaptureSettings['workloads'][number], 'records_per_day' | 'sample_rate' | 'paused'>, cap: number | null = null): number {
  return w.paused ? 0 : keptPerDay(w.records_per_day, w.sample_rate, cap);
}

const roundKept = (n: number) => (n >= 1000 ? Math.round(n / 100) * 100 : n >= 100 ? Math.round(n / 10) * 10 : Math.round(n));

/** "At your traffic (45,000 a day), keeps about 1,200 requests a day (about 18 MB a day). The rest are counted, not stored." */
export function keepSentence(trafficPerDay: number, kept: number): string {
  const mb = (kept * AVG_KEPT_KB) / 1000;
  const size = mb < 1 ? 'under 1 MB a day' : `about ${fmtCount(Math.round(mb))} MB a day`;
  return `At your traffic (${fmtCount(roundKept(trafficPerDay))} a day), keeps about ${fmtCount(roundKept(kept))} requests a day (${size}). The rest are counted, not stored.`;
}

export interface CaptureEffect {
  perDayBefore: number;
  perDayAfter: number;
  /** Bodies held once retention has cycled: bodies a day × retention days. Bench cases are kept on top of this. */
  steadyAfter: number;
  /** Days until the cap is reached from what is stored now, at the new rate; null when it is never reached. */
  daysToCap: number | null;
  /** Whether the steady state sits above the cap (oldest bodies not in a bench are then deleted first). */
  overCap: boolean;
  changed: boolean;
}

export function captureEffect(before: CaptureSettings, after: CaptureSettings): CaptureEffect {
  const sum = (c: CaptureSettings) => c.workloads.reduce((n, w) => n + bodiesPerDay(w, dailyCap(c)), 0);
  const perDayBefore = sum(before);
  const perDayAfter = sum(after);
  const steadyAfter = perDayAfter * after.retention_days;
  const cap = after.max_stored_bodies;
  const overCap = cap !== null && steadyAfter > cap;
  const room = cap === null ? null : Math.max(0, cap - after.stored_bodies);
  const daysToCap = room === null || !overCap || perDayAfter === 0 ? null : Math.ceil(room / perDayAfter);
  const changed = JSON.stringify(before) !== JSON.stringify(after);
  return { perDayBefore, perDayAfter, steadyAfter, daysToCap, overCap, changed };
}

/** A change in a count, signed, with thousands separators: `+13,465`, `−709`, `0`. */
export function fmtCountChange(d: number): string {
  const r = Math.round(d);
  return r === 0 ? '0' : `${r > 0 ? '+' : MINUS}${fmtCount(Math.abs(r))}`;
}
