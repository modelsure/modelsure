// ModelSure fixture contract.
// The app, website and docs build against these types; the future engine must emit them.
// Conventions: dates are ISO 8601 strings; money is USD; prices are per million tokens;
// quality numbers are in points (percentage points of the paired score, see Run).

export type ISODate = string;
export type Verdict = 'switch' | 'dont_switch' | 'not_enough_evidence';

/** One file in fixtures/data: a stage of the Halden story. */
export interface Scenario {
  id: 'first-run' | 'forced-migration' | 'fleet-cost' | 'agent-tools' | 'watch-release' | 'regression-caught' | 'live-capture' | 'onboarding';
  title: string;
  summary: string;
  as_of: ISODate;
  org: Org;
  sources: Source[];
  workloads: Workload[];
  contenders: Contender[];          // includes each baseline, with role 'baseline'
  benches: Bench[];                 // every bench version referenced by any snapshot
  /** One or more states of the matrix. Single-state scenarios have one snapshot ('current'). */
  snapshots: Snapshot[];
  /** Full text for sampled cases (25 per bench; 20 in fleet-cost; 10 for the new column only in
   *  watch-release). Ordered per bench: labelled cases, then disagreements, then a few agreements. */
  cases: Case[];
  watches: Watch[];
  watch_events: WatchEvent[];
  notifications: Notification[];    // Slack messages and PR comments, text included
  bench_diffs: BenchDiff[];         // only when a bench was refreshed
  activity: ActivityEntry[];        // newest last
  // v2 (see the block at the end of this file)
  deployment?: Deployment; members?: Member[]; capture?: CaptureSettings; budget?: EvalBudget;
  live?: LiveState; rubrics?: Rubric[]; review_assignments?: ReviewAssignment[]; agreement?: Agreement[];
  curation?: CurationAction[]; sign_offs?: SignOff[];
  // v3 (see the block at the end of this file)
  dashboard?: Dashboard; onboarding?: OnboardingState; account?: AccountStub;
  // v4 (see the block at the end of this file)
  calibration_families?: CalibrationFamily[];
}

export interface Snapshot {
  id: string;                       // 'current' | 'before' | 'after' | 'v2' | 'v3'
  label: string;
  as_of: ISODate;
  /** Labels count toward a snapshot when labelled_at <= as_of; calibration follows from them. */
  bench_states: { bench_id: string; label_count: number; calibration: Calibration }[];
  runs: Run[];
  /** Multiple-comparison control across every cell in this snapshot. */
  /** BH over one-sided non-inferiority p-values; intervals at ci_level = 1 − max(R,1)·q/M, so a cell is
   *  'switch' exactly when BH declares it non-inferior. */
  fdr: { method: 'BH+FCR'; q: number; cells: number; non_inferior_at_q: number; ci_level: number };
  rankings: Ranking[];
  cost_projection: CostProjection;
}

export interface Org {
  id: string;
  name: string;
  deployment: string;               // e.g. 'helm · EKS ap-south-1'
  monthly_llm_spend_usd: number;    // sum of the workloads ModelSure sees in this scenario
  teams: { id: string; name: string; stack: string }[];
  // v4 (docs/13): Cloud data region, how members sign in, plan tier
  region?: OrgRegion; sign_in_methods?: SignInMethod[]; plan_tier?: PlanTier;
}

export interface Source {
  id: string;
  kind: 'file' | 'otlp' | 'sdk-init' | 'litellm-callback' | 'bedrock-logs' | 'vertex-logs'
    // v4 (docs/13 §6.1)
    | 'langfuse' | 'langsmith' | 'braintrust' | 'helicone' | 'openrouter-broadcast' | 'cloudflare-logpush' | 'azure-apim' | 'openai-stored';
  name: string;
  team_id: string;
  status: 'connected' | 'imported' | 'degraded' | 'paused';
  records_ingested: number;         // metadata records
  bodies_captured: number;          // records with full request and response
  content_capture: 'full' | 'sampled';
  sample_rate: number;              // share of records with full bodies
  connected_at: ISODate;
  last_seen_at: ISODate;
  /** What is missing for a valid replay (Sources page). */
  replay_gaps: { issue: string; affected_pct: number; workload_ids: string[] }[];
}

export interface Workload {
  id: string;                       // lower-kebab, e.g. 'loan-eligibility'
  name: string;
  team_id: string;
  source_id: string;
  task_type: 'chat' | 'classification' | 'extraction' | 'generation' | 'sql' | 'agent-step';
  description: string;
  share_of_spend_pct: number;       // within this scenario's workloads
  monthly_volume: number;           // requests per month
  monthly_cost_usd: number;         // monthly_volume × baseline cost per request, at today's price
  baseline_contender_id: string;
  baseline_retires_on: ISODate | null;
  critical: boolean;                // regulated: 2-point margin
  replay_level: 'single-call' | 'step-level';
  current_bench_id: string;
  // v4 (docs/13 §3.3, §5.1). Speed limits are null/absent when none is set.
  latency_slo_ttft_ms?: number | null;  // "speed limit" on time to first word (slowest 5%)
  latency_slo_total_ms?: number | null; // "speed limit" on full response time (slowest 5%)
  interactive?: boolean;                // false → eligible for a Batch API suggestion
  streaming?: boolean;                  // time to first word is measured only when true
  calibration_family?: string | null;   // CalibrationFamily.id
  baseline_latency?: { ttft_p95_ms: number | null; total_p95_ms: number };  // current model, slowest 5%
  /** What the workload produces or takes in beyond text; absent means text. Only text is tested today. */
  modality?: 'text' | 'image' | 'video' | 'audio' | 'mixed';
}

export interface Check {
  id: string;
  /** deterministic: validity, a failure scores −1. agreement: a mismatch sends the case to the judge.
   *  rule: a yes/no question from the system prompt, answered by a model (labelled as such). */
  kind: 'deterministic' | 'agreement' | 'rule';
  description: string;
  plain_name?: string;              // v3: 'the dispute disclosure rule'
  short_name?: string;              // v3: 'dispute disclosure', at most 20 chars
}

export interface Bench {
  id: string;                       // `${workload_id}-v${version}`
  workload_id: string;
  version: number;
  created_at: ISODate;
  case_count: number;
  strata: { id: string; share_of_traffic_pct: number; cases: number }[];
  margin_pts: number;               // 5, or 2 when critical
  lock_hash: string;                // sha256 over the frozen bench
  baseline_contender_id: string;
  system_prompt: string;            // shared by every case of the bench
  tools: ToolSchema[] | null;
  checks: Check[];
  judge_policy: 'pairwise, both orders, third family, disagreements only';
  label_target?: number;            // labels wanted for this bench (30; 50 when critical)
  /** Human A/B/tie labels. Collected once per bench, reused for every contender. */
  labels: Label[];
  /** Baseline run against itself on 50 cases while it can still be called. */
  noise_floor: { cases: number; outcomes: string; disagreement_pct: number; diff_pts: number; ci95_low: number; ci95_high: number; captured_at: ISODate };
  baseline_tokens: { input_total: number; output_total: number; reasoning_total: number };
  baseline_cost_per_case_usd: number;
}

export interface Calibration {
  mode: 'judge_only' | 'calibrated';
  judge_human_agreement_pct: number | null;
  rectifier_mean: number;           // mean(human − judge) on labels, score units (+1/0/−1)
  rectifier_var_over_k: number;     // var(human − judge)/k; judge-only uses the prior 1.0/10
}

export interface ToolSchema { name: string; description: string; input_schema: object }

export interface Label {
  case_id: string;
  contender_id: string;
  human: 'contender' | 'baseline' | 'tie';
  judge: 'contender' | 'baseline' | 'tie';
  labelled_at: ISODate;
  reviewer?: string; criteria?: string[]; second_review?: boolean;  // v2: second_review is agreement only, never calibration
}

export interface Contender {
  id: string;                       // e.g. 'gpt-5.4@low', 'claude-haiku-5-5@bedrock'
  role: 'baseline' | 'contender';
  label: string;
  model_id: string;                 // key into models.json
  provider: 'openai' | 'google' | 'anthropic' | 'alibaba'
    // v4 (docs/13 §6.1): hosts for open-weight models; 'alibaba' is kept for type compatibility, no fixture uses it
    | 'openrouter' | 'fireworks' | 'together' | 'baseten' | 'self_hosted' | 'aws_bedrock' | 'gcp_vertex' | 'azure_foundry';
  endpoint_kind: 'openai' | 'openai-compatible' | 'anthropic' | 'gemini' | 'vertex' | 'bedrock-converse';
  endpoint: string;                 // e.g. 'litellm-proxy.halden.internal', 'vllm-gpu-pool'
  settings: { temperature: number; max_output_tokens: number; reasoning_effort?: 'minimal' | 'low' | 'medium' | 'high' };
  prompt_version: string;
  input_price_per_m: number;
  output_price_per_m: number;       // reasoning tokens are billed as output
  price_source: 'verified' | 'illustrative';
  /** false when no price is known for this model: the prices above are 0 and the app shows "Cost unknown". Absent means known. */
  price_known?: boolean;
}

/**
 * One bench × one contender.
 * Score per case: agree 0, judged better +1, judged worse −1, judged tie 0, check or rule failure −1.
 * quality_diff_pts = 100 × (mean score + judged_share × rectifier_mean).
 * Interval: ± z × sqrt(var/n + judged_share² × rectifier_var_over_k), z from ci_level.
 * Verdict: ci_low ≥ −margin → switch; ci_high < −margin → dont_switch; otherwise not_enough_evidence.
 */
export interface Run {
  id: string;
  bench_id: string;
  contender_id: string;
  n: number;
  /** One char per bench case, in case order: 0 agree, + better, - worse, = tie, x check fail, r rule fail. */
  outcomes: string;
  quality_diff_pts: number;
  ci_low: number; ci_high: number; ci_level: number;      // FDR-adjusted interval the verdict uses
  ci95_low: number; ci95_high: number;                    // unadjusted, for reference
  p_noninferior: number;
  margin_pts: number;
  verdict: Verdict;
  calibration_mode: 'judge_only' | 'calibrated';
  check_breakdown: {
    agree: number; judged_better: number; judged_worse: number; judged_tie: number;
    inconsistent_pairs: number;                           // counted as ties
    failed_checks: Record<string, number>;                // deterministic failures by check id
    rule_failures: Record<string, number>;                // rule failures by check id
  };
  by_stratum: { stratum: string; n: number; diff_pts: number; failures: number; judged_worse: number }[];
  judge: { model_id: string; judged_cases: number; rule_check_calls: number; input_tokens: number; output_tokens: number; cost_usd: number };
  tokens: {
    input_total: number; output_total: number; reasoning_total: number;
    output_p50: number; output_p90: number; output_p99: number;
    reasoning_p50: number; reasoning_p90: number; reasoning_p99: number;
  };
  latency_ms: { p50: number; p95: number };
  cost_per_case_usd: number;
  /** (contender tokens × contender prices) / (baseline tokens × baseline prices) − 1, × 100. */
  cost_delta_pct: number;
  /** false when a price is missing, so cost_delta_pct is 0 only as a placeholder: show "Cost unknown", never rank it as cheaper. Absent means known. */
  price_known?: boolean;
  run_cost_usd: number;             // contender calls + judge
  cached: boolean;                  // true when served entirely from the case cache
  cache_hits: number;
  started_at: ISODate; finished_at: ISODate;
  // v4 (docs/13 §3.3, §4.3, §2.3)
  latency?: LatencySummary;
  quota_check?: QuotaCheck;
  token_ratio_vs_baseline?: number;     // "token count difference": contender output tokens / baseline output tokens on the same cases, 2 decimals
  judge_tier?: JudgeTier;
}

export interface Case {
  id: string;                       // `${bench_id}:c0001`
  bench_id: string;
  index: number;
  stratum: string;
  messages: { role: 'user' | 'assistant' | 'tool'; content: string; tool_call_id?: string }[];  // system prompt is on the Bench
  baseline: CaseOutput;
  /** Keyed by contender id. output is null when identical to the baseline output. */
  contenders: Record<string, { output: string | null; tokens: CaseOutput['tokens'] } & {
    outcome: 'agree' | 'better' | 'worse' | 'tie' | 'check_fail' | 'rule_fail';  // = Run.outcomes[index]
    failed_checks: string[];        // every other bench check passed
    judge: { winner: 'contender' | 'baseline' | 'tie'; consistent_both_orders: boolean } | null;
    reason: string;                 // one plain sentence
  }>;
  human_label: Label | null;
}

/** Case cost is tokens × the contender's prices; per-case latency lives only in Run aggregates. */
export interface CaseOutput { output: string; tokens: { input: number; output: number; reasoning: number } }

export interface Ranking {
  workload_id: string;
  baseline_retires_on: ISODate | null;
  ranked: { contender_id: string; rank: number; verdict: Verdict; quality_diff_pts: number; ci_low: number; ci_high: number; cost_delta_pct: number }[];
  best_contender_id: string;        // the least-bad option when nothing is a clean switch
  clean_switch: boolean;
  what_breaks: { check_id: string; cases: number; rate_pct: number; example_case_ids: string[] }[];
}

export interface Watch {
  id: string; name: string; scope_bench_ids: string[];
  triggers: ('released' | 'repriced' | 'retiring')[];
  provider_filter: string[]; channels: string[]; created_at: ISODate;
}

export interface WatchEvent {
  id: string;
  kind: 'released' | 'repriced' | 'retiring';
  model_ids: string[];
  detected_at: ISODate;
  effective_on: ISODate | null;     // price change or retirement date
  detail: string;
  watch_id: string | null;          // null when no watch existed yet
  runs_triggered: number;
  run_ids: string[];                // runs present in this file (superseded bench versions are dropped)
  cases_run: number; cases_from_cache: number; spend_usd: number;
  notification_ids: string[];       // empty when none was sent
}

export interface Notification {
  id: string; channel: 'slack' | 'github-pr-comment'; target: string;
  sent_at: ISODate; watch_event_id: string | null; text: string;  // Slack mrkdwn or GitHub markdown
  text_detail?: string;             // v3: the Detailed form; text is the Simple form (docs/12 §3.5, §3.6)
}

export interface BenchDiff {
  from_bench_id: string; to_bench_id: string; created_at: ISODate; reason: string;
  strata_shift: { stratum: string; share_before_pct: number; share_after_pct: number }[];
  js_divergence: number;            // Jensen–Shannon divergence of strata shares, bits
  cases_kept: number; cases_removed: number; cases_added: number;
  prompt_changed: boolean; notes: string[];
}

export interface ActivityEntry {
  at: ISODate;
  actor: string;                    // a person handle, 'watch', or 'modelsure'
  action: 'source.connected' | 'source.imported' | 'workloads.discovered' | 'bench.built' | 'bench.refreshed'
    | 'labels.added' | 'run.started' | 'run.finished' | 'watch.created' | 'watch.triggered' | 'notification.sent' | 'feed.detected'
    | 'capture.changed' | 'budget.changed' | 'budget.reached' | 'run.held' | 'member.invited' | 'member.joined' | 'key.added'
    | 'rubric.updated' | 'review.assigned' | 'case.curated' | 'signoff.recorded';
  summary: string;
  refs: string[];
}

export interface CostProjection {
  as_of: ISODate;
  basis: string;                    // how it was computed
  current_monthly_usd: number;
  /** Known future price changes of a baseline, applied to today's volume. */
  scheduled: { model_id: string; effective_on: ISODate; monthly_usd: number }[];
  plans: {
    id: string; label: string; contender_id: string | null;
    monthly_usd: number; savings_usd: number; savings_low_usd: number; savings_high_usd: number; range_pct: number;
    workloads_moved: string[];
    /** cheapest_safe moves only to 'switch' contenders (or the marked best available when the baseline retires);
     *  what_if moves everything regardless of verdict. */
    kind?: 'cheapest_safe' | 'what_if';
    workloads_not_switch?: number;  // moved workloads whose verdict is not 'switch'
    best_available?: string[];      // workloads moved to a non-switch option because the baseline retires
  }[];
  by_workload: { workload_id: string; baseline_monthly_usd: number; per_contender_monthly_usd: Record<string, number>; recommended_contender_id: string | null; recommended_is_best_available?: boolean }[];
  caching: { system_prompt_share_of_input_pct: number; note: string };
  reasoning: { contender_id: string; reasoning_share_of_output_pct: number; note: string }[];
  notes: string[];
  // v4 (docs/13 §4)
  cloud_commits?: CloudCommit[];
  optimizations?: CostOptimizationHint[];
}

/** models.json: the model feed as of 2026-12-04. */
export interface Model {
  id: string; provider: Contender['provider']; family: string; open_weight: boolean;
  input_price_per_m: number; output_price_per_m: number; price_source: 'verified' | 'illustrative';
  released_on: ISODate | null; retires_on: ISODate | null;
  scheduled_price: { effective_on: ISODate; input_price_per_m: number; output_price_per_m: number; price_source: 'verified' | 'illustrative' } | null;
  context_tokens: number;
  // Catalogue fields (2026-12): additive, written by the generator on every entry; optional here so hand-made test objects still type-check.
  access?: ModelAccess;
  tier?: ModelTier | null;               // closed models
  size_class?: SizeClass | null;         // open-weight models
  demo_only?: boolean;                   // the id is not a real model: used by the demo scenarios only, never listed on /models
  catalogue_id?: string | null;          // the real model in `catalogue` this demo entry stands for (null when demo_only or not catalogued)
  differs_from_catalogue?: string[];     // demo figures that differ from that real model: 'price', 'released_on', 'retires_on', 'scheduled_price', 'context_tokens'
  verified_on?: ISODate;                 // date the entry was checked against a source
  source_url?: string | null;            // null only when demo_only
}

// ---- Model catalogue (models.json `catalogue` and `retirements`; research in docs/research/model-landscape-2026-12.md) ----
// `models` above is the demo world the scenarios use (fixed ids, dates and prices). `catalogue` is the real feed as of
// `catalogue_checked_on`: what /models lists. Figures that could not be confirmed on a primary source are named in `unconfirmed`.
export type ModelAccess = 'closed' | 'open_weight';
export type ModelTier = 'flagship' | 'mid' | 'small' | 'reasoning';
export type SizeClass = 'tiny' | 'small' | 'medium' | 'large' | 'frontier';   // total params: <4B, 4–15B, 15–40B, 40–150B, >150B
export type Modality = 'text' | 'image' | 'audio' | 'video' | 'pdf';
export type CommercialUse = 'yes' | 'conditions' | 'no';
export interface SelfHost {
  params_b: number | null; active_params_b: number | null;        // total and (MoE) active parameters, billions
  weights_gb_bf16: number; weights_gb_fp8: number; weights_gb_4bit: number;
  min_gpu_gb_fp16: number; min_gpu_gb_4bit: number;              // weights + ~15% for KV cache at modest context
  reference_gpu: string | null; derived: true;                     // computed from params, not measured
}
export interface CatalogueModel {
  id: string;                          // API id (closed) or Hugging Face repo id (open weight)
  name: string; provider: string; family: string; access: ModelAccess;
  tier: ModelTier | null; size_class: SizeClass | null; status: 'ga' | 'preview' | 'deprecated';
  modalities_in: Modality[]; modalities_out: Modality[]; tool_calling: boolean | null; reasoning: boolean | null;
  context_tokens: number | null; max_output_tokens: number | null;
  input_price_per_m: number | null; output_price_per_m: number | null; cached_input_price_per_m: number | null;
  price_source: 'verified' | 'unconfirmed' | null;                 // null: no list price found
  price_where: string | null;                                       // whose price: the provider's API or a named host
  hosted_prices: { host: string; input_price_per_m: number; output_price_per_m: number; url: string | null }[];
  released_on: ISODate | null; released_month: string | null;       // released_month (YYYY-MM) when only the month is known
  knowledge_cutoff: string | null;
  retires_on: ISODate | null; retires_where: string | null;
  scheduled_price: { effective_on: ISODate; input_price_per_m: number; output_price_per_m: number; price_source: 'verified' | 'unconfirmed' } | null;
  hosted_on: string[];                 // 'provider_api' | 'bedrock' | 'vertex' | 'vertex_preview' | 'azure' | 'together' | 'fireworks' | 'groq' | 'hugging_face' | …
  licence: string | null; licence_note: string | null; commercial_use: CommercialUse | null;   // null for closed models
  self_host: SelfHost | null;          // open weight only
  indic_focus: boolean;                // built for Indian languages
  aliases: string[];
  verified_on: ISODate; source_url: string | null; source_urls: string[];
  unconfirmed: string[];               // fields not confirmed on a primary source
  notes: string | null;
}
export interface Retirement {
  ids: string; provider: string; where: string;                      // ids as the provider lists them
  announced_on: ISODate | null; retires_on: ISODate | null; retires_note: string | null;
  replacement: string | null; source_url: string | null; confirmed: boolean; note: string | null;
}
export interface ModelsFile {
  as_of: ISODate; catalogue_checked_on: ISODate;
  models: Model[]; catalogue: CatalogueModel[]; retirements: Retirement[];
}

// ---- v2 (docs/11-v2-spec.md §4). Optional fields and new types only. ----
// Scenario['id'] gains 'live-capture'. ActivityEntry['action'] gains 'capture.changed' | 'budget.changed' | 'budget.reached'
//   | 'run.held' | 'member.invited' | 'member.joined' | 'key.added' | 'rubric.updated' | 'review.assigned' | 'case.curated' | 'signoff.recorded'.
// Scenario gains, all optional: deployment?: Deployment; members?: Member[]; capture?: CaptureSettings; budget?: EvalBudget;
//   live?: LiveState; rubrics?: Rubric[]; review_assignments?: ReviewAssignment[]; agreement?: Agreement[]; curation?: CurationAction[]; sign_offs?: SignOff[].
// Label gains, optional: reviewer?: string (Member.handle); criteria?: string[]; second_review?: boolean (agreement only, never calibration).
export type DeploymentMode = 'cloud' | 'self_hosted' | 'hybrid_vpc';   // 'hybrid_vpc': v4 (docs/13 §5.3)
export type Role = 'admin' | 'editor' | 'approver' | 'reviewer' | 'viewer';
export interface Deployment {
  mode: DeploymentMode; version: string; app_url: string; ingest_url: string;  // ingest_url: OTLP traces endpoint
  region: string | null; license: 'community' | 'enterprise' | null;           // region: Cloud, null until decided; license: self-hosted
  provider_keys: { id: string; endpoint: string; provider: Contender['provider'] | 'gateway'; storage: 'encrypted' | 'env';
    env_var: string | null; last4: string | null; added_at: ISODate; added_by: string }[];
}
export interface Member {
  handle: string; name: string; email: string | null; role: Role;   // handle matches ActivityEntry.actor
  access: 'account' | 'review_link'; workload_ids: string[] | null; languages: string[];  // scope null = all; ['hi-Latn']
  invited_by: string; invited_at: ISODate; joined_at: ISODate | null;
  preferences?: Preferences;                           // v3
}
export interface CaptureSettings {
  default_sample_rate: number;                         // ingest.body_sample_rate
  workloads: { workload_id: string; sample_rate: number; paused: boolean; records_per_day: number }[];
  max_stored_bodies: number | null; stored_bodies: number; retention_days: number; redact: boolean;
  // v4 (docs/13 §2.4): "daily capture cap"; bodies above max_body_bytes are truncated and flagged
  max_bodies_per_workload_per_day?: number; edge_sampling?: boolean; max_body_bytes?: number;
}
export interface EvalBudget {
  month: string; monthly_usd: number | null; max_run_usd: number;          // month: '2026-12'
  allocation: 'share_of_spend' | 'manual'; early_stop: boolean;
  spent_usd: number; committed_usd: number; saved_by_early_stop_usd: number; // spent: run_cost_usd of runs started this month
  workloads: { workload_id: string; allocated_usd: number; spent_usd: number; pinned: boolean }[];
  held_runs: { bench_id: string; contender_id: string; estimate_usd: number; held_at: ISODate; reason: 'budget_reached' }[];
}
export interface RunEstimate { calls: number; usd: number; usd_low: number; usd_high: number; minutes: number;
  budget_left_usd: number | null; over_budget_usd: number }                // 0 when within budget
export interface BenchFreshness {
  bench_id: string; checked_at: ISODate; covers_pct: number;  // share of today's records whose stratum is in the bench
  js_divergence: number; threshold: number;            // bits; threshold 0.05
  status: 'current' | 'drifting' | 'refresh_proposed'; proposed_bench_id: string | null;
  top_shift: { stratum: string; share_bench_pct: number; share_live_pct: number } | null;
}
export interface LiveState {
  as_of: ISODate; day_start: ISODate; records_today: number; bodies_today: number;
  workloads: { workload_id: string; records_today: number; bodies_today: number; sample_rate: number; freshness: BenchFreshness }[];
  new_workloads: { fingerprint: string; proposed_name: string; first_seen_at: ISODate; records_today: number; share_pct: number }[];
  next_run: { at: ISODate; kind: 'scheduled' | 'watch'; bench_ids: string[]; estimate: RunEstimate } | null;
}
export interface Rubric { workload_id: string; version: number; updated_at: ISODate; updated_by: string; guidance: string;
  criteria: { id: string; question: string; from_check_id: string | null }[]; double_review_share: number }  // default 0.2
export interface ReviewAssignment { id: string; bench_id: string; contender_id: string; reviewer: string; case_ids: string[];
  done: number; double_reviewed: number; assigned_by: string; assigned_at: ISODate; due_on: ISODate | null; status: 'open' | 'done' }
export interface Agreement {
  bench_id: string; rubric_version: number; double_reviewed: number; agreed: number;
  pct: number; ci95_low: number; ci95_high: number;    // Wilson interval
  disagreements: { case_id: string; a: { reviewer: string; human: Label['human'] }; b: { reviewer: string; human: Label['human'] } }[];
}
export interface CurationAction { id: string; bench_id: string; case_id: string; action: 'approve' | 'remove' | 'baseline_wrong';
  note: string; by: string; at: ISODate; applies_to_version: number }      // always bench.version + 1
export interface SignOff {
  id: string; snapshot_id: string; plan_id: string | null; approver: string; recorded_at: ISODate; note: string;
  moves: { workload_id: string; from_contender_id: string; to_contender_id: string; run_id: string; verdict: Verdict; least_bad: boolean;
    verification?: PostSwitchVerification }[];                // v4: per move; SignOff.verification is the roll-up
  diff_format: 'litellm' | 'patch'; diff_sha256: string;
  verification?: PostSwitchVerification;   // v4 (docs/13 §2.5)
}

// ---- v3 (docs/12-plain-language-and-cloud.md §7). Optional fields and new types only. ----
// Scenario['id'] gains 'onboarding'. Scenario gains, optional: dashboard?: Dashboard; onboarding?: OnboardingState; account?: AccountStub.
// Check gains, optional: plain_name?: string ('the dispute disclosure rule'); short_name?: string ('dispute disclosure', ≤ 20 chars).
// Member gains, optional: preferences?: Preferences. Notification gains, optional: text_detail?: string (text becomes the §3.5/§3.6 Simple form).
export type DetailLevel = 'simple' | 'detailed';
export interface Preferences { detail: DetailLevel }
export type WorkloadStatusKind = 'no_results' | 'decided' | 'retiring' | 'better_option' | 'needs_review' | 'right_model';
export interface WorkloadStatus { workload_id: string; kind: WorkloadStatusKind; current_contender_id: string;
  model_id: string | null; model_verdict: Verdict | null; tag: 'best available' | 'closest option' | null;
  monthly_now_usd: number; monthly_model_usd: number | null;          // cost_projection.by_workload, today's volume and prices
  retires_on: ISODate | null; days_left: number | null;
  unsettled_model_id: string | null; unsettled_saving_usd: number | null;
  reviews_left: number | null; review_model_id: string | null; assignment_id: string | null;
  sign_off_id: string | null; approver: string | null; decided_on: ISODate | null; traffic_still_on_current: boolean | null }
export interface DashboardSeries { days: string[];      // 'YYYY-MM-DD', full UTC days, oldest first, at most 30; today only in sentences
  spend_by_workload: { workload_id: string; usd: number[] }[];  // provider spend per day at that day's price
  requests: number[]; kept_in_full: number[]; testing_usd: number[] }  // testing: run_cost_usd of runs started that day
export interface NeedsYouItem { id: string; kind: 'review' | 'decision' | 'apply_decision' | 'refresh' | 'new_workload' | 'invite_pending'
  | 'budget' | 'source_issue' | 'add_key'; workload_ids: string[]; model_id: string | null; ref: string | null;   // ref: assignment, bench, member, plan id
  at: ISODate; due_on: ISODate | null; count: number | null; total: number | null; pct: number | null }
export interface ChangeItem { id: string; kind: 'model_released' | 'price_change' | 'retirement_announced' | 'tested' | 'decision_recorded'
  | 'benchmark_refreshed' | 'workload_found' | 'traffic_changing'; at: ISODate; model_ids: string[]; workload_ids: string[];
  ref: string | null; figures: { switch?: number; not_enough_evidence?: number; dont_switch?: number; usd?: number; ratio?: number; version?: number; pct?: number } }
export interface Dashboard { as_of: ISODate; workloads: WorkloadStatus[];
  spend: { now_usd: number; scheduled: { model_id: string; effective_on: ISODate; usd: number } | null;
    best_plan_id: string | null; best_usd: number | null; best_low_usd: number | null; best_high_usd: number | null; decided_saving_usd: number };
  needs_you: NeedsYouItem[]; changes: ChangeItem[]; series: DashboardSeries | null }   // series null without continuous traffic
export type OnboardingStep = 'org' | 'connect' | 'workloads' | 'models' | 'budget' | 'results' | 'done';
export interface ModelSuggestion { model_id: string; group: 'cheaper' | 'newer' | 'open_weight'; reason: string;   // plain, e.g. 'about 80% cheaper per request at list price'
  est_cost_delta_pct: number; preselected: boolean; provider_key_present: boolean }
export interface OnboardingState { step: OnboardingStep; org_name: string; email: string;
  connect: { via: 'litellm' | 'otel' | 'sdk' | 'file' | null; key_last4: string | null; first_request_at: ISODate | null;
    arrivals: { at: ISODate; requests: number }[] };      // cumulative; drives "37 of 100"
  workloads_found: { workload_id: string; requests: number; example_case_id: string }[]; suggestions: ModelSuggestion[];
  chosen_model_ids: string[]; suggested_monthly_usd: number; first_run: { estimate: RunEstimate; run_ids: string[] } }
export interface AccountStub { user: { name: string; email: string; handle: string };
  orgs: { id: string; name: string; role: Role }[]; current_org_id: string;
  usage: { month: string; workloads_watched: number; requests_captured: number; members: number; testing_usd: number };
  billing: { connected: false; plan: null } }              // stub until the billing provider is chosen

// ---- v4 (docs/13-adoption-and-scale-implementation-plan.md §3.3, §6.1). Optional fields and new types only. ----
// Source['kind'] gains 'langfuse' | 'langsmith' | 'braintrust' | 'helicone' | 'openrouter-broadcast' | 'cloudflare-logpush' | 'azure-apim' | 'openai-stored'.
// Contender['provider'] (and so Model['provider']) gains 'openrouter' | 'fireworks' | 'together' | 'baseten' | 'self_hosted'
//   | 'aws_bedrock' | 'gcp_vertex' | 'azure_foundry'. DeploymentMode gains 'hybrid_vpc'.
// Org gains: region?, sign_in_methods?, plan_tier?. Scenario gains: calibration_families?.
// Workload gains: latency_slo_ttft_ms?, latency_slo_total_ms?, interactive?, streaming?, calibration_family?, baseline_latency?.
// Run gains: latency?, quota_check?, token_ratio_vs_baseline?, judge_tier?. CaptureSettings gains: max_bodies_per_workload_per_day?,
//   edge_sampling?, max_body_bytes?. CostProjection gains: cloud_commits?, optimizations?. SignOff and SignOff.moves[] gain: verification?.
export type CloudCommit = 'aws_edp' | 'azure_macc' | 'gcp_cud' | 'none';
export type OrgRegion = 'us' | 'eu';
export type SignInMethod = 'email_link' | 'google' | 'github' | 'saml_sso';
export type PlanTier = 'free' | 'team' | 'enterprise';
/** Which judge resolved the run (docs/13 §2.3): a third model family the customer already reaches, an open-weight
 *  third-family model on their cloud or gateway, or ModelSure's opt-in Cloud trial judge. */
export type JudgeTier = 'third_family' | 'open_weight' | 'cloud_trial';
/** Slowest 5% = p95. ttft_* is null when the workload does not stream. Deltas are vs the baseline; negative = faster. */
export interface LatencySummary {
  ttft_p50_ms: number | null; ttft_p95_ms: number | null;
  total_p50_ms: number; total_p95_ms: number;
  tps_p50: number | null;
  delta_ttft_p95_ms: number | null; delta_total_p95_ms: number;
  exceeds_slo: boolean;                 // over the workload's speed limit (always false when none is set)
}
/** "rate-limit check": peak tokens per minute vs the endpoint's limit. tight = above 70% of the limit. */
export interface QuotaCheck { peak_tpm: number; endpoint_tpm_limit: number | null; status: 'ok' | 'tight' | 'exceeds' }
export interface CostOptimizationHint {
  kind: 'batch_api' | 'prompt_caching' | 'tokenizer_tax' | 'ptu_underutilized';
  workload_ids: string[];
  estimated_monthly_saving_usd: number | null;   // negative never; null when it is a warning, not a saving (tokenizer_tax)
  summary: string;                               // plain language
}
/** Post-switch check, 72 hours and 7 days after a recorded decision. */
export interface PostSwitchVerification {
  status: 'verified' | 'prediction_missed' | 'pending';
  checked_at: ISODate | null;                    // null while pending
  summary: string;                               // plain language
}
/** Workloads that share judge calibration (docs/13 §5.1): "8 direct reviews and 112 from similar workloads". */
export interface CalibrationFamily {
  id: string; name: string; workload_ids: string[];
  by_workload: { workload_id: string; direct_reviews: number; pooled_reviews: number }[];  // pooled = from the other workloads
}
