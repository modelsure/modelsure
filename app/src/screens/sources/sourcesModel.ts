// Sources: docs links per source kind, the ways in, drift between bench versions. Pure.
import type { ActivityEntry, Bench, BenchDiff, Source, Workload } from '@fixtures/types';

const DOCS = 'https://modelsure.dev/docs/connect/';

/** The docs page that fixes gaps for a source kind (opened only on click). */
export function docsSlug(kind: Source['kind']): string {
  switch (kind) {
    case 'file': return 'jsonl';
    case 'otlp': return 'langchain';
    case 'sdk-init': return 'openai-sdk';
    case 'litellm-callback': return 'litellm-otel';
    case 'bedrock-logs': return 'bedrock';
    case 'vertex-logs': return 'vertex';
    // v4 (docs/13 §2.2)
    case 'langfuse': return 'langfuse';
    case 'langsmith': return 'langsmith';
    case 'braintrust': return 'braintrust';
    case 'helicone': return 'helicone';
    case 'openrouter-broadcast': return 'openrouter';
    case 'cloudflare-logpush': return 'cloudflare-ai-gateway';
    case 'azure-apim': return 'azure-openai';
    case 'openai-stored': return 'openai-stored-completions';
  }
}

export function docsUrl(kind: Source['kind'], anchor = 'what-we-cant-test'): string {
  return `${DOCS}${docsSlug(kind)}${anchor ? `#${anchor}` : ''}`;
}

export const STATUS_MEANING: Record<Source['status'], string> = {
  connected: 'a live source sent a request in the last hour',
  imported: 'a file, bucket or trace-tool import finished',
  degraded: 'requests arrive, but more than 10% of them are left out of testing',
  paused: 'no request from a live source in the last hour',
};

export interface WayIn { id: string; name: string; title: string; code: string; slug: string }

/** Ways in, one snippet each, as the docs' "Connect your stack" pages give them. */
export const WAYS_IN: WayIn[] = [
  { id: 'jsonl', name: 'JSONL file', title: 'terminal', code: 'modelsure import traces.jsonl', slug: 'jsonl' },
  { id: 'litellm-otel', name: 'LiteLLM proxy (otel callback)', title: 'config.yaml (LiteLLM)', code: 'litellm_settings:\n  callbacks: ["otel"]\n# proxy environment\n# OTEL_EXPORTER="otlp_http"\n# OTEL_ENDPOINT="http://localhost:4318/v1/traces"', slug: 'litellm-otel' },
  { id: 'litellm-logs', name: 'LiteLLM logs in a bucket', title: 'terminal', code: 'modelsure import s3://litellm-logs-prod/litellm/', slug: 'litellm-logs' },
  { id: 'sdk', name: 'OpenAI, Anthropic or Gemini SDK, LangChain', title: 'Python', code: 'import modelsure\n\nmodelsure.init()', slug: 'openai-sdk' },
  { id: 'langfuse', name: 'Langfuse', title: 'terminal', code: 'modelsure import langfuse', slug: 'langfuse' },
  { id: 'langsmith', name: 'LangSmith', title: 'terminal', code: 'modelsure import langsmith:product-api', slug: 'langsmith' },
  { id: 'braintrust', name: 'Braintrust', title: 'terminal', code: 'modelsure import braintrust:support-bot', slug: 'braintrust' },
  { id: 'phoenix', name: 'Phoenix', title: 'terminal', code: 'modelsure import phoenix:default', slug: 'phoenix' },
  { id: 'bedrock', name: 'AWS Bedrock invocation logs', title: 'terminal', code: 'modelsure import s3://<bucket>/<prefix>/', slug: 'bedrock' },
  { id: 'vertex', name: 'Google Vertex AI request-response logs', title: 'terminal', code: 'modelsure import gs://<bucket>/<prefix>/', slug: 'vertex' },
  { id: 'azure', name: 'Azure OpenAI (APIM logs)', title: 'terminal', code: 'modelsure import apim-llm-logs.jsonl', slug: 'azure-openai' },
];

export function wayInUrl(w: WayIn): string {
  return `${DOCS}${w.slug}`;
}

/** Share of records with full bodies, whole percent. */
export function bodiesPct(s: Source): number {
  return s.records_ingested ? Math.round((s.bodies_captured / s.records_ingested) * 100) : 0;
}

export type VersionState = 'current' | 'proposed' | 'superseded';

/** A version newer than the one in use is proposed; older ones are superseded. */
export function versionState(b: Bench, current: Bench | undefined): VersionState {
  if (!current || b.id === current.id) return 'current';
  return b.version > current.version ? 'proposed' : 'superseded';
}

/** The diff that produced `toId`, if the engine recorded one. */
export function diffInto(diffs: BenchDiff[], toId: string): BenchDiff | undefined {
  return diffs.find((d) => d.to_bench_id === toId);
}

/** `from..to` from `?diff=`, checked against the workload's versions. */
export function parseDiffParam(v: string | null, benches: Bench[]): { from: Bench; to: Bench } | null {
  if (!v) return null;
  const [a, b] = v.split('..');
  const from = benches.find((x) => x.id === a);
  const to = benches.find((x) => x.id === b);
  return from && to && from.id !== to.id ? { from, to } : null;
}

/** Activity that mentions this workload or any of its benches, newest first. */
export function activityFor(activity: ActivityEntry[], w: Workload, benches: Bench[]): ActivityEntry[] {
  const ids = new Set(benches.map((b) => b.id));
  return activity
    .filter((a) => a.refs.some((r) => ids.has(r) || r.includes(`${w.id}-v`)) || a.summary.includes(w.id))
    .sort((x, y) => y.at.localeCompare(x.at));
}

/** Replay gaps per workload. Gaps naming workloads that are not in this scenario keep those ids as text only. */
export function gapsByWorkload(sources: Source[]): Map<string, Source['replay_gaps']> {
  const m = new Map<string, Source['replay_gaps']>();
  for (const s of sources) for (const g of s.replay_gaps) for (const id of g.workload_ids) m.set(id, [...(m.get(id) ?? []), g]);
  return m;
}
