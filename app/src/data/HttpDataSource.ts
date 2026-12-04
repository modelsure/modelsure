// DataSource over the API of `modelsure serve`: each method maps to GET|POST /api/v1/<method-in-kebab>.
// Errors arrive as {"ok": false, "error": "<one plain sentence>"}; that sentence becomes the Error message.
import type {
  AccountStub, Dashboard, ModelSuggestion, OnboardingState, Preferences,
  ActivityEntry, Agreement, Bench, BenchDiff, CaptureSettings, Case, Contender, CurationAction, EvalBudget, LiveState, Member,
  Model, Notification, ReviewAssignment, Rubric, RunEstimate, SignOff, Snapshot, Source, Watch, WatchEvent, Workload,
} from '@fixtures/types';
import type {
  AddContenderInput, AssignInput, BudgetInput, CaseFilter, Capabilities, CurateInput, DataSource, ImportResult, InviteInput, JobState,
  LabelInput, LabelState, OnboardingPatch, RunProgress, Session, SignOffInput, StartRunInput,
} from './DataSource';
import { runtimeConfig } from './runtimeConfig';

const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** Everything off until the server says otherwise: a missing capability hides a control, it never breaks one. */
const NONE: Capabilities = {
  runs: false, labels: false, acceptBench: false, saveSettings: false, members: false, saveCapture: false, saveBudget: false,
  review: false, signOff: false, account: false, onboarding: false, preferences: false, importFile: false,
};

/** The server's own sentence for a failed request, or a plain one when it sent none. */
export async function errorFrom(res: Response, path: string): Promise<Error> {
  const text = await res.text().catch(() => '');
  try {
    const body = JSON.parse(text) as { error?: unknown; detail?: unknown };
    if (typeof body.error === 'string' && body.error) return new Error(body.error);
    if (typeof body.detail === 'string' && body.detail) return new Error(body.detail);
  } catch {
    // Not JSON: fall through.
  }
  if (res.status === 401 || res.status === 403) return new Error('ModelSure did not let this browser in. Open the link `modelsure serve` printed, with its token.');
  if (res.status >= 500) return new Error(`ModelSure answered ${res.status} for ${path}. Check the server's terminal for the cause.`);
  return new Error(`ModelSure answered ${res.status} for ${path}.`);
}

export class HttpDataSource implements DataSource {
  readonly kind = 'http' as const;
  private readonly base: string;
  constructor(base = '/api/v1') { this.base = base; }

  private async get<T>(method: string, q: Record<string, string | undefined> = {}): Promise<T> {
    const qs = new URLSearchParams(Object.entries(q).filter((e): e is [string, string] => e[1] !== undefined)).toString();
    const path = `${this.base}/${kebab(method)}`;
    const res = await this.send(`${path}${qs ? `?${qs}` : ''}`, { headers: { accept: 'application/json' } });
    if (!res.ok) throw await errorFrom(res, path);
    return res.json() as Promise<T>;
  }

  private async post<T>(method: string, body: unknown, q = ''): Promise<T> {
    const path = `${this.base}/${kebab(method)}`;
    const raw = body instanceof Blob;
    const res = await this.send(`${path}${q}`, {
      method: 'POST',
      headers: { 'content-type': raw ? 'application/octet-stream' : 'application/json', accept: 'application/json' },
      body: raw ? body : JSON.stringify(body),
    });
    if (!res.ok) throw await errorFrom(res, path);
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  private async send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(url, { credentials: 'same-origin', ...init });
    } catch {
      throw new Error('Could not reach ModelSure. Check that `modelsure serve` is still running.');
    }
  }

  capabilities(): Capabilities {
    return runtimeConfig().capabilities ?? NONE;
  }
  getOverview() { return this.get<Awaited<ReturnType<DataSource['getOverview']>>>('getOverview'); }
  getSources() { return this.get<Source[]>('getSources'); }
  getWorkloads() { return this.get<Workload[]>('getWorkloads'); }
  getContenders() { return this.get<Contender[]>('getContenders'); }
  getModels() { return this.get<Model[]>('getModels'); }
  getSnapshot(id?: string) { return this.get<Snapshot>('getSnapshot', { id }); }
  getBench(benchId: string) { return this.get<Bench>('getBench', { benchId }); }
  listBenches(workloadId: string) { return this.get<Bench[]>('listBenches', { workloadId }); }
  getBenchDiff(fromId: string, toId: string) { return this.get<BenchDiff | null>('getBenchDiff', { fromId, toId }); }
  listCases(q: { benchId: string; contenderId: string; filter: CaseFilter }) { return this.get<Case[]>('listCases', q); }
  getCase(caseId: string) { return this.get<Case>('getCase', { caseId }); }
  getWatches() { return this.get<Watch[]>('getWatches'); }
  getWatchEvents() { return this.get<WatchEvent[]>('getWatchEvents'); }
  getNotifications() { return this.get<Notification[]>('getNotifications'); }
  getActivity() { return this.get<ActivityEntry[]>('getActivity'); }
  getLabelState(benchId: string, contenderId: string) { return this.get<LabelState>('getLabelState', { benchId, contenderId }); }
  submitLabel(i: LabelInput) { return this.post<LabelState>('submitLabel', i); }
  undoLabel(benchId: string, contenderId: string) { return this.post<LabelState>('undoLabel', { benchId, contenderId }); }
  acceptBench(workloadId: string, benchId: string) { return this.post<void>('acceptBench', { workloadId, benchId }); }
  exportDiff(planId: string, format: 'litellm' | 'patch') { return this.post<string>('exportDiff', { planId, format }); }

  // v2 (spec §4.2)
  getSession() { return this.get<Session>('getSession'); }
  getMembers() { return this.get<Member[]>('getMembers'); }
  invite(i: InviteInput) { return this.post<{ member: Member; reviewLink: string | null }>('invite', i); }
  getCapture() { return this.get<CaptureSettings>('getCapture'); }
  saveCapture(c: CaptureSettings) { return this.post<CaptureSettings>('saveCapture', c); }
  getBudget() { return this.get<EvalBudget>('getBudget'); }
  saveBudget(b: BudgetInput) { return this.post<EvalBudget>('saveBudget', b); }
  estimateRun(q: { benchIds: string[]; contenderIds: string[] }) {
    return this.get<RunEstimate>('estimateRun', { benchIds: q.benchIds.join(','), contenderIds: q.contenderIds.join(',') });
  }
  getLive() { return this.get<LiveState | null>('getLive'); }
  getRubric(workloadId: string) { return this.get<Rubric | null>('getRubric', { workloadId }); }
  saveRubric(r: Omit<Rubric, 'version' | 'updated_at' | 'updated_by'>) { return this.post<Rubric>('saveRubric', r); }
  listAssignments(q: { reviewer?: string } = {}) { return this.get<ReviewAssignment[]>('listAssignments', q); }
  getAgreement(benchId: string) { return this.get<Agreement | null>('getAgreement', { benchId }); }
  assign(i: AssignInput) { return this.post<ReviewAssignment>('assign', i); }
  listCuration(benchId: string) { return this.get<CurationAction[]>('listCuration', { benchId }); }
  curate(i: CurateInput) { return this.post<CurationAction>('curate', i); }
  listSignOffs() { return this.get<SignOff[]>('listSignOffs'); }
  recordSignOff(i: SignOffInput) { return this.post<SignOff>('recordSignOff', i); }

  // v3 (docs/12 §7.2). `modelsure serve` has no accounts: getAccount answers null there.
  getAccount() { return this.get<AccountStub | null>('getAccount'); }
  createOrg(i: { name: string }) { return this.post<AccountStub>('createOrg', i); }
  switchOrg(orgId: string) { return this.post<AccountStub>('switchOrg', { orgId }); }
  requestSignIn(i: { email: string; intent: 'create' | 'log_in' }) { return this.post<{ stub: true }>('requestSignIn', i); }
  getDashboard() { return this.get<Dashboard | null>('getDashboard'); }
  getOnboarding() { return this.get<OnboardingState | null>('getOnboarding'); }
  saveOnboarding(p: OnboardingPatch) { return this.post<OnboardingState>('saveOnboarding', p); }
  suggestModels(q: { workloadIds: string[] }) { return this.get<ModelSuggestion[]>('suggestModels', { workloadIds: q.workloadIds.join(',') }); }
  createIngestKey() { return this.post<{ key: string; last4: string }>('createIngestKey', {}); }
  getPreferences() { return this.get<Preferences>('getPreferences'); }
  savePreferences(p: Preferences) { return this.post<Preferences>('savePreferences', p); }

  // real comparisons
  importTraffic(file: File) {
    return this.post<ImportResult>('importTraffic', file, `?${new URLSearchParams({ name: file.name })}`);
  }
  addContender(i: AddContenderInput) { return this.post<Contender>('addContender', i); }
  discoverWorkloads() { return this.post<{ jobId: string }>('discoverWorkloads', {}); }
  buildBench(i: { workloadId: string; cases?: number }) { return this.post<{ jobId: string }>('buildBench', i); }
  getJob(jobId: string) { return this.get<JobState>('getJob', { jobId }); }
  startRun(i: StartRunInput) { return this.post<{ runs: RunProgress[] }>('startRun', i); }
  listRuns(q: { ids?: string[] } = {}) { return this.get<RunProgress[]>('listRuns', { ids: q.ids?.join(',') }); }
}
