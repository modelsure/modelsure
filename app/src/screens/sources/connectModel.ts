// Sources · Connect: the exact snippet per way in and deployment mode, as the docs' quickstart and connect
// pages give them (v2 spec §3.2, §5.3), and the status line for each. Pure.
import type { Deployment, Source } from '@fixtures/types';
import type { ConnectVia } from '../../lib/href';
import { fmtAgo, fmtDateTime, plural } from '../../lib/format';

export type LiveVia = Exclude<ConnectVia, 'file'>;
export const LIVE_VIAS: { id: LiveVia; label: string; mono: boolean }[] = [
  { id: 'litellm', label: 'LiteLLM', mono: false },
  { id: 'otel', label: 'OpenTelemetry', mono: false },
  { id: 'sdk', label: 'modelsure.init()', mono: true },
];

export function asVia(v: string | null): ConnectVia | null {
  return v === 'file' || v === 'litellm' || v === 'otel' || v === 'sdk' ? v : null;
}

/** Source kinds each way in produces. */
export const KINDS: Record<ConnectVia, Source['kind'][]> = {
  file: ['file'],
  litellm: ['litellm-callback'],
  otel: ['otlp'],
  sdk: ['sdk-init'],
};

/** What fills the key slot until a key exists. */
export function keyPlaceholder(mode: Deployment['mode']): string {
  return mode === 'cloud' ? '<connection key>' : '<your MODELSURE_OTLP_TOKEN>';
}

/** `https://app.modelsure.dev/otlp/v1/traces` → `https://app.modelsure.dev/otlp` (OTLP exporters add `/v1/traces`). */
export function otlpBase(ingestUrl: string): string {
  return ingestUrl.replace(/\/v1\/traces\/?$/, '');
}

export interface Snippet {
  /** Numbered steps before and after the snippet; inline code is written between backticks. */
  before: string[];
  title: string;
  code: string;
  after: string[];
}

/**
 * The one question each live way in asks first (docs/13 §2.1), so an existing OpenTelemetry setup is never overwritten.
 * LiteLLM: already sending OpenTelemetry somewhere? Then the `generic_api` callback (or a bucket import); else the `otel` callback.
 * OpenTelemetry: already running a Collector? Then a second exporter in the Collector; else `modelsure.init()` as a second exporter.
 */
export type SubChoice = 'yes' | 'no';
export const SUB_QUESTION: Partial<Record<LiveVia, string>> = {
  litellm: 'Already use OpenTelemetry?',
  otel: 'Already have an OTel Collector?',
};

/** `https://app.modelsure.dev/otlp/v1/traces` → `https://app.modelsure.dev/ingest/v1/litellm`. */
export function litellmWebhook(ingestUrl: string): string {
  try {
    return `${new URL(ingestUrl).origin}/ingest/v1/litellm`;
  } catch {
    return '/ingest/v1/litellm';
  }
}

const KEEP_OTEL = 'Your `OTEL_EXPORTER_OTLP_ENDPOINT` and the exporter you have stay as they are.';

function initSnippet(d: Pick<Deployment, 'ingest_url'>, k: string): Snippet {
  return {
    before: ['`pip install modelsure` or `npm install modelsure`.', 'Call `modelsure.init()` once at startup, before the first model client is created.'],
    title: 'app environment',
    code: `MODELSURE_ENDPOINT="${d.ingest_url}"\nMODELSURE_INGEST_KEY="${k}"\nOTEL_SERVICE_NAME="your-service"\n`,
    after: [`\`modelsure.init()\` adds a second exporter that sends a copy to ModelSure. ${KEEP_OTEL} Deploy and let some traffic through.`],
  };
}

/**
 * The one snippet to copy for a live way in. `key` is the ingest key when one was just created. `sub` answers
 * SUB_QUESTION for LiteLLM and OpenTelemetry; it defaults to 'no'.
 */
export function liveSnippet(via: LiveVia, d: Pick<Deployment, 'mode' | 'ingest_url'>, key: string | null, sub: SubChoice = 'no'): Snippet {
  const k = key ?? keyPlaceholder(d.mode);
  const cloud = d.mode === 'cloud';
  switch (via) {
    case 'litellm':
      return sub === 'yes'
        ? {
            before: ['In the proxy\'s `config.yaml`, add `"generic_api"` to `litellm_settings.callbacks`. Keep `"otel"` and every callback you have.'],
            title: 'LiteLLM environment',
            code: `GENERIC_LOGGER_ENDPOINT="${litellmWebhook(d.ingest_url)}"\nGENERIC_LOGGER_HEADERS="Authorization=Bearer ${k}"\n`,
            after: ['Restart the proxy. Your OpenTelemetry destination keeps getting everything it gets today. Already write logs to S3 or GCS? Import from the bucket instead.'],
          }
        : {
            before: ['In the proxy\'s `config.yaml`, add `"otel"` to `litellm_settings.callbacks`. Keep any callbacks you already have.'],
            title: 'LiteLLM environment',
            code: `OTEL_EXPORTER="otlp_http"\nOTEL_ENDPOINT="${d.ingest_url}"\nOTEL_HEADERS="Authorization=Bearer ${k}"\n`,
            after: [cloud ? 'Restart the proxy and let some traffic through.' : 'Restart the proxy. Leave out `OTEL_HEADERS` when both run on one machine and ModelSure binds to localhost.'],
          };
    case 'otel':
      return sub === 'yes'
        ? {
            before: ['Add a second exporter to your Collector config and list it in the traces pipeline, next to the exporter you have.'],
            title: 'Collector config',
            code: collectorYaml(d.ingest_url, k),
            after: ['Restart the Collector. Your current exporter keeps getting everything it gets today. Turn on message content capture in your app if it is off.'],
          }
        : initSnippet(d, k);
    case 'sdk':
      return initSnippet(d, k);
  }
}

/** The non-destructive Collector fan-out (docs/13 §2.1). */
export function collectorYaml(ingestUrl: string, key: string): string {
  return [
    'exporters:',
    '  otlphttp/modelsure:',
    `    endpoint: "${otlpBase(ingestUrl)}"`,
    '    headers:',
    `      Authorization: "Bearer ${key}"`,
    'service:',
    '  pipelines:',
    '    traces:',
    '      exporters: [your_existing_exporter, otlphttp/modelsure]',
    '',
  ].join('\n');
}

/** One tagged test request (`modelsure-ping`) to see the connection work before deploying (docs/13 §2.2). */
export function pingSnippet(ingestUrl: string, key: string): { title: string; code: string } {
  const span = '{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"modelsure-ping"}}]},'
    + '"scopeSpans":[{"spans":[{"traceId":"5b8efff798038103d269b633813fc60c","spanId":"eee19b7ec3c1b174","name":"modelsure-ping",'
    + '"startTimeUnixNano":"1","endTimeUnixNano":"2"}]}]}]}';
  return {
    title: 'terminal',
    code: `curl -sS -X POST "${ingestUrl}" \\\n  -H "Authorization: Bearer ${key}" \\\n  -H "Content-Type: application/json" \\\n  -d '${span}'\n`,
  };
}

/** Try with a file: the command for each mode. */
export function fileSnippet(d: Pick<Deployment, 'mode' | 'app_url'>): { title: string; code: string } {
  return d.mode === 'cloud'
    ? { title: 'terminal', code: `modelsure login --url ${d.app_url}\nmodelsure import traces.jsonl\n` }
    : { title: 'terminal', code: 'modelsure import traces.jsonl\n' };
}

export interface ConnectStatus {
  state: 'waiting' | 'connected' | 'imported';
  /** One line, figures in it. */
  line: string;
  source: Source | null;
}

/**
 * `Waiting for the first request`, then `First request 2026-11-20 06:00 UTC · 1,559,934 requests · 6 workloads found`.
 * With no workload yet, says that workloads are found from 100 requests.
 */
export function connectStatus(via: ConnectVia, sources: Source[], workloadsBySource: Map<string, number>, asOf: string): ConnectStatus {
  const mine = sources.filter((s) => KINDS[via].includes(s.kind)).sort((a, b) => a.connected_at.localeCompare(b.connected_at));
  const s = mine[0];
  if (!s) return { state: 'waiting', line: via === 'file' ? 'No file imported yet' : 'Waiting for the first request', source: null };
  const records = mine.reduce((n, x) => n + x.records_ingested, 0);
  const wl = mine.reduce((n, x) => n + (workloadsBySource.get(x.id) ?? 0), 0);
  const found = wl ? `${plural(wl, 'workload')} found` : 'workloads are found from 100 requests';
  if (via === 'file' || s.status === 'imported') {
    return { state: 'imported', line: `Imported ${fmtDateTime(s.connected_at)} · ${plural(records, 'request')} · ${found}`, source: s };
  }
  const last = mine.map((x) => x.last_seen_at).sort().at(-1)!;
  return {
    state: 'connected',
    line: `First request ${fmtDateTime(s.connected_at)} · ${plural(records, 'request')} · last ${fmtAgo(last, asOf)} · ${found}`,
    source: s,
  };
}

/** The way in to open by default: the first live one already connected, else LiteLLM. */
export function defaultVia(sources: Source[]): LiveVia {
  for (const v of LIVE_VIAS) if (sources.some((s) => KINDS[v.id].includes(s.kind))) return v.id;
  return 'litellm';
}

/**
 * A new ingest key, shown once. Random, 32 hex characters after the prefix. The API that stores it is not in
 * the v2 data contract yet; the screen generates it so the snippet can be copied with the real value.
 */
export function newIngestKey(rand: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  return `msi_${[...rand(16)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** `msi_3f…a1f9`: how a key is shown after it was created. */
export function maskKey(key: string): string {
  return key.length > 12 ? `${key.slice(0, 6)}…${key.slice(-4)}` : key;
}

/** Splits text on backticks into plain and code runs. */
export function codeRuns(text: string): { code: boolean; text: string }[] {
  return text.split('`').map((t, i) => ({ code: i % 2 === 1, text: t })).filter((r) => r.text);
}
