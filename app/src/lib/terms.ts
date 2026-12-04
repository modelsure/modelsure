// The plain vocabulary (docs/12-plain-language-and-cloud.md §2.1, frozen). Every user-facing term in the app
// comes from here; `Term` renders the first use on a screen with this tooltip and a link to its docs anchor.
// The definitions are docs text and may name the old words; check-plain exempts this file's definitions.

export type TermId = 'current_model' | 'model' | 'benchmark' | 'workload' | 'test_case' | 'allowed_drop' | 'quality_points' | 'likely_range'
  | 'variation' | 'ai_judge' | 'one_step' | 'traffic_types' | 'closest_option' | 'answers' | 'compare' | 'strict' | 'testing_budget'
  | 'matches_traffic' | 'review' | 'decision' | 'request' | 'sampling' | 'left_out'
  | 'first_word_time' | 'speed_limit' | 'rate_limit_check' | 'token_count_difference' | 'cloud_commitment' | 'daily_capture_cap';

export interface Term { id: TermId; label: string; definition: string; tooltip: string; anchor: string }

/** Where the docs live. Anchors are on `understanding-results`. */
export const DOCS_BASE = 'https://modelsure.dev/docs';
export const UNDERSTANDING_RESULTS = `${DOCS_BASE}/understanding-results`;
export const STATISTICS_OVERVIEW = `${DOCS_BASE}/statistics/overview`;

const t = (id: TermId, label: string, definition: string, tooltip: string, anchor: string): Term => ({ id, label, definition, tooltip, anchor });

export const TERMS: Record<TermId, Term> = {
  current_model: t('current_model', 'your current model',
    'The model a workload runs today, read from your traffic. Every result is compared with it',
    'The model this workload uses today. Every result is compared with it', 'current-model'),
  model: t('model', 'model',
    'A model, with its settings and prompt version, tested against your current model',
    'A model tested against your current model on the same test cases', 'model'),
  benchmark: t('benchmark', 'benchmark',
    "A frozen, versioned set of test cases taken from one workload's traffic",
    'Test cases taken from your traffic and frozen, so every model gets the same test', 'benchmark'),
  workload: t('workload', 'workload',
    'One job your app gives a model, such as answering loan questions. Found from requests that share a system prompt and tools',
    'One job your app gives a model, like answering loan questions', 'workload'),
  test_case: t('test_case', 'test case',
    "One real request from your traffic, with your current model's answer, kept in a benchmark",
    'One real request from your traffic, used as a test', 'test-case'),
  allowed_drop: t('allowed_drop', 'allowed drop',
    'How much worse than your current model you accept: 5 points by default, 2 on strict workloads',
    'How much worse you accept. 5 points by default, 2 on strict workloads', 'allowed-drop'),
  quality_points: t('quality_points', 'quality points',
    'Out of every 100 test cases, how many more the model wins than loses against your current model',
    'Per 100 test cases: wins minus losses against your current model', 'quality-points'),
  likely_range: t('likely_range', 'likely range',
    'Where the true difference very likely lies, given these test cases',
    'Where the true difference very likely lies', 'likely-range'),
  variation: t('variation', 'normal run-to-run variation',
    'How much your current model differs from itself when run twice on the same test cases',
    'How much your current model differs from itself run twice', 'variation'),
  ai_judge: t('ai_judge', 'AI judge',
    'A model from a third provider that compares two answers where they differ',
    'Scored by an AI judge. No person has checked its calls yet', 'ai-judge'),
  one_step: t('one_step', 'tested one step at a time',
    'Each step of an agent is tested on its own, with the earlier steps as recorded',
    'Agent steps are tested one at a time, with earlier steps as recorded', 'one-step'),
  traffic_types: t('traffic_types', 'traffic types',
    'Groups of requests such as language or length, kept in proportion in the benchmark',
    'A group of requests, such as Hinglish or long messages', 'traffic-types'),
  closest_option: t('closest_option', 'closest option',
    'When your current model retires and no model is proven as good: the one that comes closest',
    'Your model retires and none is proven as good. This one comes closest', 'closest-option'),
  answers: t('answers', 'answer',
    "switch · don't switch · not enough evidence, per workload and model",
    "Switch, don't switch or not enough evidence, per workload and model", 'answers'),
  compare: t('compare', 'comparison',
    'Every workload against every model you compare',
    'Every workload against every model you compare', 'compare'),
  strict: t('strict', 'strict',
    'A regulated workload; its allowed drop is 2 points',
    'Regulated: allowed drop 2 points', 'allowed-drop'),
  testing_budget: t('testing_budget', 'testing budget',
    'The most ModelSure may spend in a month on testing calls, on your provider keys',
    'The monthly maximum for testing calls, on your keys', 'testing-budget'),
  matches_traffic: t('matches_traffic', 'still matches your traffic',
    "Whether today's traffic still looks like the benchmark",
    "Whether today's traffic still looks like this benchmark", 'matches-traffic'),
  review: t('review', 'review',
    "A person's choice of the better answer (A, B or tie) on one test case",
    "A person's choice of the better answer on one test case", 'review'),
  decision: t('decision', 'recorded decision',
    "An approver's record of a switch, with the results and the config change's hash",
    "An approver's record of a switch, with the results behind it", 'decision'),
  request: t('request', 'request',
    'One logged model call',
    'One logged model call', 'request'),
  sampling: t('sampling', 'sampling rate',
    'Share of requests kept in full',
    'Share of requests kept in full for testing', 'sampling'),
  left_out: t('left_out', 'left out of testing',
    'Requests that cannot be tested fairly, with the reason and the fix',
    'Requests that cannot be tested fairly, with the reason and the fix', 'left-out'),
  first_word_time: t('first_word_time', 'time to first word (slowest 5%)',
    'How long users wait before an answer starts streaming, on the slowest 1 in 20 requests',
    'How long users wait before an answer starts, on the slowest 1 in 20 requests', 'first-word-time'),
  speed_limit: t('speed_limit', 'speed limit',
    'The slowest response time you allow on this workload',
    'The slowest response time you allow on this workload', 'speed-limit'),
  rate_limit_check: t('rate_limit_check', 'rate-limit check',
    "Whether your peak traffic fits inside the provider's requests-per-minute limit",
    "Whether your peak traffic fits inside the provider's per-minute limit", 'rate-limit-check'),
  token_count_difference: t('token_count_difference', 'token count difference',
    'Some models split the same text into more tokens, raising the real cost even at a lower list price',
    'Some models split the same text into more tokens, so the real cost rises', 'token-count-difference'),
  cloud_commitment: t('cloud_commitment', 'cloud commitment',
    'Spend that counts toward your existing AWS, Azure, or Google Cloud contract',
    'Spend that counts toward your existing AWS, Azure or Google Cloud contract', 'cloud-commitment'),
  daily_capture_cap: t('daily_capture_cap', 'daily capture cap',
    'Maximum full requests stored per workload each day, regardless of traffic spikes',
    'Most full requests stored per workload each day, whatever the traffic', 'daily-capture-cap'),
};

export function term(id: TermId): Term {
  return TERMS[id];
}

/** Docs URL for a term. */
export function termHref(id: TermId): string {
  return `${UNDERSTANDING_RESULTS}#${TERMS[id].anchor}`;
}

/** §2.1 "Never in user-facing text (any level)", exact. */
export const NEVER_TERMS: readonly string[] = [
  'baseline', 'contender', 'candidate', 'bench', 'margin', 'interval', 'noise floor', 'judge only', 'step-level', 'strata', 'stratum',
  'least bad', 'eval budget', 'drift', 'freshness', 'verdict', 'matrix', 'cell', 'snapshot', 'label', 'rubric', 'curation', 'sign-off',
  'bodies', 'n=', 'replay', 'fingerprint',
];

/** §2.1 method words: only inside "How this was measured" (ShowNumbers, Detailed). */
export const METHOD_TERMS: readonly string[] = [
  'false discovery rate', 'Benjamini–Hochberg', 'calibration', 'non-inferiority', 'Wilson', 'Jensen–Shannon', 'bits', 'p-value',
  'confidence level', 'prediction-powered', 'confidence sequence',
];
