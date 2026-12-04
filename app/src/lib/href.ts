// Every in-app link is built here. Global params (`scenario`, `state`) are carried over from the current
// URL so a demo deep link stays in its scenario; product code never reads them itself.
// `mode` and `as` are the demo-only session overrides (v2 spec §4.2): `?mode=cloud|self_hosted`, `?as=<role>`.
export const GLOBAL_PARAMS = ['scenario', 'state', 'mode', 'as'] as const;

type Params = Record<string, string | undefined | null>;

function currentSearch(): string {
  return typeof window === 'undefined' ? '' : window.location.search;
}

/** Builds `path?globals&params`. `from` is the search string to carry globals from (default: current URL). */
export function build(path: string, params: Params = {}, from: string = currentSearch(), hash?: string): string {
  const src = new URLSearchParams(from);
  const out = new URLSearchParams();
  for (const k of GLOBAL_PARAMS) {
    const v = src.get(k);
    if (v) out.set(k, v);
  }
  for (const [k, v] of Object.entries(params)) if (v) out.set(k, v);
  // Keep `~`, `,` and `@` readable in the address bar; they are legal in a query string.
  const q = out.toString().replace(/%7E/gi, '~').replace(/%2C/gi, ',').replace(/%40/gi, '@');
  return `${path}${q ? `?${q}` : ''}${hash ? `#${hash}` : ''}`;
}

const seg = (s: string) => encodeURIComponent(s);

/** A matrix cell key as used in `sel`: `<workloadId>~<contenderId>`. */
export function cellKey(workloadId: string, contenderId: string): string {
  return `${workloadId}~${contenderId}`;
}

export function parseSel(sel: string | null): Set<string> {
  return new Set((sel ?? '').split(',').filter(Boolean));
}

export function toMatrix(o: { at?: string; sel?: string[] } = {}, from?: string): string {
  return build('/matrix', { at: o.at, sel: o.sel?.length ? o.sel.join(',') : undefined }, from);
}

export function toCost(o: { plan?: string; at?: string; signoff?: boolean } = {}, from?: string): string {
  return build('/matrix/cost', { at: o.at, plan: o.plan, signoff: o.signoff ? '1' : undefined }, from);
}

/** Matrix · Cost with the sign-off dialog open for `planId`. */
export function toSignOff(planId: string, from?: string): string {
  return toCost({ plan: planId, signoff: true }, from);
}

export function toWatch(from?: string): string {
  return build('/matrix/watch', {}, from);
}

/** The cases behind one matrix cell. */
export function toCell(workloadId: string, contenderId: string, from?: string): string {
  return build(`/cases/${seg(workloadId)}/${seg(contenderId)}`, {}, from);
}

/** One case; `caseNo` is the `c0214` suffix of Case.id. */
export function toCase(workloadId: string, contenderId: string, caseNo?: string, filter?: string, from?: string): string {
  const tail = caseNo ? `/${seg(caseNo)}` : '';
  return build(`/cases/${seg(workloadId)}/${seg(contenderId)}${tail}`, { filter: filter && filter !== 'all' ? filter : undefined }, from);
}

export function toCases(from?: string): string {
  return build('/cases', {}, from);
}

/** Kept for existing callers: labelling is a review session now, so this returns the Review URL. */
export function toLabel(benchId?: string, contenderId?: string, from?: string): string {
  return benchId ? toReviewSession(benchId, contenderId, from) : toReview(from);
}

export function toReview(from?: string): string {
  return build('/review', {}, from);
}

export function toReviewSession(benchId: string, contenderId?: string, from?: string): string {
  return build(`/review/${seg(benchId)}`, { contender: contenderId }, from);
}

export function toRubrics(workloadId?: string, from?: string): string {
  return build(workloadId ? `/review/rubrics/${seg(workloadId)}` : '/review/rubrics', {}, from);
}

export function toAgreement(benchId?: string, from?: string): string {
  return build('/review/agreement', { bench: benchId }, from);
}

export function toCuration(benchId?: string, from?: string): string {
  return build('/review/curation', { bench: benchId }, from);
}

export function toSources(from?: string): string {
  return build('/sources', {}, from);
}

export function toLive(from?: string): string {
  return build('/sources/live', {}, from);
}

export function toCapture(from?: string): string {
  return build('/sources/capture', {}, from);
}

export type ConnectVia = 'file' | 'litellm' | 'otel' | 'sdk';
export function toConnect(via?: ConnectVia, from?: string): string {
  return build('/sources/connect', { via }, from);
}

export function toWorkload(workloadId: string, diff?: { from: string; to: string }, from?: string): string {
  return build(`/sources/${seg(workloadId)}`, { diff: diff ? `${diff.from}..${diff.to}` : undefined }, from);
}

export type SettingsSection = 'endpoints' | 'budget' | 'members' | 'notifications' | 'feed' | 'audit' | 'account' | 'data' | 'appearance' | 'config'
  | 'display' | 'organisation' | 'billing';
export function toSettings(section?: SettingsSection, from?: string): string {
  return build('/settings', {}, from, section);
}

/** `c0214` from `support-triage-v1:c0214`. */
export function caseNoOf(caseId: string): string {
  const i = caseId.lastIndexOf(':');
  return i === -1 ? caseId : caseId.slice(i + 1);
}

// ---- v3: Home and the Cloud flow (docs/12 §5, §6.1)

/** Home: "Are you on the right model?" */
export function toHome(from?: string): string {
  return build('/', {}, from);
}

/** Compare models (the `/matrix` URL is kept). */
export function toCompare(from?: string): string {
  return toMatrix({}, from);
}

/** Traffic (the `/sources` URL is kept). */
export function toTraffic(from?: string): string {
  return toSources(from);
}

export function toSignup(from?: string): string {
  return build('/signup', {}, from);
}

export function toLogin(from?: string): string {
  return build('/login', {}, from);
}

/** "Check your email". The address travels in router state, never in the URL. */
export function toCheckEmail(from?: string): string {
  return build('/check-email', {}, from);
}

export type WelcomeStep = 'org' | 'connect' | 'workloads' | 'models' | 'budget' | 'results';
/** One onboarding step, `/welcome/<step>`. */
export function toWelcome(step: WelcomeStep, from?: string): string {
  return build(`/welcome/${step}`, {}, from);
}
