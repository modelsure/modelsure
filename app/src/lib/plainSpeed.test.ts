import { describe, expect, it } from 'vitest';
import type { LatencySummary, SignOff } from '@fixtures/types';
import {
  costSpeed, fmtMs, hintText, pooledReviewsWords, rateLimitSentence, speedFlag, speedFlagShort, speedNumbers, speedWords,
  tokenCountSentence, verificationText,
} from './plain';
import { NEVER_TERMS, TERMS } from './terms';
import { EXPORT_FORMATS, decisionExport } from './exportFormats';
import { RECORD_TITLE, buildValidationRecord } from './validationRecord';

const lat = (o: Partial<LatencySummary> = {}): LatencySummary => ({
  ttft_p50_ms: 240, ttft_p95_ms: 520, total_p50_ms: 1200, total_p95_ms: 2600, tps_p50: 85.4,
  delta_ttft_p95_ms: -310, delta_total_p95_ms: -400, exceeds_slo: false, ...o,
});
const noLimit = { latency_slo_ttft_ms: null, latency_slo_total_ms: null };

describe('speed beside cost (docs/13 §3.1)', () => {
  it('formats durations', () => {
    expect(fmtMs(310)).toBe('310 ms');
    expect(fmtMs(-1400)).toBe('1.4 s');
    expect(fmtMs(12400)).toBe('12 s');
  });
  it('"42% cheaper · 310 ms faster"', () => {
    expect(costSpeed(-42, lat(), noLimit)).toBe('42% cheaper · 310 ms faster');
  });
  it('"55% cheaper · 1.4 s slower (over your 800 ms limit)"', () => {
    const l = lat({ ttft_p95_ms: null, ttft_p50_ms: null, delta_ttft_p95_ms: null, total_p95_ms: 2200, delta_total_p95_ms: 1400, exceeds_slo: true });
    expect(costSpeed(-55, l, { latency_slo_ttft_ms: null, latency_slo_total_ms: 800 })).toBe('55% cheaper · 1.4 s slower (over your 800 ms limit)');
  });
  it('uses the limit\'s own figure and says the same speed under 50 ms', () => {
    expect(speedWords(lat({ delta_ttft_p95_ms: 30 }), noLimit)).toBe('about the same speed');
    expect(speedWords(lat({ delta_ttft_p95_ms: -310, delta_total_p95_ms: 900 }), { latency_slo_ttft_ms: null, latency_slo_total_ms: 4000 })).toBe('900 ms slower');
  });
  it('cost words alone when speed was not measured', () => {
    expect(costSpeed(-42, undefined, noLimit)).toBe('42% cheaper');
  });
  it('flags a switch over the speed limit, and only a switch', () => {
    const run = { verdict: 'switch' as const, latency: lat({ ttft_p95_ms: 900, delta_ttft_p95_ms: 380, exceeds_slo: true }) };
    const w = { latency_slo_ttft_ms: 600, latency_slo_total_ms: null };
    expect(speedFlag(run, w)).toBe('Good enough on quality, but too slow for your 600 ms limit');
    expect(speedFlagShort(run, w)).toBe('too slow for your 600 ms limit');
    expect(speedFlag({ ...run, verdict: 'not_enough_evidence' }, w)).toBeNull();
    expect(speedFlag({ verdict: 'switch', latency: lat() }, w)).toBeNull();
  });
  it('flags a switch whose rate-limit check is exceeded', () => {
    const run = { verdict: 'switch' as const, quota_check: { peak_tpm: 1_400_000, endpoint_tpm_limit: 1_000_000, status: 'exceeds' as const } };
    expect(speedFlag(run, noLimit)).toBe('Good enough on quality, but your peak traffic is over its rate limit');
  });
  it('full figures for Show the numbers', () => {
    expect(speedNumbers(lat(), { latency_slo_ttft_ms: 600, latency_slo_total_ms: null }, { ttft_p95_ms: 830, total_p95_ms: 3000 })).toEqual([
      'Time to first word: typical 240 ms, slowest 5% 520 ms; your current model 830 ms.',
      'Whole answer: typical 1.2 s, slowest 5% 2.6 s; your current model 3.0 s.',
      'Writes about 85 tokens a second.',
      'Speed limit: 600 ms to first word, slowest 5%.',
    ]);
  });
});

describe('rate-limit check (docs/13 §3.2)', () => {
  it('says nothing when it fits', () => {
    expect(rateLimitSentence({ peak_tpm: 10, endpoint_tpm_limit: 100, status: 'ok' })).toBeNull();
    expect(rateLimitSentence(undefined)).toBeNull();
  });
  it('exceeds', () => {
    expect(rateLimitSentence({ peak_tpm: 1_400_000, endpoint_tpm_limit: 1_000_000, status: 'exceeds' }))
      .toBe("Rate-limit check: your peak traffic, 1.4 million tokens a minute, is over this model's limit of 1 million a minute. Ask the provider for a higher limit or reserved capacity before switching.");
  });
  it('tight', () => {
    expect(rateLimitSentence({ peak_tpm: 800_000, endpoint_tpm_limit: 1_000_000, status: 'tight' }))
      .toBe("Rate-limit check: your peak traffic, 800,000 tokens a minute, uses 80% of this model's limit of 1 million a minute. Ask the provider for more room before switching.");
  });
});

describe('cost intelligence (docs/13 §4)', () => {
  it('token count difference with a lower list price', () => {
    expect(tokenCountSentence(1.6, 20, { input_price_per_m: 0.75 }, { input_price_per_m: 1 }))
      .toBe('List price is 25% lower per million tokens, but this model uses 1.6× as many tokens on your traffic: net 20% pricier.');
  });
  it('token count difference otherwise, and nothing under 1.2×', () => {
    expect(tokenCountSentence(1.3, 10, { input_price_per_m: 1 }, { input_price_per_m: 1 })).toBe('This model uses 1.3× as many tokens as your current model on the same test cases.');
    expect(tokenCountSentence(1.19, 10, { input_price_per_m: 1 }, { input_price_per_m: 1 })).toBeNull();
    expect(tokenCountSentence(undefined, 10, { input_price_per_m: 1 }, { input_price_per_m: 1 })).toBeNull();
  });
  it('a hint keeps its summary and states the monthly figure', () => {
    expect(hintText({ summary: '3 workloads can use the Batch API for half price without changing models', estimated_monthly_saving_usd: 3800 }))
      .toEqual({ text: '3 workloads can use the Batch API for half price without changing models.', money: 'saves about $3,800 a month' });
    expect(hintText({ summary: 'Uses more tokens.', estimated_monthly_saving_usd: null }).money).toBeNull();
  });
});

describe('after a decision, pooled reviews (docs/13 §2.5, §5.1)', () => {
  it('post-switch check', () => {
    expect(verificationText({ status: 'verified', summary: 'Verified 3 days after the move: check failures, speed and spend match the benchmark' }))
      .toEqual({ head: 'Verified after the move', text: 'Verified 3 days after the move: check failures, speed and spend match the benchmark.' });
    expect(verificationText({ status: 'prediction_missed', summary: 'x.' }).head).toBe('Live results differ from the benchmark');
  });
  it('pooled reviews', () => {
    expect(pooledReviewsWords(8, 112)).toBe('Checked against 8 direct reviews and 112 reviews from similar workloads');
  });
});

describe('glossary (docs/13 §6.3)', () => {
  it('has the six new terms', () => {
    expect(TERMS.first_word_time.label).toBe('time to first word (slowest 5%)');
    for (const id of ['speed_limit', 'rate_limit_check', 'token_count_difference', 'cloud_commitment', 'daily_capture_cap'] as const) expect(TERMS[id]).toBeTruthy();
  });
});

const so: SignOff = {
  id: 'so-1', snapshot_id: 'snap', plan_id: 'p', approver: 'lead.a', recorded_at: '2026-12-02T10:00:00Z', note: '',
  moves: [{ workload_id: 'support-triage', from_contender_id: 'a', to_contender_id: 'b', run_id: 'r1', verdict: 'switch', least_bad: false }],
  diff_format: 'litellm', diff_sha256: 'f'.repeat(64), verification: { status: 'verified', checked_at: '2026-12-05T00:00:00Z', summary: 'ok' },
};
const contenders = [
  { id: 'a', model_id: 'gpt-5', provider: 'openai', endpoint_kind: 'openai', endpoint: 'x' },
  { id: 'b', model_id: 'gpt-5-mini', provider: 'openai', endpoint_kind: 'openai', endpoint: 'x' },
] as unknown as Parameters<typeof decisionExport>[1]['contenders'];

const RETIRED = /\b(TTFT|p95|SLO|tokenizer tax|PTU|compliant|certified)\b/i;

describe('export and validation record (docs/13 §2.5, §5.2)', () => {
  it('every ready or template format produces text from the model ids; coming formats produce none', () => {
    for (const f of EXPORT_FORMATS) {
      const t = decisionExport(f.id, { signOff: so, contenders });
      if (f.status === 'coming') expect(t).toBeNull();
      else {
        expect(t).toContain('gpt-5-mini');
        expect(t).not.toMatch(RETIRED);
      }
    }
    expect(decisionExport('litellm', { signOff: so, contenders })).toContain('+      model: openai/gpt-5-mini');
  });
  it('builds a hashed record that never claims certification', async () => {
    const rec = await buildValidationRecord({ signOff: so, snapshot: null, benches: [], workloads: [], contenders, generatedAt: '2026-12-04' });
    expect(rec.title).toBe(RECORD_TITLE);
    expect(rec.manifest.parts.map((p) => p.name)).toContain('post-switch.json');
    expect(rec.manifest.parts.every((p) => /^[0-9a-f]{64}$/.test(p.sha256))).toBe(true);
    expect(JSON.stringify(rec)).not.toMatch(/compliant|certified/i);
  });
  it('new strings avoid the retired words', () => {
    const all = [costSpeed(-42, lat(), noLimit), speedFlag({ verdict: 'switch', latency: lat({ exceeds_slo: true }) }, { latency_slo_ttft_ms: 600, latency_slo_total_ms: null }) ?? '',
      ...speedNumbers(lat(), { latency_slo_ttft_ms: 600, latency_slo_total_ms: null }), pooledReviewsWords(8, 112)];
    for (const s of all) {
      expect(s).not.toMatch(RETIRED);
      for (const w of NEVER_TERMS) expect(s.toLowerCase()).not.toContain(w.toLowerCase());
    }
  });
});
