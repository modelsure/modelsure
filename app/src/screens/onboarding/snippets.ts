// What Connect offers (docs/13 §2.2): three lanes by how soon results come, each with a short list of connectors,
// and one form or snippet per connector. Snippets come from Traffic → Connect so both say the same thing (docs/13 §2.1).
import { liveSnippet, pingSnippet, SUB_QUESTION, type LiveVia, type Snippet, type SubChoice } from '../sources/connectModel';

export type Via = 'litellm' | 'otel' | 'sdk' | 'file';
export type Lane = 'import' | 'stream' | 'code';

export const LANES: { id: Lane; title: string; badge: string; line: string }[] = [
  { id: 'import', title: 'Import existing history', badge: 'Results in about 3 minutes', line: 'You already log model calls somewhere. Nothing changes in production.' },
  { id: 'stream', title: 'Connect a live stream, no code', badge: 'Setup in about 5 minutes', line: 'Your gateway or Collector sends ModelSure a copy of each call.' },
  { id: 'code', title: 'Add one line in code', badge: 'Setup in about 5 minutes', line: 'Call modelsure.init() at startup, in Python or TypeScript.' },
];

export interface Field { id: string; label: string; placeholder: string; secret?: boolean; options?: string[] }

export type ConnectorId =
  | 'langfuse' | 'langsmith' | 'helicone' | 'litellm_bucket' | 'cloud_logs' | 'openai_stored' | 'jsonl'
  | 'openrouter' | 'cloudflare' | 'litellm' | 'otel' | 'kong'
  | 'python' | 'typescript';

export interface Connector {
  id: ConnectorId; lane: Lane; name: string; line: string;
  /** What onboarding records as the way in. Imports read history at once ('file'). */
  via: Via;
  /** form: fields then Import · upload: a file · snippet: a connection key, then what to paste. */
  shape: 'form' | 'upload' | 'snippet';
  fields?: Field[];
}

export const CONNECTORS: Connector[] = [
  { id: 'langfuse', lane: 'import', name: 'Langfuse', line: 'Reads your traces with a read-only key pair.', via: 'file', shape: 'form', fields: [
    { id: 'host', label: 'Langfuse host', placeholder: 'https://cloud.langfuse.com' },
    { id: 'public', label: 'Public key', placeholder: 'pk-lf-…' },
    { id: 'secret', label: 'Secret key', placeholder: 'sk-lf-…', secret: true },
  ] },
  { id: 'langsmith', lane: 'import', name: 'LangSmith', line: 'Reads the runs of one project.', via: 'file', shape: 'form', fields: [
    { id: 'key', label: 'LangSmith API key', placeholder: 'lsv2_…', secret: true },
    { id: 'project', label: 'Project', placeholder: 'production' },
  ] },
  { id: 'helicone', lane: 'import', name: 'Helicone, Braintrust or Phoenix', line: 'Reads logged requests with a read-only key.', via: 'file', shape: 'form', fields: [
    { id: 'service', label: 'Service', placeholder: '', options: ['Helicone', 'Braintrust', 'Phoenix'] },
    { id: 'key', label: 'Read-only API key', placeholder: 'Paste the key', secret: true },
  ] },
  { id: 'litellm_bucket', lane: 'import', name: 'LiteLLM logs in S3 or GCS', line: 'Reads the logs your proxy already writes to a bucket.', via: 'file', shape: 'form', fields: [
    { id: 'bucket', label: 'Bucket and folder', placeholder: 's3://llm-logs/litellm/' },
    { id: 'role', label: 'Read-only role or service account', placeholder: 'arn:aws:iam::123456789012:role/modelsure-read' },
  ] },
  { id: 'cloud_logs', lane: 'import', name: 'Bedrock logs in S3 or Vertex logs in BigQuery', line: 'Reads invocation logs where your cloud keeps them.', via: 'file', shape: 'form', fields: [
    { id: 'where', label: 'S3 folder or BigQuery table', placeholder: 's3://bedrock-logs/ or project.dataset.table' },
    { id: 'role', label: 'Read-only role or service account', placeholder: 'arn:aws:iam::123456789012:role/modelsure-read' },
  ] },
  { id: 'openai_stored', lane: 'import', name: 'OpenAI stored completions', line: 'Reads completions you saved with store: true.', via: 'file', shape: 'form', fields: [
    { id: 'key', label: 'OpenAI key with read access', placeholder: 'sk-…', secret: true },
  ] },
  { id: 'jsonl', lane: 'import', name: 'Upload a JSONL file', line: 'An export from LiteLLM, OpenTelemetry or your own logs.', via: 'file', shape: 'upload' },

  { id: 'openrouter', lane: 'stream', name: 'OpenRouter Broadcast', line: 'Turn on Broadcast in the OpenRouter dashboard.', via: 'otel', shape: 'snippet' },
  { id: 'cloudflare', lane: 'stream', name: 'Cloudflare AI Gateway', line: 'A Logpush job sends gateway logs to ModelSure.', via: 'otel', shape: 'snippet' },
  { id: 'litellm', lane: 'stream', name: 'LiteLLM proxy', line: 'One callback in the proxy config.', via: 'litellm', shape: 'snippet' },
  { id: 'otel', lane: 'stream', name: 'OpenTelemetry Collector', line: 'A second exporter next to the one you have.', via: 'otel', shape: 'snippet' },
  { id: 'kong', lane: 'stream', name: 'Kong or Bifrost', line: 'The gateway\'s OpenTelemetry plugin sends a copy.', via: 'otel', shape: 'snippet' },

  { id: 'python', lane: 'code', name: 'Python', line: 'OpenAI, Anthropic, Gemini, LangGraph, PydanticAI.', via: 'sdk', shape: 'snippet' },
  { id: 'typescript', lane: 'code', name: 'TypeScript', line: 'OpenAI, Anthropic, Gemini, Vercel AI SDK.', via: 'sdk', shape: 'snippet' },
];

export const connectorsIn = (lane: Lane) => CONNECTORS.filter((c) => c.lane === lane);
export const connector = (id: ConnectorId) => CONNECTORS.find((c) => c.id === id)!;

/** The lane to open for a saved way in. */
export function laneFor(via: Via | null): Lane | null {
  return via === 'file' ? 'import' : via === 'sdk' ? 'code' : via === 'litellm' || via === 'otel' ? 'stream' : null;
}

/** The sub-question a connector asks before its snippet (docs/13 §2.1), if any. */
export function subQuestion(id: ConnectorId): string | null {
  return id === 'litellm' || id === 'otel' ? SUB_QUESTION[id] ?? null : null;
}

const origin = (url: string) => {
  try { return new URL(url).origin; } catch { return ''; }
};

/** What to paste for a snippet connector. `endpoint` is the OTLP traces URL. */
export function snippetFor(id: ConnectorId, endpoint: string, key: string, sub: SubChoice = 'no'): Snippet {
  const d = { mode: 'cloud' as const, ingest_url: endpoint };
  switch (id) {
    case 'litellm':
    case 'otel':
      return liveSnippet(id as LiveVia, d, key, sub);
    case 'openrouter':
      return {
        before: ['In OpenRouter, open Settings, then Broadcast, and add an OpenTelemetry destination.'],
        title: 'OpenRouter destination',
        code: `Endpoint: ${endpoint}\nHeader:   Authorization: Bearer ${key}\n`,
        after: ['Save. Every request through OpenRouter now sends ModelSure a copy; your app does not change.'],
      };
    case 'cloudflare':
      return {
        before: ['In the Cloudflare dashboard, open AI Gateway, then Logs, and create a Logpush job with an HTTP destination.'],
        title: 'Logpush destination',
        code: `${origin(endpoint)}/ingest/v1/cloudflare?header_Authorization=Bearer%20${key}\n`,
        after: ['Turn on request and response bodies in the gateway\'s log settings so prompts and answers come through.'],
      };
    case 'kong':
      return {
        before: ['In the gateway\'s OpenTelemetry plugin, add ModelSure as a traces endpoint. Keep any endpoint you have.'],
        title: 'OpenTelemetry plugin',
        code: `traces_endpoint: "${endpoint}"\nheaders:\n  Authorization: "Bearer ${key}"\n`,
        after: ['Turn on prompt and answer logging in the AI plugin, then reload the gateway.'],
      };
    case 'python':
      return {
        before: ['`pip install modelsure`, then set these two variables.'],
        title: 'app environment',
        code: `MODELSURE_ENDPOINT="${endpoint}"\nMODELSURE_INGEST_KEY="${key}"\n`,
        after: ['At startup, before the first model client: `import modelsure; modelsure.init()`. It adds a second exporter; your `OTEL_EXPORTER_OTLP_ENDPOINT` and current exporter stay as they are.'],
      };
    case 'typescript':
      return {
        before: ['`npm install modelsure`, then set these two variables.'],
        title: 'app environment',
        code: `MODELSURE_ENDPOINT="${endpoint}"\nMODELSURE_INGEST_KEY="${key}"\n`,
        after: ['At startup, before the first model client: `import { init } from "modelsure"; init();`. It adds a second exporter; your `OTEL_EXPORTER_OTLP_ENDPOINT` and current exporter stay as they are.'],
      };
    default:
      return { before: [], title: '', code: '', after: [] };
  }
}

export { pingSnippet, type Snippet, type SubChoice };

/** Requests at which a preview of the workloads opens; answers still need FIRST_REQUESTS_NEEDED per workload. */
export const PREVIEW_AT = 15;
