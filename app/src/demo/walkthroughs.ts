// Demo storyboards (PRD §4, build plan §6), one per fixture scenario. Demo-only: delete src/demo/ and the
// one import in AppShell and the product builds without it. Ids are the fixtures' own (fixtures/README.md).
import type { ScenarioId } from '../data/DataSource';

export interface Step {
  /** What the reviewer should see on that screen, in one or two short sentences. */
  title: string;
  look: string;
  path: string;
  params?: Record<string, string>;
  hash?: string;
}

export interface Walkthrough { id: ScenarioId; name: string; story: string; steps: Step[] }

const enc = encodeURIComponent;

export const WALKTHROUGHS: Walkthrough[] = [
  {
    id: 'first-run',
    name: 'D1 · First run from a file',
    story: 'One JSONL export, one workload, four contenders, judge only.',
    steps: [
      { title: 'Matrix', look: 'Four cells on support-triage, all judge only: wide intervals, one switch and one don\'t switch.', path: '/matrix' },
      { title: 'Cases behind a switch', look: 'Baseline and contender side by side, worst first; differing words marked.', path: `/cases/support-triage/${enc('claude-haiku-5-5@anthropic')}` },
      { title: 'Cases behind a don\'t switch', look: 'Failed checks come first in the list.', path: `/cases/support-triage/${enc('qwen3.5-32b-instruct@vllm')}`, params: { filter: 'failed_checks' } },
      { title: 'Sources', look: 'One imported file, nothing missing for replay.', path: '/sources' },
      { title: 'The bench', look: 'Version 1, its lock hash, strata, checks and noise floor.', path: '/sources/support-triage' },
      { title: 'Settings', look: 'The modelsure.yaml behind this run.', path: '/settings', hash: 'config' },
    ],
  },
  {
    id: 'forced-migration',
    name: 'D2 · Forced migration before 2027-01-14',
    story: 'Two OpenAI baselines retire; each workload gets its best available option, or the least bad where none is a switch.',
    steps: [
      { title: 'Watch · Ahead', look: 'The retirement date and the workloads it affects.', path: '/matrix/watch' },
      { title: 'Matrix', look: 'Retirement banner; best available on switch rows, least bad where nothing is a switch; the verdict words do not change.', path: '/matrix' },
      { title: 'What breaks on the least bad', look: 'contract-extraction on gpt-5.4@low: failed checks, schema-valid first.', path: `/cases/contract-extraction/${enc('gpt-5.4@low')}`, params: { filter: 'failed_checks' } },
      { title: 'Cost and the patch', look: 'Pick a plan and copy the diff; ModelSure never applies it.', path: '/matrix/cost' },
      { title: 'Sources', look: 'Two live sources and what each is missing for replay.', path: '/sources' },
    ],
  },
  {
    id: 'fleet-cost',
    name: 'D3 · Fleet cost-down before a price doubling',
    story: '24 chatbot workloads on gemini-3.6-flash; its price doubles on 2027-01-01.',
    steps: [
      { title: 'Cost', look: 'Today, today from 2027-01-01, and one column per plan, each with a range.', path: '/matrix/cost' },
      { title: 'Matrix', look: '96 cells, FDR-adjusted; critical workloads use margin 2.', path: '/matrix' },
      { title: 'Hinglish cases', look: 'loan-eligibility × gemma-4-27b-it, Hinglish only: the dropped rate disclosure is marked.', path: `/cases/loan-eligibility/gemma-4-27b-it`, params: { stratum: 'hinglish' } },
      { title: 'Sources', look: 'One LiteLLM callback at 5% sampling; two gaps, one of them a note.', path: '/sources' },
    ],
  },
  {
    id: 'agent-tools',
    name: 'D4 · Tool-calling agent resolved by labels',
    story: 'Bedrock procurement agent, step-level replay, judge only until people label.',
    steps: [
      { title: 'Matrix', look: 'claude-haiku-5-5 · Bedrock says not enough evidence, step-level, judge only.', path: '/matrix' },
      { title: 'A judged case', look: 'The contender quotes the amount before GST; the judge prefers the baseline in both orders.', path: `/cases/procurement-agent/${enc('claude-haiku-5-5@bedrock')}/c0048` },
      { title: 'A failed tool call', look: 'qwen3.5 sends a tool call that fails argument validation.', path: `/cases/procurement-agent/${enc('qwen3.5-32b-instruct@agents')}`, params: { filter: 'failed_checks' } },
      { title: 'Review', look: 'Label every case with A, B or T. The interval narrows after each label; names are shown at the end.', path: '/review/procurement-agent-v1', params: { contender: 'claude-haiku-5-5@bedrock' } },
      { title: 'Back to the cell', look: 'After the labels the cell reads switch.', path: '/matrix', params: { sel: 'procurement-agent~claude-haiku-5-5@bedrock' } },
    ],
  },
  {
    id: 'watch-release',
    name: 'D5 · A new model ships',
    story: 'gemini-3.7-flash is released; the Watch adds it as a fifth column from cache.',
    steps: [
      { title: 'Watch timeline', look: 'The release event, what ran and what changed. Its link selects the changed cells.', path: '/matrix/watch' },
      { title: 'Matrix after', look: 'The new column next to the four that were already there.', path: '/matrix', params: { at: 'after' } },
      { title: 'Cost after', look: 'Plans now include the new model.', path: '/matrix/cost', params: { at: 'after' } },
      { title: 'Cases on the new column', look: 'Case text is kept for the new contender only.', path: '/cases/loan-eligibility/gemini-3.7-flash' },
    ],
  },
  {
    id: 'regression-caught',
    name: 'D6 · Regression on a regulated workload',
    story: 'loan-eligibility (critical, margin 2): traffic drifted to Hinglish; the bench was refreshed.',
    steps: [
      { title: 'Matrix on bench v2', look: 'gemma-4-27b-it looked like a switch on the old bench.', path: '/matrix', params: { at: 'v2' } },
      { title: 'Matrix on bench v3', look: 'The same contender is don\'t switch on the refreshed bench.', path: '/matrix', params: { at: 'v3' } },
      { title: 'Rule failures', look: 'rule-rate-disclosure: the contender drops the mandatory disclosure in Hinglish.', path: '/cases/loan-eligibility/gemma-4-27b-it', params: { filter: 'failed_checks' } },
      { title: 'Sources', look: 'The workload row shows the drift: hinglish 3% → 27%.', path: '/sources' },
      { title: 'Versions and diff', look: 'v2 and v3, their lock hashes, and the strata diff with the cases added.', path: '/sources/loan-eligibility', params: { diff: 'loan-eligibility-v2..loan-eligibility-v3' } },
      { title: 'Rubric', look: 'The loan-eligibility rubric v1; no double review yet, so Agreement shows its empty state.', path: '/review/rubrics/loan-eligibility' },
    ],
  },
  {
    id: 'live-capture',
    name: 'D7 · Live traffic on ModelSure Cloud',
    story: 'Two weeks after the LiteLLM callback: six benches kept current, a $600 eval budget, a review queue and a recorded decision.',
    steps: [
      { title: 'Home', look: 'One answer: 3 workloads have a decision recorded, 3 must move before gemini-3.6-flash retires. Then the workloads, spend, what needs you, what changed, traffic and budget.', path: '/' },
      { title: 'Connect', look: 'The Cloud endpoint and ingest key in the LiteLLM snippet; the status line says connected since 2026-11-20.', path: '/sources/connect', params: { via: 'litellm' } },
      { title: 'Live', look: 'Records today, freshness per bench with its interval, upi-failure refresh proposed, fastag-recharge new, the next run and the budget. No verdicts.', path: '/sources/live' },
      { title: 'Proposed refresh', look: 'upi-failure v2 from today\'s traffic: the Devanagari cluster the bench lacks.', path: '/sources/upi-failure', params: { diff: 'upi-failure-v1..upi-failure-v2' } },
      { title: 'Capture', look: 'loan-eligibility at 20%, the rest at 5%. Change a rate and the effect in bodies a day shows before Save.', path: '/sources/capture' },
      { title: 'Review queue', look: 'reviewer.zoya on loan-eligibility × gemma-4-27b-it: 42 of 60, 12 double-reviewed, due 2026-12-08.', path: '/review' },
      { title: 'As the reviewer', look: 'Blind: no model names, no interval, no verdict. The rubric sits above the case; after A, B or T, keys 1–3 tick a criterion.', path: '/review/loan-eligibility-v2', params: { contender: 'gemma-4-27b-it', as: 'reviewer' } },
      { title: 'Agreement', look: '83% [55, 95] n=12, the judge beside it, and the two disagreements, each opening its case.', path: '/review/agreement', params: { bench: 'loan-eligibility-v2' } },
      { title: 'Curation', look: 'Three actions for v3: one removed, one baseline answer marked wrong, one approved. v2 does not change.', path: '/review/curation', params: { bench: 'loan-eligibility-v2' } },
      { title: 'A stopped run', look: 'qwen3.5 on loan-eligibility stopped at n=450 of 1,500: the verdict could not change.', path: '/cases/loan-eligibility/qwen3.5-32b-instruct' },
      { title: 'Decision on record', look: 'lead.meera\'s sign-off on the cheapest-safe plan: three workloads, the diff hash, not applied.', path: '/matrix/cost', params: { plan: 'recommended' } },
      { title: 'Budget', look: '$32 of $600 spent in December, allocated by share of spend, early stopping on.', path: '/settings', hash: 'budget' },
    ],
  },
  {
    id: 'onboarding',
    name: 'D8 · From sign-up to Home on Cloud',
    story: 'Halden Payments signs up, connects its LiteLLM callback, picks models and a budget, and lands on Home.',
    steps: [
      { title: 'Sign up', look: 'Work email, Continue with email; GitHub and Google beside it. The stub line says no email is sent.', path: '/signup' },
      { title: 'Organisation', look: 'Step 1 of 6. The name comes from the email domain; you are its admin.', path: '/welcome/org', params: { step: 'org' } },
      { title: 'Connect', look: 'Create a connection key, copy the LiteLLM snippet, and watch the first requests arrive: 37 of 100, then Continue.', path: '/welcome/connect', params: { step: 'connect' } },
      { title: 'Workloads', look: 'Three workloads in the first requests, each with its current model, share of spend and one example request.', path: '/welcome/workloads', params: { step: 'workloads' } },
      { title: 'Models', look: 'Cheaper, newer and open-weight, each with its reason; claude-haiku-5-5 needs an Anthropic key.', path: '/welcome/models', params: { step: 'models' } },
      { title: 'Budget', look: 'A $100 monthly maximum and 5% sampling; the first run costs about $0.97.', path: '/welcome/budget', params: { step: 'budget' } },
      { title: 'First results', look: 'A progress line per workload, then its status and each result in plain words, numbers one click away.', path: '/welcome/results', params: { step: 'results' } },
      { title: 'Home', look: 'The same answers on Home: a better option, one to review, one on the right model.', path: '/', params: { step: 'done' } },
    ],
  },
];

export function walkthroughFor(id: string | null): Walkthrough | undefined {
  return WALKTHROUGHS.find((w) => w.id === id);
}

/** Deep link to a step, always in that step's scenario and the normal data state. */
export function stepHref(w: Walkthrough, s: Step): string {
  const q = new URLSearchParams({ scenario: w.id, ...(s.params ?? {}) });
  const qs = q.toString().replace(/%7E/gi, '~').replace(/%2C/gi, ',').replace(/%40/gi, '@');
  return `${s.path}?${qs}${s.hash ? `#${s.hash}` : ''}`;
}

/** Index of the step that matches the current location best (path, then every param), or -1. */
export function currentStep(w: Walkthrough, pathname: string, search: string): number {
  const here = new URLSearchParams(search);
  let best = -1;
  let score = -1;
  w.steps.forEach((s, i) => {
    if (decodeURIComponent(s.path) !== decodeURIComponent(pathname)) return;
    const ps = Object.entries(s.params ?? {});
    if (!ps.every(([k, v]) => here.get(k) === v)) return;
    if (ps.length > score) { score = ps.length; best = i; }
  });
  return best;
}
