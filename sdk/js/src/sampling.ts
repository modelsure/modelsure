/**
 * Decide, inside the app, which requests keep their prompt and answer.
 *
 * Every request is counted and sent as metadata. Only a share keeps its body, and two limits decide
 * the share, the smaller winning: at most `rate` of traffic, and at most `dailyCap` bodies per
 * workload per UTC day. The sampler spreads the cap across the day: it estimates the workload's
 * daily volume (yesterday's count, or today's pace so far, whichever is larger) and keeps each
 * request with probability `min(rate, dailyCap / volume)`, with the cap as a hard stop. A spike
 * raises the estimate and lowers the probability, so spikes do not raise what is stored.
 *
 * The decision is a salted hash of the request's key (the trace id when there is one), so all spans
 * of one trace agree. This mirrors `modelsure.sdk.sampling` in the Python SDK.
 */

export const SECONDS_PER_DAY = 86_400;
const MIN_ELAPSED = 1 / 24;
const MAX_WORKLOADS = 10_000;

interface Day {
  day: number;
  seen: number;
  kept: number;
  seenYesterday: number;
}

export class BodySampler {
  readonly rate: number;
  readonly dailyCap: number;
  private readonly days = new Map<string, Day>();
  private readonly clock: () => number;
  private readonly salt: number;

  /** `clock` returns seconds since the epoch. */
  constructor(rate: number, dailyCap: number, options: { clock?: () => number; salt?: number } = {}) {
    this.rate = Math.min(Math.max(rate, 0), 1);
    this.dailyCap = Math.max(dailyCap, 0);
    this.clock = options.clock ?? (() => Date.now() / 1000);
    this.salt = options.salt ?? Math.floor(Math.random() * 2 ** 32);
  }

  /** Count one request for `workload` and say whether its body is kept. */
  keep(workload: string, key: string): boolean {
    const now = this.clock();
    const today = Math.floor(now / SECONDS_PER_DAY);
    const state = this.roll(workload, today);
    state.seen += 1;
    if (this.rate <= 0 || state.kept >= this.dailyCap) return false;
    const elapsed = Math.max((now - today * SECONDS_PER_DAY) / SECONDS_PER_DAY, MIN_ELAPSED);
    const volume = Math.max(state.seenYesterday, state.seen / elapsed);
    const probability = Math.min(this.rate, this.dailyCap / volume);
    if (unit(key, this.salt) >= probability) return false;
    state.kept += 1;
    return true;
  }

  private roll(workload: string, today: number): Day {
    const state = this.days.get(workload);
    if (state && state.day === today) return state;
    const seenYesterday = state && state.day === today - 1 ? state.seen : 0;
    if (!state && this.days.size >= MAX_WORKLOADS) {
      const oldest = this.days.keys().next().value;
      if (oldest !== undefined) this.days.delete(oldest);
    }
    const fresh: Day = { day: today, seen: 0, kept: 0, seenYesterday };
    this.days.delete(workload);
    this.days.set(workload, fresh);
    return fresh;
  }
}

/** A uniform number in [0, 1) from a string and a salt. */
export function unit(key: string, salt: number): number {
  return hash53(key, salt) / 2 ** 53;
}

/** cyrb53: a small, well-mixed 53-bit string hash. Not for security; the salt is per process. */
export function hash53(key: string, salt: number): number {
  let h1 = 0xdeadbeef ^ salt;
  let h2 = 0x41c6ce57 ^ salt;
  for (let i = 0; i < key.length; i++) {
    const ch = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}
