// v2 fields derived for a scenario that does not carry them (v2 spec §4.2, fixture rules). Pure functions of
// the scenario; FixtureDataSource layers the session's in-memory changes on top.
import type {
  CaptureSettings, Contender, Deployment, DeploymentMode, EvalBudget, Member, Role, RunEstimate, Scenario,
} from '@fixtures/types';
import { allocate, budgetLeft } from '../lib/budget';
import { REGIONS } from '../cloud/config';

export const SELF_HOSTED_VERSION = '0.4.0';
export const CLOUD_APP_URL = 'https://app.modelsure.dev';
/** Where the US cell receives traffic, as the API reports it: `<base>/ingest/v1/traces`. */
export const CLOUD_INGEST_URL = `${REGIONS.us.ingest}/ingest/v1/traces`;
/** `budget.max_run_usd` default: a run over this asks first when no monthly budget is set. */
export const MAX_RUN_USD = 25;

const ACTOR_ROLES: [RegExp, Role][] = [[/^ops\./, 'admin'], [/^lead\./, 'approver'], [/^dev\./, 'editor'], [/^reviewer\./, 'reviewer']];
const SYSTEM_ACTORS = new Set(['watch', 'modelsure']);

function selfHostedHost(s: Scenario): string {
  return /laptop|localhost|uvx/i.test(s.org.deployment) ? 'localhost' : 'modelsure';
}

/** Deployment: the scenario's own, or self-hosted Community; `mode` (demo `?mode=`) overrides the mode. */
export function deriveDeployment(s: Scenario, mode?: DeploymentMode): Deployment {
  const base: Deployment = s.deployment ?? {
    mode: 'self_hosted', version: SELF_HOSTED_VERSION,
    app_url: `http://${selfHostedHost(s)}:4000`, ingest_url: `http://${selfHostedHost(s)}:4318/ingest/v1/traces`,
    region: null, license: 'community', provider_keys: deriveKeys(s.contenders, 'self_hosted', s.as_of),
  };
  if (!mode || mode === base.mode) return base;
  if (mode === 'cloud') {
    return {
      mode, version: base.version, app_url: CLOUD_APP_URL, ingest_url: CLOUD_INGEST_URL, region: null, license: null,
      provider_keys: deriveKeys(s.contenders, 'cloud', s.as_of),
    };
  }
  return {
    mode, version: SELF_HOSTED_VERSION, app_url: `http://${selfHostedHost(s)}:4000`, ingest_url: `http://${selfHostedHost(s)}:4318/ingest/v1/traces`,
    region: null, license: 'community', provider_keys: deriveKeys(s.contenders, 'self_hosted', s.as_of),
  };
}

const ENV_BY_PROVIDER: Record<Contender['provider'], string> = {
  openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', google: 'GEMINI_API_KEY', alibaba: 'DASHSCOPE_API_KEY',
  // v4 (docs/13 §6.1) hosts
  openrouter: 'OPENROUTER_API_KEY', fireworks: 'FIREWORKS_API_KEY', together: 'TOGETHER_API_KEY', baseten: 'BASETEN_API_KEY',
  self_hosted: 'VLLM_API_KEY', aws_bedrock: 'AWS_BEARER_TOKEN_BEDROCK', gcp_vertex: 'GOOGLE_APPLICATION_CREDENTIALS', azure_foundry: 'AZURE_AI_API_KEY',
};

/** A stable 4-character hex tail for a demo key id (never a real key). */
function tail(id: string): string {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16).padStart(8, '0').slice(-4);
}

/** One key per endpoint the contenders are called on. Self-hosted names the env var; Cloud stores it encrypted. */
function deriveKeys(contenders: Contender[], mode: DeploymentMode, asOf: string): Deployment['provider_keys'] {
  const seen = new Map<string, Contender>();
  for (const c of contenders) if (!seen.has(c.endpoint)) seen.set(c.endpoint, c);
  return [...seen.values()].map((c) => {
    const gateway = c.endpoint_kind === 'openai-compatible' || /litellm|proxy|gateway/i.test(c.endpoint);
    const credChain = c.endpoint_kind === 'vertex' || c.endpoint_kind === 'bedrock-converse';
    const id = `key-${c.endpoint.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
    return {
      id, endpoint: c.endpoint, provider: gateway ? 'gateway' as const : c.provider,
      storage: mode === 'cloud' ? 'encrypted' as const : 'env' as const,
      env_var: mode === 'cloud' || credChain ? null : gateway ? 'LITELLM_API_KEY' : ENV_BY_PROVIDER[c.provider],
      last4: mode === 'cloud' ? tail(id) : null,
      added_at: asOf, added_by: 'modelsure',
    };
  });
}

/** Members from activity actors: `ops.*` admin, `lead.*` approver, `dev.*` editor, `reviewer.*` reviewer. */
export function deriveMembers(s: Scenario, mode: DeploymentMode): Member[] {
  if (s.members) return s.members;
  const first = new Map<string, string>();
  for (const a of s.activity) if (!SYSTEM_ACTORS.has(a.actor) && !first.has(a.actor)) first.set(a.actor, a.at);
  const handles = [...first.keys()];
  const inviter = handles.find((h) => /^ops\./.test(h)) ?? handles.find((h) => /^dev\./.test(h)) ?? handles[0] ?? 'admin';
  return handles.map((h): Member => {
    const role = ACTOR_ROLES.find(([re]) => re.test(h))?.[1] ?? 'viewer';
    const at = first.get(h)!;
    return {
      handle: h, name: h, email: null, role,
      access: role === 'reviewer' && mode === 'self_hosted' ? 'review_link' : 'account',
      workload_ids: null, languages: [], invited_by: h === inviter ? h : inviter, invited_at: at, joined_at: at,
    };
  });
}

/** Capture settings from sources[].sample_rate. */
export function deriveCapture(s: Scenario): CaptureSettings {
  if (s.capture) return s.capture;
  const src = new Map(s.sources.map((x) => [x.id, x]));
  const live = s.sources.filter((x) => x.kind !== 'file');
  return {
    default_sample_rate: (live[0] ?? s.sources[0])?.sample_rate ?? 1,
    workloads: s.workloads.map((w) => ({
      workload_id: w.id, sample_rate: src.get(w.source_id)?.sample_rate ?? 1,
      paused: src.get(w.source_id)?.status === 'paused', records_per_day: Math.round(w.monthly_volume / 30),
    })),
    max_stored_bodies: null,
    stored_bodies: s.sources.reduce((n, x) => n + x.bodies_captured, 0),
    retention_days: 30, redact: false,
  };
}

/** Runs started in the scenario's month, each once (a run may appear in several snapshots). */
function runsThisMonth(s: Scenario) {
  const month = s.as_of.slice(0, 7);
  const seen = new Map<string, Scenario['snapshots'][number]['runs'][number]>();
  for (const snap of s.snapshots) for (const r of snap.runs) if (r.started_at.slice(0, 7) === month && !seen.has(r.id)) seen.set(r.id, r);
  return [...seen.values()];
}

/** No monthly budget: spend this month is still computed from runs; runs over $25 ask first. */
export function deriveBudget(s: Scenario): EvalBudget {
  if (s.budget) return s.budget;
  const runs = runsThisMonth(s);
  const benchW = new Map(s.benches.map((b) => [b.id, b.workload_id]));
  const spentBy = new Map<string, number>();
  for (const r of runs) {
    const w = benchW.get(r.bench_id);
    if (w) spentBy.set(w, (spentBy.get(w) ?? 0) + r.run_cost_usd);
  }
  const alloc = allocate(null, s.workloads, new Map());
  const r2 = (v: number) => Math.round(v * 100) / 100;
  return {
    month: s.as_of.slice(0, 7), monthly_usd: null, max_run_usd: MAX_RUN_USD, allocation: 'share_of_spend', early_stop: true,
    spent_usd: r2(runs.reduce((n, r) => n + r.run_cost_usd, 0)), committed_usd: 0, saved_by_early_stop_usd: 0,
    workloads: s.workloads.map((w) => ({ workload_id: w.id, allocated_usd: alloc.get(w.id) ?? 0, spent_usd: r2(spentBy.get(w.id) ?? 0), pinned: false })),
    held_runs: [],
  };
}

/**
 * Estimate for a run of `benchIds` × `contenderIds`: the last run of the pair when there is one, else the bench's
 * baseline cost per case scaled by the contender's price, plus the judge at 15%. Range ±20%.
 */
export function estimate(s: Scenario, budget: EvalBudget, benchIds: string[], contenderIds: string[]): RunEstimate {
  const C = new Map(s.contenders.map((c) => [c.id, c]));
  let usd = 0;
  let calls = 0;
  for (const b of s.benches.filter((x) => benchIds.includes(x.id))) {
    const base = C.get(b.baseline_contender_id);
    for (const cid of contenderIds) {
      calls += b.case_count;
      const prior = [...s.snapshots].reverse().flatMap((x) => x.runs).find((r) => r.bench_id === b.id && r.contender_id === cid);
      if (prior) { usd += prior.run_cost_usd; continue; }
      const c = C.get(cid);
      const ratio = c && base ? (c.input_price_per_m + c.output_price_per_m) / Math.max(0.01, base.input_price_per_m + base.output_price_per_m) : 1;
      usd += b.case_count * b.baseline_cost_per_case_usd * ratio * 1.15;
    }
  }
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const left = budgetLeft(budget);
  return {
    calls, usd: r2(usd), usd_low: r2(usd * 0.8), usd_high: r2(usd * 1.2), minutes: Math.max(1, Math.round(calls / 120)),
    budget_left_usd: left === null ? null : r2(left), over_budget_usd: left === null ? 0 : r2(Math.max(0, usd - left)),
  };
}
