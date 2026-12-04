import { describe, expect, it } from 'vitest';
import type { CaptureSettings, Source } from '@fixtures/types';
import { bodiesPerDay, captureEffect, dailyCap, fmtCountChange, keepSentence, keptPerDay, parseCount, parseRate, rateText } from './captureModel';
import { codeRuns, connectStatus, defaultVia, fileSnippet, liveSnippet, maskKey, newIngestKey, otlpBase, pingSnippet } from './connectModel';
import { coverage, fmtBits, fmtRunAt, freshnessStatus, sortLive, workloadNameProblem } from './liveModel';

const cloud = { mode: 'cloud' as const, ingest_url: 'https://app.modelsure.dev/otlp/v1/traces', app_url: 'https://app.modelsure.dev' };
const self = { mode: 'self_hosted' as const, ingest_url: 'http://modelsure:4318/v1/traces', app_url: 'http://modelsure:4000' };

describe('connect snippets', () => {
  it('LiteLLM on Cloud is the three env vars of spec §5.3', () => {
    expect(liveSnippet('litellm', cloud, null).code).toBe(
      'OTEL_EXPORTER="otlp_http"\nOTEL_ENDPOINT="https://app.modelsure.dev/otlp/v1/traces"\nOTEL_HEADERS="Authorization=Bearer <connection key>"\n');
  });
  it('puts a created key into the snippet and the self-hosted token placeholder otherwise', () => {
    expect(liveSnippet('litellm', cloud, 'msi_abc').code).toContain('Bearer msi_abc"');
    expect(liveSnippet('litellm', self, null).code).toContain('Bearer <your MODELSURE_OTLP_TOKEN>');
  });
  it('OTel without a Collector adds modelsure.init() as a second exporter and never sets OTEL_EXPORTER_OTLP_ENDPOINT', () => {
    expect(otlpBase(cloud.ingest_url)).toBe('https://app.modelsure.dev/otlp');
    const s = liveSnippet('otel', self, null);
    expect(s.code).toContain('MODELSURE_ENDPOINT="http://modelsure:4318/v1/traces"');
    expect(s.code).toContain('MODELSURE_INGEST_KEY="<your MODELSURE_OTLP_TOKEN>"');
    for (const v of ['litellm', 'otel', 'sdk'] as const) for (const sub of ['yes', 'no'] as const) {
      expect(liveSnippet(v, cloud, null, sub).code).not.toContain('OTEL_EXPORTER_OTLP_ENDPOINT');
    }
  });
  it('OTel with a Collector fans out to a second exporter (docs/13 §2.1)', () => {
    const s = liveSnippet('otel', cloud, 'msi_abc', 'yes');
    expect(s.code).toContain('otlphttp/modelsure:\n    endpoint: "https://app.modelsure.dev/otlp"');
    expect(s.code).toContain('Authorization: "Bearer msi_abc"');
    expect(s.code).toContain('exporters: [your_existing_exporter, otlphttp/modelsure]');
  });
  it('LiteLLM that already uses OpenTelemetry gets the generic_api webhook', () => {
    const s = liveSnippet('litellm', cloud, 'msi_abc', 'yes');
    expect(s.code).toBe('GENERIC_LOGGER_ENDPOINT="https://app.modelsure.dev/ingest/v1/litellm"\nGENERIC_LOGGER_HEADERS="Authorization=Bearer msi_abc"\n');
    expect(s.before.join(' ')).toContain('generic_api');
  });
  it('the ping is one tagged request with the key', () => {
    const p = pingSnippet(cloud.ingest_url, 'msi_abc');
    expect(p.code).toContain('modelsure-ping');
    expect(p.code).toContain('Bearer msi_abc');
  });
  it('modelsure.init() on Cloud reads MODELSURE_ENDPOINT and MODELSURE_INGEST_KEY', () => {
    const s = liveSnippet('sdk', cloud, null);
    expect(s.code).toContain('MODELSURE_ENDPOINT="https://app.modelsure.dev/otlp/v1/traces"');
    expect(s.code).toContain('MODELSURE_INGEST_KEY="<connection key>"');
  });
  it('file import logs in first on Cloud only', () => {
    expect(fileSnippet(cloud).code).toBe('modelsure login --url https://app.modelsure.dev\nmodelsure import traces.jsonl\n');
    expect(fileSnippet(self).code).toBe('modelsure import traces.jsonl\n');
  });
  it('keys are random, prefixed and masked', () => {
    const k = newIngestKey((n) => new Uint8Array(n).fill(171));
    expect(k).toBe(`msi_${'ab'.repeat(16)}`);
    expect(maskKey(k)).toBe('msi_ab…abab');
    expect(newIngestKey()).not.toBe(newIngestKey());
  });
  it('splits backticks into code runs', () => {
    expect(codeRuns('Add `"otel"` to `callbacks`.')).toEqual([
      { code: false, text: 'Add ' }, { code: true, text: '"otel"' }, { code: false, text: ' to ' }, { code: true, text: 'callbacks' }, { code: false, text: '.' },
    ]);
  });
});

const src = (o: Partial<Source>): Source => ({
  id: 's', kind: 'litellm-callback', name: 'gw', team_id: 't', status: 'connected', records_ingested: 1000, bodies_captured: 50,
  content_capture: 'sampled', sample_rate: 0.05, connected_at: '2026-11-20T06:00:00Z', last_seen_at: '2026-12-04T09:29:00Z', replay_gaps: [], ...o,
});

describe('connect status', () => {
  it('waits until a source of that kind exists', () => {
    expect(connectStatus('otel', [src({})], new Map(), '2026-12-04T09:30:00Z')).toMatchObject({ state: 'waiting', line: 'Waiting for the first request' });
  });
  it('says what was seen once connected', () => {
    const st = connectStatus('litellm', [src({ records_ingested: 1559934 })], new Map([['s', 6]]), '2026-12-04T09:30:00Z');
    expect(st.state).toBe('connected');
    expect(st.line).toBe('First request 2026-11-20 06:00 UTC · 1,559,934 requests · last 1m ago · 6 workloads found');
  });
  it('before any workload, says workloads are found from 100 records', () => {
    expect(connectStatus('litellm', [src({})], new Map(), '2026-12-04T09:30:00Z').line).toContain('workloads are found from 100 requests');
  });
  it('reports a file import', () => {
    const st = connectStatus('file', [src({ kind: 'file', status: 'imported', records_ingested: 4812 })], new Map([['s', 1]]), '2026-12-04T09:30:00Z');
    expect(st).toMatchObject({ state: 'imported', line: 'Imported 2026-11-20 06:00 UTC · 4,812 requests · 1 workload found' });
  });
  it('opens the connected way in by default', () => {
    expect(defaultVia([src({ kind: 'file' })])).toBe('litellm');
    expect(defaultVia([src({ kind: 'sdk-init' })])).toBe('sdk');
  });
});

describe('live', () => {
  it('gives coverage a Wilson interval on the bodies sampled today', () => {
    const c = coverage({ covers_pct: 92.6 }, 378);
    expect(c.n).toBe(378);
    expect(c.low).toBeGreaterThan(89);
    expect(c.high).toBeLessThan(95.5);
    expect(coverage({ covers_pct: 100 }, 0)).toEqual({ pct: 100, low: 0, high: 100, n: 0 });
  });
  it('derives status as the engine does', () => {
    expect(freshnessStatus(0.0069, 0.05)).toBe('current');
    expect(freshnessStatus(0.0343, 0.05)).toBe('drifting');
    expect(freshnessStatus(0.0751, 0.05)).toBe('refresh_proposed');
    expect(freshnessStatus(0.01, 0.05, 7.4)).toBe('refresh_proposed');
  });
  it('formats bits and run times', () => {
    expect(fmtBits(0.0751)).toBe('0.075');
    expect(fmtRunAt('2026-12-07T02:00:00Z')).toBe('Mon 2026-12-07 02:00 UTC');
  });
  it('lists proposed refreshes first, then drifting', () => {
    const f = (status: 'current' | 'drifting' | 'refresh_proposed') => ({ bench_id: 'b', checked_at: '', covers_pct: 99, js_divergence: 0, threshold: 0.05, status, proposed_bench_id: null, top_shift: null });
    const ws = [
      { workload_id: 'a', records_today: 9, bodies_today: 1, sample_rate: 0.05, freshness: f('current') },
      { workload_id: 'b', records_today: 1, bodies_today: 1, sample_rate: 0.05, freshness: f('refresh_proposed') },
      { workload_id: 'c', records_today: 5, bodies_today: 1, sample_rate: 0.05, freshness: f('drifting') },
    ];
    expect(sortLive(ws).map((w) => w.workload_id)).toEqual(['b', 'c', 'a']);
  });
  it('checks a new workload name', () => {
    expect(workloadNameProblem('fastag-recharge', ['loan-eligibility'])).toBeNull();
    expect(workloadNameProblem('live', [])).toBe('live is reserved. Pick another name.');
    expect(workloadNameProblem('Fastag Recharge', [])).toMatch(/^Use lower-case/);
    expect(workloadNameProblem('loan-eligibility', ['loan-eligibility'])).toMatch(/already a workload/);
  });
});

const capture = (rate: number, extra: Partial<CaptureSettings> = {}): CaptureSettings => ({
  default_sample_rate: 0.05, max_bodies_per_workload_per_day: 1_000_000, max_stored_bodies: 500000, stored_bodies: 100077, retention_days: 30, redact: true,
  workloads: [
    { workload_id: 'loan', sample_rate: rate, paused: false, records_per_day: 24616 },
    { workload_id: 'card', sample_rate: 0.05, paused: false, records_per_day: 14174 },
  ],
  ...extra,
});

describe('capture effect', () => {
  it('parses rates and counts as the fields hold them', () => {
    expect(parseRate('20')).toBe(0.2);
    expect(parseRate('12.5%')).toBe(0.125);
    expect(parseRate('101')).toBeNaN();
    expect(parseRate('')).toBeNaN();
    expect(rateText(0.05)).toBe('5');
    expect(rateText(0.125)).toBe('12.5');
    expect(parseCount('500,000')).toBe(500000);
    expect(parseCount('')).toBeNull();
    expect(parseCount('1.5')).toBeNaN();
    expect([13465, -709, 0].map(fmtCountChange)).toEqual(['+13,465', '−709', '0']);
  });
  it('counts bodies a day; paused stores none', () => {
    expect(bodiesPerDay({ records_per_day: 24616, sample_rate: 0.2, paused: false })).toBe(4923);
    expect(bodiesPerDay({ records_per_day: 24616, sample_rate: 0.2, paused: true })).toBe(0);
    expect(bodiesPerDay({ records_per_day: 24616, sample_rate: 0.2, paused: false }, 200)).toBe(200);
  });
  it('the daily capture cap defaults to 200 a workload and keeps whichever is fewer', () => {
    expect(dailyCap({})).toBe(200);
    expect(dailyCap({ max_bodies_per_workload_per_day: 50 })).toBe(50);
    expect(keptPerDay(45000, 0.05, 200)).toBe(200);
    expect(keptPerDay(1000, 0.05, 200)).toBe(50);
    const e = captureEffect(capture(0.2, { max_bodies_per_workload_per_day: undefined }), capture(0.2, { max_bodies_per_workload_per_day: undefined }));
    expect(e.perDayAfter).toBe(400);
  });
  it('says what is kept a day in plain words', () => {
    expect(keepSentence(45000, 1200)).toBe('At your traffic (45,000 a day), keeps about 1,200 requests a day (about 18 MB a day). The rest are counted, not stored.');
    expect(keepSentence(300, 15)).toContain('under 1 MB a day');
  });
  it('states the change in bodies a day and against the cap', () => {
    const e = captureEffect(capture(0.2), capture(1));
    expect(e.perDayBefore).toBe(4923 + 709);
    expect(e.perDayAfter).toBe(24616 + 709);
    expect(e.overCap).toBe(true);
    expect(e.daysToCap).toBe(Math.ceil((500000 - 100077) / (24616 + 709)));
    expect(e.changed).toBe(true);
    const same = captureEffect(capture(0.2), capture(0.2));
    expect(same).toMatchObject({ changed: false, overCap: false, daysToCap: null, steadyAfter: (4923 + 709) * 30 });
  });
});
