// Cloud onboarding and account stubs for the fixture data source (docs/12 §5, §7.2). Pure helpers plus the
// demo clock that makes requests "arrive" after a connection key is created. Nothing here calls the network.
import type { AccountStub, Member, OnboardingState, OnboardingStep, Scenario } from '@fixtures/types';

/** The six steps in order, then done. */
export const ONBOARDING_ORDER: OnboardingStep[] = ['org', 'connect', 'workloads', 'models', 'budget', 'results', 'done'];

export function isOnboardingStep(v: string | null | undefined): v is OnboardingStep {
  return !!v && (ONBOARDING_ORDER as string[]).includes(v);
}

export function stepIndex(step: OnboardingStep): number {
  return ONBOARDING_ORDER.indexOf(step);
}

/** A fixed demo key, never a real one. Shown once, then as `…4f2a`. */
export const DEMO_INGEST_KEY = { key: 'msk_demo_9c3e71b05d4f2a', last4: '4f2a' } as const;

/** Requests needed before workloads can be found. */
export const FIRST_REQUESTS_NEEDED = 100;

/**
 * Demo clock. `keyAt` is the wall-clock time the connection key was created; the fixture's arrivals then
 * replay 60 times faster, starting 3 s later (six fixture minutes take six seconds). `all` reveals every
 * arrival at once: a file was read, or the demo jumped past Connect with `?step=`.
 */
export interface OnboardingClock { keyAt: number | null; all: boolean }
export const DEMO_SPEED = 60;
export const FIRST_REQUEST_DELAY_MS = 3000;

/** Arrivals visible at `now` (ms). Cumulative, oldest first, as in the fixture. */
export function revealed(arrivals: OnboardingState['connect']['arrivals'], clock: OnboardingClock, now: number): OnboardingState['connect']['arrivals'] {
  if (clock.all) return arrivals;
  if (clock.keyAt === null || !arrivals.length) return [];
  const t0 = Date.parse(arrivals[0]!.at);
  const elapsed = (now - clock.keyAt - FIRST_REQUEST_DELAY_MS) * DEMO_SPEED;
  if (elapsed < 0) return [];
  return arrivals.filter((a) => Date.parse(a.at) - t0 <= elapsed);
}

/** Requests so far: the last cumulative arrival, or 0. */
export function requestsSoFar(o: Pick<OnboardingState, 'connect'>): number {
  return o.connect.arrivals.at(-1)?.requests ?? 0;
}

/** `Halden Payments` from `asha@halden-payments.example`: the domain's first label, words capitalised. */
export function orgNameFromEmail(email: string): string {
  const domain = email.split('@')[1] ?? '';
  const label = domain.split('.')[0] ?? '';
  return label.split(/[-_]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(' ');
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The Cloud account for a scenario that carries none (every scenario but `onboarding`): the person looking,
 * the scenario's organisation, and this month's usage from capture, live and budget.
 */
export function deriveAccount(s: Scenario, me: Member, members: number, testingUsd: number): AccountStub {
  const handle = me.handle;
  const domain = (s.org.name.toLowerCase().split(/\s+/)[0] ?? 'example') + '.example';
  return {
    user: { name: me.name || handle, email: me.email ?? `${handle}@${domain}`, handle },
    orgs: [{ id: s.org.id, name: s.org.name, role: me.role }],
    current_org_id: s.org.id,
    usage: {
      month: s.as_of.slice(0, 7),
      workloads_watched: s.workloads.length,
      requests_captured: s.sources.reduce((n, x) => n + x.records_ingested, 0),
      members,
      testing_usd: testingUsd,
    },
    billing: { connected: false, plan: null },
  };
}

/** `org-halden-payments` from `Halden Payments`. */
export function orgIdFor(name: string): string {
  return `org-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'new'}`;
}
