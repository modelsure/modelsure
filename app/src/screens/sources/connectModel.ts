// Sources · Connect: the exact snippet per way in and deployment mode, true to the receiver `modelsure serve` runs
// (v2 spec §3.2, §5.3), and the status line for each. Pure.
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
export const KEY_PLACEHOLDER = '<connection key>';

/** Self-hosted only: when the key may be left out. */
export const LOOPBACK_NOTE = 'On the machine ModelSure runs on, no key is needed. From anywhere else, create one here or with `modelsure keys create`.';

/**
 * The base URL senders are given: `http://host:4318/ingest/v1/traces` → `http://host:4318`. Every route hangs off it:
 * `/ingest/v1/requests` (SDKs), `/ingest/v1/litellm`, and `/v1/traces` (where OpenTelemetry exporters post).
 */
export function ingestBase(ingestUrl: string): string {
  return ingestUrl.replace(/\/+$/, '').replace(/(\/ingest|\/otlp)?\/v1\/traces$/, '');
}

export interface Snippet {
  /** Numbered steps before and after the snippet; inline code is written between backticks. */
  before: string[];
  title: string;
  code: string;
  after: string[];
}

/**
 * The one question OpenTelemetry asks first (docs/13 §2.1), so an existing setup is never overwritten: already
 * running a Collector? Then a second exporter in the Collector; else the app's own exporter points at ModelSure.
 */
export type SubChoice = 'yes' | 'no';
export const SUB_QUESTION: Partial<Record<LiveVia, string>> = {
  otel: 'Already have an OpenTelemetry Collector?',
};

/** The ModelSure SDK: two environment variables, then one call at startup. */
export function sdkSnippet(base: string, key: string, lang: 'python' | 'typescript' | 'both' = 'both'): Snippet {
  const install = { python: '`pip install modelsure`', typescript: '`npm install modelsure`', both: '`pip install modelsure` or `npm install modelsure`' }[lang];
  const call = {
    python: '`import modelsure; modelsure.init()`',
    typescript: '`import { init } from "modelsure"; init();`',
    both: '`import modelsure; modelsure.init()` in Python, `import { init } from "modelsure"; init();` in TypeScript',
  }[lang];
  const clients = lang === 'typescript' ? 'OpenAI, Anthropic and `@google/genai`' : lang === 'python' ? 'OpenAI, Anthropic and `google-genai`' : 'OpenAI, Anthropic and Google Gen AI';
  return {
    before: [`${install}, then set these in the app's environment.`],
    title: 'app environment',
    code: `MODELSURE_ENDPOINT="${base}"\nMODELSURE_API_KEY="${key}"\n`,
    after: [`At startup, before the first model client is created: ${call}. It sends a copy of every call made with the ${clients} clients. Deploy and let some traffic through.`],
  };
}

/**
 * The one snippet to copy for a live way in. `key` is the connection key when one was just created. `sub` answers
 * SUB_QUESTION for OpenTelemetry; it defaults to 'no'.
 */
export function liveSnippet(via: LiveVia, d: Pick<Deployment, 'mode' | 'ingest_url'>, key: string | null, sub: SubChoice = 'no'): Snippet {
  const k = key ?? KEY_PLACEHOLDER;
  const base = ingestBase(d.ingest_url);
  const self = d.mode !== 'cloud' ? [LOOPBACK_NOTE] : [];
  switch (via) {
    case 'litellm':
      return {
        before: ['In the proxy\'s `config.yaml`, add `"generic_api"` to `litellm_settings.callbacks`. Keep every callback you already have.'],
        title: 'proxy environment',
        code: `GENERIC_LOGGER_ENDPOINT="${base}/ingest/v1/litellm"\nGENERIC_LOGGER_HEADERS="Authorization=Bearer ${k}"\n`,
        after: [`Restart the proxy and let some traffic through. Workloads are named from each request's \`metadata.tags\`: a \`workload:<name>\` tag, else the first tag.`, ...self],
      };
    case 'otel':
      return sub === 'yes'
        ? {
            before: [`Set \`MODELSURE_API_KEY="${k}"\` in the Collector's environment, then add a second exporter and list it in the traces pipeline, next to the one you have.`],
            title: 'Collector config',
            code: collectorYaml(base),
            after: ['Restart the Collector. Your current exporter keeps getting everything it gets today. Turn on message content capture in your app if it is off.', ...self],
          }
        : {
            before: ['Point the app\'s OpenTelemetry trace exporter at ModelSure. Its default protocol, protobuf over HTTP, is accepted.'],
            title: 'app environment',
            code: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="${base}/v1/traces"\nOTEL_EXPORTER_OTLP_TRACES_HEADERS="Authorization=Bearer ${k}"\n`,
            after: ['Restart the app and let some traffic through. Already sending traces somewhere else? Answer Yes above and run a Collector, so both destinations get a copy.', ...self],
          };
    case 'sdk': {
      const s = sdkSnippet(base, k);
      return { ...s, after: [...s.after, ...self] };
    }
  }
}

/** The non-destructive Collector fan-out (docs/13 §2.1). Protobuf, the Collector's default, is accepted. */
export function collectorYaml(base: string): string {
  return [
    'exporters:',
    '  otlphttp/modelsure:',
    `    endpoint: ${base}   # the Collector adds /v1/traces`,
    '    headers:',
    '      Authorization: "Bearer ${env:MODELSURE_API_KEY}"',
    'service:',
    '  pipelines:',
    '    traces:',
    '      exporters: [otlphttp/your-current-backend, otlphttp/modelsure]',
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
    code: `curl -sS -X POST "${ingestBase(ingestUrl)}/ingest/v1/traces" \\\n  -H "Authorization: Bearer ${key}" \\\n  -H "Content-Type: application/json" \\\n  -d '${span}'\n`,
  };
}

/** History from a terminal where ModelSure runs. Folders, globs and buckets are under "Other ways in". */
export const FILE_SNIPPET = { title: 'terminal', code: 'modelsure import traces.jsonl\n' };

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

/** `msi_3f…a1f9`: how a key is shown after it was created. */
export function maskKey(key: string): string {
  return key.length > 12 ? `${key.slice(0, 6)}…${key.slice(-4)}` : key;
}

/** Splits text on backticks into plain and code runs. */
export function codeRuns(text: string): { code: boolean; text: string }[] {
  return text.split('`').map((t, i) => ({ code: i % 2 === 1, text: t })).filter((r) => r.text);
}
