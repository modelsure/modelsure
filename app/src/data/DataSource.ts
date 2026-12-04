// The one interface every screen reads through (build plan §3.2; additive changes only).
// FixtureDataSource implements it on fixtures/data; HttpDataSource calls the /api/v1 API of `modelsure serve`.
import type {
  AccountStub, ActivityEntry, Agreement, Bench, BenchDiff, CaptureSettings, Case, Contender, CurationAction, Dashboard, Deployment,
  EvalBudget, ISODate, Label, LiveState, Member, Model, ModelSuggestion, Notification, OnboardingState, Org, Preferences,
  ReviewAssignment, Role, Rubric, RunEstimate, Scenario, SignOff, Snapshot, Source, Verdict, Watch, WatchEvent, Workload,
} from '@fixtures/types';

export type ScenarioId = Scenario['id'];
export type CaseFilter = 'all' | 'worse' | 'disagreements' | 'failed_checks';
export interface Capabilities { runs: boolean; labels: boolean; acceptBench: boolean; saveSettings: boolean;
  members: boolean; saveCapture: boolean; saveBudget: boolean; review: boolean; signOff: boolean;
  // v3 (docs/12 §7.2)
  account: boolean; onboarding: boolean; preferences: boolean;
  /** Real traffic: import a file from the browser. Absent means false. */
  importFile?: boolean }
/** Who is looking and where the app runs (v2 spec §3.2). */
export interface Session { deployment: Deployment; member: Member }
export interface InviteInput { email: string | null; role: Role; workloadIds: string[] | null; languages: string[] }
export type BudgetInput = Pick<EvalBudget, 'monthly_usd' | 'allocation' | 'early_stop' | 'workloads'>;
export interface AssignInput { benchId: string; contenderId: string; reviewer: string; cases: number; dueOn: ISODate | null }
export type CurateInput = Pick<CurationAction, 'bench_id' | 'case_id' | 'action' | 'note'>;
export interface SignOffInput { snapshotId: string; planId: string; note: string; format: 'litellm' | 'patch' }
export interface LabelInput { benchId: string; contenderId: string; caseId: string; human: Label['human'] | 'skip'; criteria?: string[] }
export interface LabelState {
  benchId: string; contenderId: string; done: number; target: number;
  ci_low: number; ci_high: number; quality_diff_pts: number; verdict: Verdict;
}

/** A comparison run as it progresses (`modelsure serve` only). `done` of `total` cases so far. */
export interface RunProgress {
  id: string; bench_id: string; contender_id: string; state: 'queued' | 'running' | 'done' | 'held' | 'failed';
  done: number; total: number; verdict: Verdict | null; error: string | null; created_at: ISODate;
}
/** Background work (finding workloads, building a benchmark) as it progresses. */
export interface JobState {
  id: string; kind: string; state: 'queued' | 'running' | 'done' | 'held' | 'failed';
  progress: { done?: number; total?: number } | null; result: Record<string, unknown> | null; error: string | null;
}
/** What importing a file did. `problems` holds up to 20 plain sentences, one per line that could not be read. */
export interface ImportResult {
  file: string; accepted: number; duplicates: number; bodies_kept: number; rejected: number; problems: string[]; workloads: string[];
}
export interface AddContenderInput { modelId: string; endpoint?: string | null; inputPricePerM?: number; outputPricePerM?: number }
export interface StartRunInput { benchIds: string[]; contenderIds: string[]; allowOverBudget?: boolean }

export interface DataSource {
  readonly kind: 'fixture' | 'http';
  capabilities(): Capabilities;
  getOverview(): Promise<{ org: Org; as_of: ISODate; snapshots: Pick<Snapshot, 'id' | 'label' | 'as_of'>[] }>;
  getSources(): Promise<Source[]>;
  getWorkloads(): Promise<Workload[]>;
  getContenders(): Promise<Contender[]>;
  getModels(): Promise<Model[]>;
  getSnapshot(id?: string): Promise<Snapshot>;              // default: last snapshot ('current' or 'after')
  getBench(benchId: string): Promise<Bench>;
  listBenches(workloadId: string): Promise<Bench[]>;        // all versions, newest first
  getBenchDiff(fromId: string, toId: string): Promise<BenchDiff | null>;
  listCases(q: { benchId: string; contenderId: string; filter: CaseFilter }): Promise<Case[]>; // worst first
  getCase(caseId: string): Promise<Case>;
  getWatches(): Promise<Watch[]>;
  getWatchEvents(): Promise<WatchEvent[]>;                  // newest first
  getNotifications(): Promise<Notification[]>;
  getActivity(): Promise<ActivityEntry[]>;
  getLabelState(benchId: string, contenderId: string): Promise<LabelState>;
  submitLabel(i: LabelInput): Promise<LabelState>;
  undoLabel(benchId: string, contenderId: string): Promise<LabelState>;
  acceptBench(workloadId: string, benchId: string): Promise<void>;
  exportDiff(planId: string, format: 'litellm' | 'patch'): Promise<string>;

  // ---- v2 (docs/11-v2-spec.md §4.2)
  getSession(): Promise<Session>;
  getMembers(): Promise<Member[]>;
  invite(i: InviteInput): Promise<{ member: Member; reviewLink: string | null }>;
  getCapture(): Promise<CaptureSettings>;
  saveCapture(c: CaptureSettings): Promise<CaptureSettings>;
  getBudget(): Promise<EvalBudget>;
  saveBudget(b: BudgetInput): Promise<EvalBudget>;
  estimateRun(q: { benchIds: string[]; contenderIds: string[] }): Promise<RunEstimate>;
  /** null when no continuous source. */
  getLive(): Promise<LiveState | null>;
  getRubric(workloadId: string): Promise<Rubric | null>;
  saveRubric(r: Omit<Rubric, 'version' | 'updated_at' | 'updated_by'>): Promise<Rubric>;
  listAssignments(q?: { reviewer?: string }): Promise<ReviewAssignment[]>;
  getAgreement(benchId: string): Promise<Agreement | null>;
  assign(i: AssignInput): Promise<ReviewAssignment>;
  listCuration(benchId: string): Promise<CurationAction[]>;
  curate(i: CurateInput): Promise<CurationAction>;
  listSignOffs(): Promise<SignOff[]>;                         // newest first
  recordSignOff(i: SignOffInput): Promise<SignOff>;

  // ---- v3 (docs/12-plain-language-and-cloud.md §7.2)
  /** null in self-hosted. */
  getAccount(): Promise<AccountStub | null>;
  createOrg(i: { name: string }): Promise<AccountStub>;
  switchOrg(orgId: string): Promise<AccountStub>;
  requestSignIn(i: { email: string; intent: 'create' | 'log_in' }): Promise<{ stub: true }>;
  /** null before first results. */
  getDashboard(): Promise<Dashboard | null>;
  /** null when done or not applicable. */
  getOnboarding(): Promise<OnboardingState | null>;
  saveOnboarding(p: OnboardingPatch): Promise<OnboardingState>;
  suggestModels(q: { workloadIds: string[] }): Promise<ModelSuggestion[]>;
  /** Fixture: a fixed demo key, shown once. */
  createIngestKey(): Promise<{ key: string; last4: string }>;
  getPreferences(): Promise<Preferences>;
  savePreferences(p: Preferences): Promise<Preferences>;

  // ---- real comparisons (`modelsure serve`; the demo answers with a short explanation instead)
  /** Reads a JSON or JSON Lines file of past requests, then looks for workloads. */
  importTraffic(file: File): Promise<ImportResult>;
  /** Adds a model to compare. Its price comes from the model feed unless given. */
  addContender(i: AddContenderInput): Promise<Contender>;
  /** Looks for workloads in the traffic received so far. */
  discoverWorkloads(): Promise<{ jobId: string }>;
  /** Freezes a new benchmark version from a workload's kept requests. */
  buildBench(i: { workloadId: string; cases?: number }): Promise<{ jobId: string }>;
  getJob(jobId: string): Promise<JobState>;
  /** Tests every model on every benchmark given. Runs over the testing budget are held, not dropped. */
  startRun(i: StartRunInput): Promise<{ runs: RunProgress[] }>;
  /** These runs, or every run when no ids are given. */
  listRuns(q?: { ids?: string[] }): Promise<RunProgress[]>;
}

export type OnboardingPatch = Partial<Pick<OnboardingState, 'step' | 'org_name' | 'chosen_model_ids'>> & {
  via?: OnboardingState['connect']['via']; monthlyUsd?: number; sampleRate?: number;
};

/** Demo-only `?state=` values. Product screens never read this; the data source applies it. */
export type DemoState = 'normal' | 'loading' | 'empty' | 'error';
