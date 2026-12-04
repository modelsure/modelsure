import { describe, expect, it } from 'vitest';
import type { CaptureSettings, Source } from '@fixtures/types';
import { bodiesPerDay, captureEffect, dailyCap, fmtCountChange, keepSentence, keptPerDay, parseCount, parseRate, rateText } from './captureModel';
import { FILE_SNIPPET, codeRuns, connectStatus, defaultVia, ingestBase, liveSnippet, maskKey, pingSnippet, sdkSnippet } from './connectModel';
import { coverage, fmtBits, fmtRunAt, freshnessStatus, sortLive, workloadNameProblem } from './liveModel';

const cloud = { mode: 'cloud' as const, ingest_url: 'https://ingest.us.modelsure.dev/ingest/v1/traces' };
const self = { mode: 'self_hosted' as const, ingest_url: 'http://modelsure:4318/ingest/v1/traces' };
const RETIRED = /MODELSURE_INGEST_KEY|MODELSURE_OTLP_TOKEN|MODELSURE_INGEST_TOKEN|modelsure sources|modelsure init|modelsure login/;

describe('connect snippets', () => {
  it('derives the base URL senders are given from the API\'s ingest_url', () => {
    expect(ingestBase(cloud.ingest_url)).toBe('https://ingest.us.modelsure.dev');
    expect(ingestBase(self.ingest_url)).toBe('http://modelsure:4318');
    expect(ingestBase('http://localhost:4318/v1/traces')).toBe('http://localhost:4318');
    expect(ingestBase('https://app.modelsure.dev/otlp/v1/traces/')).toBe('https://app.modelsure.dev');
  });
  it('LiteLLM uses the generic_api callback, posting to /ingest/v1/litellm with the key', () => {
    const s = liveSnippet('litellm', cloud, null);
    expect(s.code).toBe('GENERIC_LOGGER_ENDPOINT="https://ingest.us.modelsure.dev/ingest/v1/litellm"\nGENERIC_LOGGER_HEADERS="Authorization=Bearer <connection key>"\n');
    expect(s.before.join(' ')).toContain('"generic_api"');
    expect(s.after.join(' ')).toContain('`workload:<name>`');
    expect(liveSnippet('litellm', cloud, 'msk_abc').code).toContain('Bearer msk_abc"');
  });
  it('self-hosted snippets say no key is needed on the same machine, and how to make one', () => {
    expect(liveSnippet('litellm', self, null).after.join(' ')).toContain('`modelsure keys create`');
    expect(liveSnippet('litellm', cloud, null).after.join(' ')).not.toContain('keys create');
  });
  it('OpenTelemetry without a Collector points the app\'s trace exporter at /v1/traces', () => {
    const s = liveSnippet('otel', self, null);
    expect(s.code).toBe('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="http://modelsure:4318/v1/traces"\nOTEL_EXPORTER_OTLP_TRACES_HEADERS="Authorization=Bearer <connection key>"\n');
  });
  it('OpenTelemetry with a Collector fans out to a second exporter on the base URL (docs/13 §2.1)', () => {
    const s = liveSnippet('otel', self, 'msk_abc', 'yes');
    expect(s.code).toContain('otlphttp/modelsure:\n    endpoint: http://modelsure:4318   # the Collector adds /v1/traces');
    expect(s.code).toContain('Authorization: "Bearer ${env:MODELSURE_API_KEY}"');
    expect(s.code).toContain('exporters: [otlphttp/your-current-backend, otlphttp/modelsure]');
    expect(s.code).not.toContain('encoding');
    expect(s.before.join(' ')).toContain('`MODELSURE_API_KEY="msk_abc"`');
  });
  it('the SDK reads MODELSURE_ENDPOINT (the base URL) and MODELSURE_API_KEY', () => {
    const s = liveSnippet('sdk', cloud, null);
    expect(s.code).toBe('MODELSURE_ENDPOINT="https://ingest.us.modelsure.dev"\nMODELSURE_API_KEY="<connection key>"\n');
    expect(s.after.join(' ')).toContain('`import modelsure; modelsure.init()`');
    expect(sdkSnippet('http://localhost:4318', 'k', 'typescript').after.join(' ')).toContain('`import { init } from "modelsure"; init();`');
  });
  it('never shows variables or commands the product does not have', () => {
    for (const v of ['litellm', 'otel', 'sdk'] as const) for (const sub of ['yes', 'no'] as const) for (const d of [cloud, self]) {
      const s = liveSnippet(v, d, null, sub);
      expect([...s.before, s.code, ...s.after].join('\n')).not.toMatch(RETIRED);
    }
    expect(FILE_SNIPPET.code).toBe('modelsure import traces.jsonl\n');
  });
  it('the ping is one tagged OTLP request to /ingest/v1/traces with the key', () => {
    const p = pingSnippet(cloud.ingest_url, 'msk_abc');
    expect(p.code).toContain('"https://ingest.us.modelsure.dev/ingest/v1/traces"');
    expect(p.code).toContain('modelsure-ping');
    expect(p.code).toContain('Bearer msk_abc');
  });
  it('masks a key after it was shown', () => {
    expect(maskKey(`msk_${'ab'.repeat(16)}`)).toBe('msk_ab…abab');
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
