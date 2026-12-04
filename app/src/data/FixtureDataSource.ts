// DataSource over fixtures/data. One JSON per scenario, loaded lazily on first use and validated once.
// Labels and accepted bench versions live in memory for the browser session (module scope).
import type { CalibrationFamily,
  AccountStub, ActivityEntry, Bench, CaptureSettings, Case, Contender, CurationAction, DeploymentMode, EvalBudget, Label, Member,
  Model, ModelSuggestion, OnboardingState, OnboardingStep, Preferences, ReviewAssignment, Role, Rubric, Run, Scenario, SignOff,
  Snapshot, Verdict,
} from '@fixtures/types';
import type {
  AddContenderInput, AssignInput, BudgetInput, CaseFilter, Capabilities, CurateInput, DataSource, DemoState, ImportResult,
  InviteInput, JobState, LabelInput, LabelState, OnboardingPatch, RunProgress, ScenarioId, Session as AppSession, SignOffInput,
  StartRunInput,
} from './DataSource';
import {
  DEMO_INGEST_KEY, EMAIL_RE, deriveAccount, isOnboardingStep, orgIdFor, revealed, stepIndex, type OnboardingClock,
} from './onboarding';
import { validateScenario } from './validate';
import { deriveBudget, deriveCapture, deriveDeployment, deriveMembers, estimate } from './derive';
import { deriveVerdict } from '../lib/verdict';
import { planAssignments } from '../lib/plans';
import { buildDiff } from '../lib/litellmDiff';
import { allocate } from '../lib/budget';
import { canSignOff } from '../lib/roles';
import { sha256Hex, signOffMoves, signOffProblem } from '../lib/signoff';
import { fmtCount, plural } from '../lib/format';

// ---------------------------------------------------------------- loading

const scenarioLoaders = import.meta.glob<Scenario>('@fixtures/data/*.json', { import: 'default' });
const modelsLoader = import.meta.glob<{ as_of: string; models: Model[] }>('@fixtures/data/models.json', { import: 'default' });

const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1).replace(/\.json$/, '');

/**
 * The seven scenarios in story order (fixtures/types.ts). Every id is listed even when its file has not been
 * generated yet (live-capture while the generator catches up): such a scenario loads as "not available".
 */
export const SCENARIO_IDS: ScenarioId[] = ['first-run', 'forced-migration', 'fleet-cost', 'agent-tools', 'watch-release', 'regression-caught', 'live-capture', 'onboarding'];
const available = new Set(Object.keys(scenarioLoaders).map(baseName));
/** Scenarios whose file is in this build. */
export const AVAILABLE_SCENARIO_IDS: ScenarioId[] = SCENARIO_IDS.filter((id) => available.has(id));
export const DEFAULT_SCENARIO: ScenarioId = 'first-run';

export function isScenarioId(v: string | null | undefined): v is ScenarioId {
  return !!v && (SCENARIO_IDS as string[]).includes(v);
}

export function isScenarioAvailable(id: ScenarioId): boolean {
  return available.has(id);
}

export function unavailableText(id: ScenarioId): string {
  return `The ${id} scenario is not available in this build: fixtures/data/${id}.json has not been generated yet. Pick another scenario, or run node fixtures/generate.mjs and reload.`;
}

let modelsPromise: Promise<Model[]> | null = null;
export function loadModels(): Promise<Model[]> {
  if (!modelsPromise) {
    const key = Object.keys(modelsLoader)[0];
    const load = key ? modelsLoader[key] : undefined;
    modelsPromise = load ? load().then((m) => m.models) : Promise.reject(new Error('fixtures/data/models.json is missing.'));
  }
  return modelsPromise;
}

const scenarioPromises = new Map<ScenarioId, Promise<Scenario>>();
export function loadScenario(id: ScenarioId): Promise<Scenario> {
  let p = scenarioPromises.get(id);
  if (!p) {
    const key = Object.keys(scenarioLoaders).find((k) => baseName(k) === id);
    const load = key ? scenarioLoaders[key] : undefined;
    p = load
      ? Promise.all([load(), loadModels()]).then(([s, models]) => {
          validateScenario(s, models);
          return s;
        })
      : Promise.reject(new Error(unavailableText(id)));
    p.catch(() => scenarioPromises.delete(id)); // allow a retry after a fixture fix
    scenarioPromises.set(id, p);
  }
  return p;
}

// ---------------------------------------------------------------- session state

interface LabelEntry { caseId: string; contenderId: string; human: Label['human'] | 'skip'; criteria?: string[] }
interface Session {
  labels: Map<string, LabelEntry[]>;          // by bench id; labels attach to the bench
  accepted: Map<string, string>;              // workload id → accepted bench id
  // v2: every new list is held in memory for the browser session, like labels.
  invited: Member[];
  capture: CaptureSettings | null;
  budget: EvalBudget | null;
  rubrics: Map<string, Rubric>;               // workload id → latest saved version
  assignments: ReviewAssignment[];
  curation: CurationAction[];
  signOffs: SignOff[];                        // oldest first
  activity: ActivityEntry[];                  // newest last, appended to the scenario's
  // v3 (docs/12 §7.2): account, onboarding and preferences, held in memory like the rest.
  orgs: AccountStub['orgs'];                  // organisations created in this session
  currentOrgId: string | null;
  onboarding: OnboardingState | null;         // the scenario's, with this session's changes
  clock: OnboardingClock;
  pendingStep: OnboardingStep | null;         // demo `?step=`, applied when the scenario is loaded
  email: string | null;                       // sign-in requested with (stub: no email is sent)
  prefs: Preferences | null;
}
const sessions = new Map<ScenarioId, Session>();
function sessionFor(id: ScenarioId): Session {
  let s = sessions.get(id);
  if (!s) {
    s = {
      labels: new Map(), accepted: new Map(), invited: [], capture: null, budget: null, rubrics: new Map(),
      assignments: [], curation: [], signOffs: [], activity: [],
      orgs: [], currentOrgId: null, onboarding: null, clock: { keyAt: null, all: false }, pendingStep: null, email: null, prefs: null,
    };
    sessions.set(id, s);
  }
  return s;
}

/** Demo-only `?mode=` and `?as=` overrides of getSession() (v2 spec §4.2). */
export interface SessionOverride { mode?: DeploymentMode; as?: Role }

/** Forget this browser session's changes to a scenario (tests and the demo's "start over"). */
export function resetSession(id: ScenarioId): void {
  sessions.delete(id);
}
const ROLE_PREFIX: Record<Role, string> = { admin: 'ops', approver: 'lead', editor: 'dev', reviewer: 'reviewer', viewer: 'viewer' };

// ---------------------------------------------------------------- demo states

/** Error text per method for `?state=error`, from the PRD's screen specs (§3.3). */
export const DEMO_ERRORS: Record<string, string> = {
  getOverview: 'No result: 401 from endpoint. Check the API key for your model endpoint in modelsure.yaml.',
  getSnapshot: 'No result: 401 from endpoint. Check the API key for your model endpoint in modelsure.yaml.',
  getSources: 'OTLP: 0 spans in 10 min. Check the LiteLLM otel callback.',
  getWorkloads: 'OTLP: 0 spans in 10 min. Check the LiteLLM otel callback.',
  listBenches: 'OTLP: 0 spans in 10 min. Check the LiteLLM otel callback.',
  getBenchDiff: 'OTLP: 0 spans in 10 min. Check the LiteLLM otel callback.',
  getContenders: 'Price for qwen3-32b unknown. Add it in modelsure.yaml.',
  getModels: 'Model feed off. Watch runs on schedule only.',
  getWatches: 'Model feed off. Watch runs on schedule only.',
  getWatchEvents: 'Model feed off. Watch runs on schedule only.',
  getNotifications: 'Model feed off. Watch runs on schedule only.',
  getActivity: 'Model feed off. Watch runs on schedule only.',
  getBench: 'Case 214 output missing: run failed. Re-run this case.',
  listCases: 'Case 214 output missing: run failed. Re-run this case.',
  getCase: 'Case 214 output missing: run failed. Re-run this case.',
  getLabelState: 'Judge unavailable; labels are saved and applied when it returns.',
  submitLabel: 'Judge unavailable; labels are saved and applied when it returns.',
  undoLabel: 'Judge unavailable; labels are saved and applied when it returns.',
  acceptBench: 'Bench version not accepted: the bench store did not answer. Accept it again.',
  exportDiff: 'Price for qwen3-32b unknown. Add it in modelsure.yaml.',
  getSession: 'Session expired. Open the sign-in link again.',
  getMembers: 'Members unavailable: the member store did not answer. Reload Settings.',
  invite: 'Invite not sent: the member store did not answer. Invite again.',
  getCapture: 'Capture settings unavailable: the source store did not answer. Reload the page.',
  saveCapture: 'Enter a rate between 0 and 100%.',
  getBudget: 'Budget unavailable: the run store did not answer. Reload Settings.',
  saveBudget: 'Enter a monthly amount in dollars, for example 600.',
  estimateRun: 'No estimate: price for qwen3-32b unknown. Add it in modelsure.yaml.',
  getLive: 'Live figures unavailable: last ingest 3h ago. Check the source on Sources.',
  getRubric: 'Rubric unavailable: the review store did not answer. Reload the page.',
  saveRubric: 'Rubric not saved: the review store did not answer. Save again.',
  listAssignments: 'Queue unavailable. Your labels are saved.',
  getAgreement: 'Agreement unavailable: the review store did not answer. Reload the page.',
  assign: 'Cases not assigned: the review store did not answer. Assign again.',
  listCuration: 'Curation unavailable: the review store did not answer. Reload the page.',
  curate: 'Curation not saved: the review store did not answer. Save again.',
  listSignOffs: 'Decisions unavailable: the audit store did not answer. Reload the page.',
  recordSignOff: 'Decision not recorded: the audit store did not answer. Record it again.',
  // v3
  getAccount: 'Session expired. Open the sign-in link again.',
  createOrg: 'Organisation not created: the account store did not answer. Create it again.',
  switchOrg: 'Organisation not opened: the account store did not answer. Pick it again.',
  requestSignIn: 'No sign-in link sent: the account store did not answer. Continue with email again.',
  getDashboard: 'Home unavailable: the result store did not answer. Reload the page.',
  getOnboarding: 'Setup unavailable: the account store did not answer. Reload the page.',
  saveOnboarding: 'Not saved: the account store did not answer. Continue again.',
  suggestModels: 'No suggestions: the model feed did not answer. Reload the page.',
  createIngestKey: 'No connection key created: the key store did not answer. Create it again.',
  getPreferences: 'Display setting unavailable. Results show in Simple.',
  savePreferences: 'Display setting not saved. Choose it again.',
};

// ---------------------------------------------------------------- helpers

const OUTCOME_ORDER: Record<string, number> = { check_fail: 0, rule_fail: 1, worse: 2, tie: 3, better: 4, agree: 5 };

const lerp = (a: number, b: number, t: number) => Math.round((a + (b - a) * t) * 100) / 100;

function emptySnapshot(as_of: string): Snapshot {
  return {
    id: 'current', label: 'No runs yet', as_of, bench_states: [], runs: [],
    fdr: { method: 'BH+FCR', q: 0.05, cells: 0, non_inferior_at_q: 0, ci_level: 0.95 },
    rankings: [],
    cost_projection: {
      as_of, basis: '', current_monthly_usd: 0, scheduled: [], plans: [], by_workload: [],
      caching: { system_prompt_share_of_input_pct: 0, note: '' }, reasoning: [], notes: [],
    },
  };
}

function stateLabelCount(s: Snapshot, benchId: string): number {
  return s.bench_states.find((b) => b.bench_id === benchId)?.label_count ?? 0;
}

interface LabelPath { before: { snap: Snapshot; run: Run }; after: { snap: Snapshot; run: Run } | null }

/** The run before labels (fewest labels on its bench) and, if one exists, the run after them. */
function labelPath(s: Scenario, benchId: string, contenderId: string): LabelPath | null {
  const hits: { snap: Snapshot; run: Run }[] = [];
  for (const snap of s.snapshots) {
    const run = snap.runs.find((r) => r.bench_id === benchId && r.contender_id === contenderId);
    if (run) hits.push({ snap, run });
  }
  if (!hits.length) return null;
  let before = hits[0]!;
  let after = hits[0]!;
  for (const h of hits) {
    if (stateLabelCount(h.snap, benchId) < stateLabelCount(before.snap, benchId)) before = h;
    if (stateLabelCount(h.snap, benchId) > stateLabelCount(after.snap, benchId)) after = h;
  }
  return { before, after: after === before ? null : after };
}

// ---------------------------------------------------------------- the data source

export class FixtureDataSource implements DataSource {
  readonly kind = 'fixture' as const;
  readonly scenarioId: ScenarioId;
  private readonly state: DemoState;
  private readonly session: Session;
  private readonly override: SessionOverride;

  constructor(scenarioId: ScenarioId, opts: { state?: DemoState } & SessionOverride = {}) {
    this.scenarioId = scenarioId;
    this.state = opts.state ?? 'normal';
    this.session = sessionFor(scenarioId);
    this.override = { mode: opts.mode, as: opts.as };
  }

  capabilities(): Capabilities {
    return {
      runs: false, labels: true, acceptBench: true, saveSettings: false,
      members: true, saveCapture: true, saveBudget: true, review: true, signOff: true,
      account: true, onboarding: true, preferences: true,
    };
  }

  /** Demo `?step=`: puts the onboarding scenario at that step (docs/12 §5). Every earlier step counts as done. */
  setDemoStep(step: string | null): void {
    if (!isOnboardingStep(step) || this.session.onboarding?.step === step) return;
    this.session.pendingStep = step;
  }

  /** The scenario's onboarding with this session's changes; null when the scenario has none. */
  private ob(s: Scenario): OnboardingState | null {
    if (!s.onboarding) return null;
    const sess = this.session;
    // The fixture holds the finished setup (its step, key and arrivals); a session starts as a fresh sign-up at
    // the first step, and `?step=` jumps ahead.
    if (!sess.onboarding) sess.onboarding = { ...structuredClone(s.onboarding), step: 'org', org_name: '' };
    if (sess.pendingStep) {
      sess.onboarding.step = sess.pendingStep;
      // Jumping past Connect means the requests are in; jumping back to it starts the wait again.
      if (stepIndex(sess.pendingStep) > stepIndex('connect')) sess.clock = { ...sess.clock, all: true };
      else sess.clock = { keyAt: null, all: false };
      sess.pendingStep = null;
    }
    return sess.onboarding;
  }

  /**
   * In the onboarding scenario data appears step by step (docs/12 §7.2): nothing before Connect, workloads
   * after Workloads, runs and Home after Results. Every other scenario is past all steps.
   */
  private before(s: Scenario, step: OnboardingStep): boolean {
    const o = this.ob(s);
    return !!o && stepIndex(o.step) < stepIndex(step);
  }

  /** Applies `?state=`: loading waits forever, error throws the PRD text, empty returns `empty`. */
  private async gate<T>(method: string, empty: () => T, fn: (s: Scenario) => T | Promise<T>): Promise<T> {
    if (this.state === 'loading') return new Promise<T>(() => {});
    if (this.state === 'error') throw new Error(DEMO_ERRORS[method] ?? 'No result: 401 from endpoint.');
    if (this.state === 'empty') return empty();
    return fn(await loadScenario(this.scenarioId));
  }

  getOverview() {
    return this.gate('getOverview', () => ({ org: placeholderOrg(), as_of: new Date(0).toISOString(), snapshots: [] }),
      (s) => ({ org: s.org, as_of: s.as_of, snapshots: s.snapshots.map(({ id, label, as_of }) => ({ id, label, as_of })) }));
  }

  getSources() {
    return this.gate('getSources', () => [], (s) => {
      if (this.before(s, 'connect')) return [];
      if (this.before(s, 'workloads') && !revealed(s.onboarding!.connect.arrivals, this.session.clock, Date.now()).length) return [];
      return s.sources;
    });
  }

  getWorkloads() {
    return this.gate('getWorkloads', () => [], (s) => this.before(s, 'workloads') ? [] : s.workloads.map((w) => {
      const acc = this.session.accepted.get(w.id);
      return acc ? { ...w, current_bench_id: acc } : w;
    }));
  }

  getContenders() { return this.gate('getContenders', () => [], (s) => s.contenders); }

  getModels() {
    return this.gate('getModels', () => [], () => loadModels());
  }

  getSnapshot(id?: string) {
    return this.gate('getSnapshot', () => emptySnapshot(new Date(0).toISOString()), (s) => {
      const last = s.snapshots[s.snapshots.length - 1];
      if (!last || this.before(s, 'results')) return emptySnapshot(s.as_of);
      const snap = id ? s.snapshots.find((x) => x.id === id) : last;
      if (!snap) throw new Error(`Snapshot ${id} not found. Open the latest matrix instead.`);
      return id ? snap : this.withSessionLabels(s, snap);
    });
  }

  /**
   * Default snapshot only (no id asked for). Where the fixture story collects labels between snapshots
   * (agent-tools: judge only, then 30 labels), the matrix starts from the snapshot before the labels and
   * moves towards the labelled result with the labels given in this session; it keeps the earlier
   * snapshot's id and label so the state switch reads true. Once the target is met it is the fixture's
   * last snapshot, unchanged. Asking for a snapshot by id always returns it as stored.
   */
  private withSessionLabels(s: Scenario, snap: Snapshot): Snapshot {
    let base: Snapshot | null = null;
    const runs = snap.runs.map((r) => {
      const path = labelPath(s, r.bench_id, r.contender_id);
      if (!path?.after || path.after.snap !== snap) return r;
      const st = this.computeLabelState(s, r.bench_id, r.contender_id);
      if (st.done >= st.target && st.target > 0) return r;
      base = path.before.snap;
      const b = path.before.run;
      const t = st.target ? st.done / st.target : 0;
      return {
        ...r,
        quality_diff_pts: st.quality_diff_pts, ci_low: st.ci_low, ci_high: st.ci_high, verdict: st.verdict,
        ci95_low: lerp(b.ci95_low, r.ci95_low, t), ci95_high: lerp(b.ci95_high, r.ci95_high, t),
        ci_level: b.ci_level, calibration_mode: b.calibration_mode,
      };
    });
    if (!base) return snap;
    const before: Snapshot = base;
    const bench_states = before.bench_states.map((bb) => {
      const done = (this.session.labels.get(bb.bench_id) ?? []).filter((e) => e.human !== 'skip').length;
      return { ...bb, label_count: bb.label_count + done };
    });
    const done = [...this.session.labels.values()].flat().filter((e) => e.human !== 'skip').length;
    return {
      ...before,
      label: done ? `${before.label} · ${done} labels added this session` : before.label,
      bench_states,
      runs,
    };
  }

  getBench(benchId: string) {
    return this.gate('getBench', () => { throw new Error(`Bench ${benchId} not found.`); }, (s) => {
      const b = s.benches.find((x) => x.id === benchId);
      if (!b) throw new Error(`Bench ${benchId} not found.`);
      return b;
    });
  }

  listBenches(workloadId: string) {
    return this.gate('listBenches', () => [] as Bench[], (s) =>
      s.benches.filter((b) => b.workload_id === workloadId).sort((a, b) => b.version - a.version));
  }

  getBenchDiff(fromId: string, toId: string) {
    return this.gate('getBenchDiff', () => null, (s) =>
      s.bench_diffs.find((d) => d.from_bench_id === fromId && d.to_bench_id === toId) ?? null);
  }

  listCases(q: { benchId: string; contenderId: string; filter: CaseFilter }) {
    return this.gate('listCases', () => [] as Case[], (s) => {
      const keep = (o: string) => {
        switch (q.filter) {
          case 'all': return true;
          case 'worse': return o === 'worse' || o === 'check_fail' || o === 'rule_fail';
          case 'disagreements': return o !== 'agree';
          case 'failed_checks': return o === 'check_fail' || o === 'rule_fail';
        }
      };
      return s.cases
        .filter((c) => c.bench_id === q.benchId && c.contenders[q.contenderId] && keep(c.contenders[q.contenderId]!.outcome))
        .sort((a, b) => (OUTCOME_ORDER[a.contenders[q.contenderId]!.outcome]! - OUTCOME_ORDER[b.contenders[q.contenderId]!.outcome]!) || a.index - b.index);
    });
  }

  getCase(caseId: string) {
    return this.gate('getCase', () => { throw new Error(`Case ${caseId} not found.`); }, (s) => {
      const c = s.cases.find((x) => x.id === caseId);
      if (!c) throw new Error(`Case ${caseId} has no full text in this bench sample. Open a case from the list.`);
      return c;
    });
  }

  getWatches() { return this.gate('getWatches', () => [], (s) => s.watches); }

  /** v4 (docs/13 §5.1): workloads that share review calibration. Optional on DataSource; screens duck-type it. */
  getCalibrationFamilies() {
    return this.gate('getCalibrationFamilies', () => [] as CalibrationFamily[], (s) => s.calibration_families ?? []);
  }

  getWatchEvents() {
    return this.gate('getWatchEvents', () => [], (s) =>
      [...s.watch_events].sort((a, b) => b.detected_at.localeCompare(a.detected_at)));
  }

  getNotifications() { return this.gate('getNotifications', () => [], (s) => s.notifications); }
  getActivity() { return this.gate('getActivity', () => [], (s) => [...s.activity, ...this.session.activity]); }

  // ------------------------------------------------------------ labels

  /**
   * Judged case × contender pairs on this bench: what a human can label. Labels attach to the bench and are
   * reused by every contender, so the pool is every contender's judged cases.
   */
  private labelPairs(s: Scenario, benchId: string): number {
    let n = 0;
    for (const c of s.cases) if (c.bench_id === benchId) for (const e of Object.values(c.contenders)) if (e.judge) n++;
    return n;
  }

  private computeLabelState(s: Scenario, benchId: string, contenderId: string): LabelState {
    const entries = this.session.labels.get(benchId) ?? [];
    const skipped = entries.filter((e) => e.human === 'skip').length;
    const done = entries.filter((e) => e.human !== 'skip').length;
    // The bench's label target (fixtures: 30, 50 when critical), capped by the pairs left to label.
    const wanted = s.benches.find((b) => b.id === benchId)?.label_target ?? 30;
    const target = Math.max(0, Math.min(wanted, this.labelPairs(s, benchId) - skipped));
    const path = labelPath(s, benchId, contenderId);
    if (!path) {
      return { benchId, contenderId, done, target, ci_low: 0, ci_high: 0, quality_diff_pts: 0, verdict: 'not_enough_evidence' };
    }
    const b = path.before.run;
    if (!path.after) {
      return { benchId, contenderId, done, target, ci_low: b.ci_low, ci_high: b.ci_high, quality_diff_pts: b.quality_diff_pts, verdict: b.verdict };
    }
    const a = path.after.run;
    const t = target ? Math.min(1, done / target) : 0;
    const ci_low = lerp(b.ci_low, a.ci_low, t);
    const ci_high = lerp(b.ci_high, a.ci_high, t);
    const verdict: Verdict = t >= 1 ? a.verdict : deriveVerdict(ci_low, ci_high, a.margin_pts);
    return { benchId, contenderId, done, target, ci_low, ci_high, quality_diff_pts: lerp(b.quality_diff_pts, a.quality_diff_pts, t), verdict };
  }

  getLabelState(benchId: string, contenderId: string) {
    return this.gate('getLabelState', () => emptyLabelState(benchId, contenderId), (s) => this.computeLabelState(s, benchId, contenderId));
  }

  submitLabel(i: LabelInput) {
    return this.gate('submitLabel', () => emptyLabelState(i.benchId, i.contenderId), (s) => {
      const list = (this.session.labels.get(i.benchId) ?? []).filter((e) => e.caseId !== i.caseId || e.contenderId !== i.contenderId);
      list.push({ caseId: i.caseId, contenderId: i.contenderId, human: i.human, criteria: i.criteria });
      this.session.labels.set(i.benchId, list);
      return this.computeLabelState(s, i.benchId, i.contenderId);
    });
  }

  undoLabel(benchId: string, contenderId: string) {
    return this.gate('undoLabel', () => emptyLabelState(benchId, contenderId), (s) => {
      const list = this.session.labels.get(benchId) ?? [];
      list.pop();
      this.session.labels.set(benchId, list);
      return this.computeLabelState(s, benchId, contenderId);
    });
  }

  acceptBench(workloadId: string, benchId: string) {
    return this.gate('acceptBench', () => undefined, (s) => {
      if (!s.benches.some((b) => b.id === benchId && b.workload_id === workloadId)) {
        throw new Error(`Bench ${benchId} does not belong to ${workloadId}.`);
      }
      this.session.accepted.set(workloadId, benchId);
    });
  }

  exportDiff(planId: string, format: 'litellm' | 'patch') {
    return this.gate('exportDiff', () => '', async (s) => {
      const snap = await this.getSnapshot();
      const plan = snap.cost_projection.plans.find((p) => p.id === planId);
      if (!plan) throw new Error(`Plan ${planId} not found in the current matrix.`);
      return buildDiff({
        plan, assignments: planAssignments(plan, snap, s.workloads), workloads: s.workloads,
        contenders: s.contenders, asOf: snap.cost_projection.as_of, format,
      });
    });
  }

  // ------------------------------------------------------------ v2: session, members

  private sessionMember(s: Scenario, mode: DeploymentMode, license: 'community' | 'enterprise' | null): Member {
    const members = this.members(s, mode);
    const want = this.override.as;
    const admin = members.find((m) => m.role === 'admin');
    const inviter = admin?.handle ?? members.find((m) => m.role !== 'reviewer')?.handle ?? 'admin';
    const synth = (role: Role): Member => ({
      handle: `${ROLE_PREFIX[role]}.demo`, name: `${ROLE_PREFIX[role]}.demo`, email: null, role,
      access: role === 'reviewer' && mode === 'self_hosted' ? 'review_link' : 'account',
      workload_ids: null, languages: [], invited_by: inviter, invited_at: s.as_of, joined_at: s.as_of,
    });
    if (want) return members.find((m) => m.role === want && m.joined_at) ?? members.find((m) => m.role === want) ?? synth(want);
    const pick = admin ?? members.find((m) => m.role === 'approver') ?? members.find((m) => m.role === 'editor');
    // Self-hosted without the Enterprise licence has no roles: whoever opens the app can use all of it.
    if (mode === 'self_hosted' && license !== 'enterprise') return { ...(pick ?? synth('admin')), role: 'admin' };
    return pick ?? synth('admin');
  }

  private members(s: Scenario, mode: DeploymentMode): Member[] {
    return [...deriveMembers(s, mode), ...this.session.invited];
  }

  private currentSession(s: Scenario): AppSession {
    const deployment = deriveDeployment(s, this.override.mode);
    return { deployment, member: this.sessionMember(s, deployment.mode, deployment.license) };
  }

  private log(s: Scenario, action: ActivityEntry['action'], summary: string, refs: string[]): void {
    this.session.activity.push({ at: s.as_of, actor: this.currentSession(s).member.handle, action, summary, refs });
  }

  getSession() {
    if (this.state === 'loading') return new Promise<AppSession>(() => {});
    if (this.state === 'error') return Promise.reject(new Error(DEMO_ERRORS.getSession));
    // `?state=empty` empties the workspace, not the person looking at it.
    return loadScenario(this.scenarioId).then((s) => this.currentSession(s));
  }

  getMembers() {
    return this.gate('getMembers', () => [] as Member[], (s) => this.members(s, deriveDeployment(s, this.override.mode).mode));
  }

  invite(i: InviteInput) {
    return this.gate('invite', () => { throw new Error(DEMO_ERRORS.invite); }, (s) => {
      const dep = deriveDeployment(s, this.override.mode);
      const linkOnly = dep.mode === 'self_hosted' && dep.license !== 'enterprise';
      if (linkOnly && i.role !== 'reviewer') throw new Error('Without the Enterprise licence, invite reviewers only, by review link.');
      if (!linkOnly && !i.email?.trim()) throw new Error('Enter an email address, for example meera@halden.example.');
      const email = i.email?.trim() || null;
      const n = this.session.invited.length + 1;
      const handle = email ? email.split('@')[0]!.toLowerCase() : `reviewer.link-${n}`;
      if (this.members(s, dep.mode).some((m) => m.handle === handle)) throw new Error(`${handle} is already a member.`);
      const me = this.currentSession(s).member.handle;
      const member: Member = {
        handle, name: handle, email, role: i.role, access: linkOnly ? 'review_link' : 'account',
        workload_ids: i.workloadIds, languages: i.languages, invited_by: me, invited_at: s.as_of, joined_at: null,
      };
      this.session.invited.push(member);
      this.log(s, 'member.invited', `${handle} invited as ${i.role}`, [handle]);
      const token = `rl_${(n * 2654435761 >>> 0).toString(36)}${handle.length.toString(36)}`;
      return { member, reviewLink: linkOnly ? `${dep.app_url}/review?link=${token}` : null };
    });
  }

  // ------------------------------------------------------------ v2: capture, budget, estimate

  getCapture() {
    return this.gate('getCapture', emptyCapture, (s) => this.session.capture ?? deriveCapture(s));
  }

  saveCapture(c: CaptureSettings) {
    return this.gate('saveCapture', () => c, (s) => {
      const bad = (r: number) => !Number.isFinite(r) || r < 0 || r > 1;
      if (bad(c.default_sample_rate) || c.workloads.some((w) => bad(w.sample_rate))) throw new Error('Enter a rate between 0 and 100%.');
      if (!Number.isInteger(c.retention_days) || c.retention_days < 1) throw new Error('Enter retention as a whole number of days, for example 30.');
      this.session.capture = c;
      this.log(s, 'capture.changed', 'Capture settings changed', c.workloads.map((w) => w.workload_id));
      return c;
    });
  }

  getBudget() {
    return this.gate('getBudget', () => emptyBudget(), (s) => this.session.budget ?? deriveBudget(s));
  }

  saveBudget(b: BudgetInput) {
    return this.gate('saveBudget', () => { throw new Error(DEMO_ERRORS.saveBudget); }, (s) => {
      if (b.monthly_usd !== null && (!Number.isFinite(b.monthly_usd) || b.monthly_usd < 0)) {
        throw new Error('Enter a monthly amount in dollars, for example 600.');
      }
      const prev = this.session.budget ?? deriveBudget(s);
      const pins = new Map(b.workloads.filter((w) => w.pinned || b.allocation === 'manual').map((w) => [w.workload_id, w.allocated_usd]));
      const pinned = [...pins.values()].reduce((n, v) => n + v, 0);
      if (b.monthly_usd !== null && pinned > b.monthly_usd) {
        throw new Error(`Pinned amounts add up to more than the monthly budget. Lower a pin or raise the budget above $${fmtCount(Math.ceil(pinned))}.`);
      }
      const alloc = allocate(b.monthly_usd, s.workloads, pins);
      const spent = new Map(prev.workloads.map((w) => [w.workload_id, w.spent_usd]));
      const next: EvalBudget = {
        ...prev, monthly_usd: b.monthly_usd, allocation: b.allocation, early_stop: b.early_stop,
        workloads: s.workloads.map((w) => ({
          workload_id: w.id, allocated_usd: alloc.get(w.id) ?? 0, spent_usd: spent.get(w.id) ?? 0,
          pinned: b.workloads.find((x) => x.workload_id === w.id)?.pinned ?? false,
        })),
      };
      this.session.budget = next;
      this.log(s, 'budget.changed', b.monthly_usd === null ? 'Monthly eval budget removed' : `Monthly eval budget set to $${fmtCount(b.monthly_usd)}`, []);
      return next;
    });
  }

  estimateRun(q: { benchIds: string[]; contenderIds: string[] }) {
    return this.gate('estimateRun', () => ({ calls: 0, usd: 0, usd_low: 0, usd_high: 0, minutes: 0, budget_left_usd: null, over_budget_usd: 0 }),
      (s) => estimate(s, this.session.budget ?? deriveBudget(s), q.benchIds, q.contenderIds));
  }

  getLive() { return this.gate('getLive', () => null, (s) => (this.before(s, 'results') ? null : s.live ?? null)); }

  // ------------------------------------------------------------ v2: review

  getRubric(workloadId: string) {
    return this.gate('getRubric', () => null, (s) =>
      this.session.rubrics.get(workloadId) ?? s.rubrics?.find((r) => r.workload_id === workloadId) ?? null);
  }

  saveRubric(r: Omit<Rubric, 'version' | 'updated_at' | 'updated_by'>) {
    return this.gate('saveRubric', () => { throw new Error(DEMO_ERRORS.saveRubric); }, (s) => {
      if (!s.workloads.some((w) => w.id === r.workload_id)) throw new Error(`Workload ${r.workload_id} not found.`);
      if (!(r.double_review_share >= 0 && r.double_review_share <= 1)) throw new Error('Enter a double-review share between 0 and 100%.');
      const prev = this.session.rubrics.get(r.workload_id) ?? s.rubrics?.find((x) => x.workload_id === r.workload_id);
      const next: Rubric = { ...r, version: (prev?.version ?? 0) + 1, updated_at: s.as_of, updated_by: this.currentSession(s).member.handle };
      this.session.rubrics.set(r.workload_id, next);
      this.log(s, 'rubric.updated', `Rubric for ${r.workload_id} saved as v${next.version}`, [r.workload_id]);
      return next;
    });
  }

  listAssignments(q: { reviewer?: string } = {}) {
    return this.gate('listAssignments', () => [] as ReviewAssignment[], (s) =>
      [...(s.review_assignments ?? []), ...this.session.assignments].filter((a) => !q.reviewer || a.reviewer === q.reviewer));
  }

  getAgreement(benchId: string) {
    return this.gate('getAgreement', () => null, (s) => s.agreement?.find((a) => a.bench_id === benchId) ?? null);
  }

  assign(i: AssignInput) {
    return this.gate('assign', () => { throw new Error(DEMO_ERRORS.assign); }, (s) => {
      const bench = s.benches.find((b) => b.id === i.benchId);
      if (!bench) throw new Error(`Bench ${i.benchId} not found.`);
      if (!s.contenders.some((c) => c.id === i.contenderId)) throw new Error(`Contender ${i.contenderId} not found.`);
      if (!this.members(s, deriveDeployment(s, this.override.mode).mode).some((m) => m.handle === i.reviewer)) {
        throw new Error(`${i.reviewer} is not a member. Invite them first.`);
      }
      if (!Number.isInteger(i.cases) || i.cases < 1 || i.cases > bench.case_count) {
        throw new Error(`Enter a number of cases between 1 and ${fmtCount(bench.case_count)}.`);
      }
      // Sampled cases (with full text) first, then the rest of the bench by number.
      const ids = s.cases.filter((c) => c.bench_id === bench.id).map((c) => c.id);
      for (let k = 1; ids.length < i.cases && k <= bench.case_count; k++) {
        const id = `${bench.id}:c${String(k).padStart(4, '0')}`;
        if (!ids.includes(id)) ids.push(id);
      }
      const a: ReviewAssignment = {
        id: `asg-${bench.id}-${this.session.assignments.length + 1}`, bench_id: bench.id, contender_id: i.contenderId, reviewer: i.reviewer,
        case_ids: ids.slice(0, i.cases), done: 0, double_reviewed: 0, assigned_by: this.currentSession(s).member.handle,
        assigned_at: s.as_of, due_on: i.dueOn, status: 'open',
      };
      this.session.assignments.push(a);
      this.log(s, 'review.assigned', `${plural(i.cases, 'case')} of ${bench.id} assigned to ${i.reviewer}`, [bench.id, i.reviewer]);
      return a;
    });
  }

  listCuration(benchId: string) {
    return this.gate('listCuration', () => [] as CurationAction[], (s) =>
      [...(s.curation ?? []), ...this.session.curation].filter((c) => c.bench_id === benchId));
  }

  curate(i: CurateInput) {
    return this.gate('curate', () => { throw new Error(DEMO_ERRORS.curate); }, (s) => {
      const bench = s.benches.find((b) => b.id === i.bench_id);
      if (!bench) throw new Error(`Bench ${i.bench_id} not found.`);
      if (!i.note.trim()) throw new Error('Write a note: what is wrong with this case, in one sentence.');
      const c: CurationAction = {
        ...i, note: i.note.trim(), id: `cur-${bench.id}-${this.session.curation.length + 1}`,
        by: this.currentSession(s).member.handle, at: s.as_of, applies_to_version: bench.version + 1,
      };
      this.session.curation.push(c);
      this.log(s, 'case.curated', `${i.case_id}: ${i.action.replace('_', ' ')}`, [i.bench_id, i.case_id]);
      return c;
    });
  }

  // ------------------------------------------------------------ v2: sign-off

  listSignOffs() {
    return this.gate('listSignOffs', () => [] as SignOff[], (s) =>
      // Newest first; this session's decisions (recorded at the data's as_of) before the scenario's own.
      [...this.session.signOffs].reverse().concat(s.sign_offs ?? []).sort((a, b) => b.recorded_at.localeCompare(a.recorded_at)));
  }

  recordSignOff(i: SignOffInput) {
    return this.gate('recordSignOff', () => { throw new Error(DEMO_ERRORS.recordSignOff); }, async (s) => {
      const me = this.currentSession(s).member;
      if (!canSignOff(me.role)) throw new Error('Only an approver records a decision.');
      if (!i.note.trim()) throw new Error('Write a note for the audit trail, for example "Before the 2027-01-01 price change."');
      const snap = s.snapshots.find((x) => x.id === i.snapshotId) ?? await this.getSnapshot();
      const plan = snap.cost_projection.plans.find((p) => p.id === i.planId);
      if (!plan) throw new Error(`Plan ${i.planId} not found in this matrix.`);
      const benchW = new Map(s.benches.map((b) => [b.id, b.workload_id]));
      const moves = signOffMoves(plan, snap, s.workloads, benchW);
      const problem = signOffProblem(plan, moves);
      if (problem) throw new Error(problem);
      const diff = await this.exportDiff(plan.id, i.format);
      const so: SignOff = {
        id: `so-${this.session.signOffs.length + 1}-${plan.id}`, snapshot_id: snap.id, plan_id: plan.id, approver: me.handle,
        recorded_at: s.as_of, note: i.note.trim(),
        moves: moves.map((m) => ({
          workload_id: m.workload_id, from_contender_id: m.from_contender_id, to_contender_id: m.to_contender_id,
          run_id: m.run?.id ?? '', verdict: m.verdict, least_bad: m.least_bad,
        })),
        diff_format: i.format, diff_sha256: await sha256Hex(diff),
      };
      this.session.signOffs.push(so);
      this.log(s, 'signoff.recorded', `Decision recorded on "${plan.label}": ${plural(moves.length, 'workload')}`, [plan.id, ...moves.map((m) => m.workload_id)]);
      return so;
    });
  }

  // ------------------------------------------------------------ v3: account, onboarding, Home, preferences

  /** The Cloud account: the scenario's stub, or one derived from it; this session's organisations on top. Null in self-hosted. */
  getAccount() {
    if (this.state === 'loading') return new Promise<AccountStub | null>(() => {});
    if (this.state === 'error') return Promise.reject(new Error(DEMO_ERRORS.getAccount));
    // Like getSession, `?state=empty` empties the workspace, not the account.
    return loadScenario(this.scenarioId).then((s) => this.account(s));
  }

  private account(s: Scenario): AccountStub | null {
    const sess = this.currentSession(s);
    if (sess.deployment.mode !== 'cloud') return null;
    const members = this.members(s, 'cloud').length;
    const base = s.account ?? deriveAccount(s, sess.member, members, (this.session.budget ?? deriveBudget(s)).spent_usd);
    const orgs = [...base.orgs, ...this.session.orgs.filter((o) => !base.orgs.some((b) => b.id === o.id))];
    return { ...base, orgs, current_org_id: this.session.currentOrgId ?? base.current_org_id };
  }

  createOrg(i: { name: string }) {
    return this.gate('createOrg', () => { throw new Error(DEMO_ERRORS.createOrg); }, (s) => {
      const name = i.name.trim().replace(/\s+/g, ' ');
      if (!name) throw new Error('Enter a name, for example Halden Payments.');
      const acc = this.account(s);
      if (!acc) throw new Error('Organisations are part of ModelSure Cloud. A self-hosted install has one.');
      const same = acc.orgs.find((o) => o.name.toLowerCase() === name.toLowerCase());
      const id = same?.id ?? orgIdFor(name);
      if (!same) this.session.orgs.push({ id, name, role: 'admin' });
      this.session.currentOrgId = id;
      const o = this.ob(s);
      if (o) o.org_name = name;
      return this.account(s)!;
    });
  }

  switchOrg(orgId: string) {
    return this.gate('switchOrg', () => { throw new Error(DEMO_ERRORS.switchOrg); }, (s) => {
      const acc = this.account(s);
      if (!acc?.orgs.some((o) => o.id === orgId)) throw new Error(`Organisation ${orgId} not found. Pick one from the list.`);
      this.session.currentOrgId = orgId;
      return this.account(s)!;
    });
  }

  /** Stub: checks the address and remembers it. No email is sent. */
  requestSignIn(i: { email: string; intent: 'create' | 'log_in' }) {
    return this.gate('requestSignIn', () => ({ stub: true as const }), () => {
      const email = i.email.trim();
      if (!EMAIL_RE.test(email)) throw new Error('Enter an email address, for example dev@company.com.');
      this.session.email = email;
      return { stub: true as const };
    });
  }

  getDashboard() {
    return this.gate('getDashboard', () => null, (s) => (this.before(s, 'results') ? null : s.dashboard ?? null));
  }

  /** The onboarding as this session left it, with only the requests that have "arrived" so far. */
  getOnboarding() {
    return this.gate('getOnboarding', () => null, (s) => {
      const o = this.ob(s);
      if (!o || o.step === 'done') return null;
      return this.onboardingView(o);
    });
  }

  private onboardingView(o: OnboardingState): OnboardingState {
    const arrivals = revealed(o.connect.arrivals, this.session.clock, Date.now());
    const pastConnect = stepIndex(o.step) > stepIndex('connect');
    return {
      ...o,
      email: this.session.email ?? o.email,
      connect: {
        ...o.connect,
        key_last4: this.session.clock.keyAt !== null ? DEMO_INGEST_KEY.last4 : pastConnect ? o.connect.key_last4 : null,
        first_request_at: arrivals[0]?.at ?? null,
        arrivals,
      },
    };
  }

  saveOnboarding(p: OnboardingPatch) {
    return this.gate('saveOnboarding', () => { throw new Error(DEMO_ERRORS.saveOnboarding); }, (s) => {
      const o = this.ob(s);
      if (!o || o.step === 'done') throw new Error('Setup is already finished for this organisation. Open Home.');
      if (p.org_name !== undefined && !p.org_name.trim()) throw new Error('Enter a name, for example Halden Payments.');
      if (p.chosen_model_ids !== undefined && !p.chosen_model_ids.length) throw new Error('Choose at least one model.');
      if (p.monthlyUsd !== undefined && (!Number.isFinite(p.monthlyUsd) || p.monthlyUsd <= 0)) {
        throw new Error('Enter a monthly amount in dollars, for example 100.');
      }
      if (p.sampleRate !== undefined && (!Number.isFinite(p.sampleRate) || p.sampleRate <= 0 || p.sampleRate > 1)) {
        throw new Error('Enter a sampling rate between 1 and 100%.');
      }
      if (p.org_name !== undefined) o.org_name = p.org_name.trim();
      if (p.chosen_model_ids !== undefined) o.chosen_model_ids = [...p.chosen_model_ids];
      if (p.via !== undefined) {
        o.connect.via = p.via;
        // A file is read at once: every request in it counts.
        if (p.via === 'file') this.session.clock = { ...this.session.clock, all: true };
      }
      if (p.monthlyUsd !== undefined) {
        const prev = this.session.budget ?? deriveBudget(s);
        const alloc = allocate(p.monthlyUsd, s.workloads, new Map());
        this.session.budget = {
          ...prev, monthly_usd: p.monthlyUsd,
          workloads: prev.workloads.map((w) => ({ ...w, allocated_usd: alloc.get(w.workload_id) ?? 0 })),
        };
      }
      if (p.sampleRate !== undefined) {
        const prev = this.session.capture ?? deriveCapture(s);
        const rate = p.sampleRate;
        this.session.capture = { ...prev, default_sample_rate: rate, workloads: prev.workloads.map((w) => ({ ...w, sample_rate: rate })) };
      }
      if (p.step !== undefined) o.step = p.step;
      return this.onboardingView(o);
    });
  }

  suggestModels(q: { workloadIds: string[] }) {
    return this.gate('suggestModels', () => [] as ModelSuggestion[], (s) => {
      void q; // one list for the whole organisation in the fixtures
      return this.ob(s)?.suggestions ?? [];
    });
  }

  createIngestKey() {
    return this.gate('createIngestKey', () => { throw new Error(DEMO_ERRORS.createIngestKey); }, () => {
      this.session.clock = { keyAt: Date.now(), all: false };
      return { ...DEMO_INGEST_KEY };
    });
  }

  getPreferences() {
    if (this.state === 'loading') return new Promise<Preferences>(() => {});
    if (this.state === 'error') return Promise.reject(new Error(DEMO_ERRORS.getPreferences));
    return loadScenario(this.scenarioId).then((s) => this.session.prefs ?? this.currentSession(s).member.preferences ?? { detail: 'simple' as const });
  }

  savePreferences(p: Preferences) {
    if (this.state === 'error') return Promise.reject(new Error(DEMO_ERRORS.savePreferences));
    if (p.detail !== 'simple' && p.detail !== 'detailed') return Promise.reject(new Error('Choose Simple or Detailed.'));
    this.session.prefs = { detail: p.detail };
    return Promise.resolve({ ...this.session.prefs });
  }

  // ---- real comparisons: the demo plays recorded scenarios and never calls a model.
  importTraffic(_file: File): Promise<ImportResult> { return Promise.reject(new Error(DEMO_ONLY)); }
  addContender(_i: AddContenderInput): Promise<Contender> { return Promise.reject(new Error(DEMO_ONLY)); }
  discoverWorkloads(): Promise<{ jobId: string }> { return Promise.reject(new Error(DEMO_ONLY)); }
  buildBench(_i: { workloadId: string; cases?: number }): Promise<{ jobId: string }> { return Promise.reject(new Error(DEMO_ONLY)); }
  getJob(jobId: string): Promise<JobState> { return Promise.reject(new Error(`Job ${jobId} not found: the demo runs no jobs.`)); }
  startRun(_i: StartRunInput): Promise<{ runs: RunProgress[] }> { return Promise.reject(new Error(DEMO_ONLY)); }
  listRuns(_q?: { ids?: string[] }): Promise<RunProgress[]> { return Promise.resolve([]); }
}

/** Why a real-comparison action does nothing in the demo. */
const DEMO_ONLY = 'The demo shows recorded results and does not call any model. Run `modelsure serve` to compare models on your own traffic.';

function emptyLabelState(benchId: string, contenderId: string): LabelState {
  return { benchId, contenderId, done: 0, target: 0, ci_low: 0, ci_high: 0, quality_diff_pts: 0, verdict: 'not_enough_evidence' };
}

function placeholderOrg(): Scenario['org'] {
  return { id: '', name: '', deployment: '', monthly_llm_spend_usd: 0, teams: [] };
}

function emptyCapture(): CaptureSettings {
  return { default_sample_rate: 0, workloads: [], max_stored_bodies: null, stored_bodies: 0, retention_days: 30, redact: false };
}

/** No workspace data: no month either, so nothing dated 1970 is shown. */
function emptyBudget(): EvalBudget {
  return {
    month: '', monthly_usd: null, max_run_usd: 25, allocation: 'share_of_spend', early_stop: true,
    spent_usd: 0, committed_usd: 0, saved_by_early_stop_usd: 0, workloads: [], held_runs: [],
  };
}
