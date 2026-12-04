// The frame of the Cloud sign-up and setup screens (docs/12 §5): wordmark, "Step {i} of 6: {name}", no nav.
// Self-hosted runs steps 2–6 inside the app shell instead, numbered "Step {i} of 5".
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import wordmark from '@brand/logo/wordmark.svg?raw';
import { useSession } from '../data/context';
import { toHome, type WelcomeStep } from '../lib/href';
import { AppShell, ScenarioGate } from './AppShell';
// Demo strip. Deletable with src/demo/, like the one in AppShell.
import DemoBar from '../demo/DemoBar';
import { isLive } from '../data/runtimeConfig';
import css from './OnboardingShell.module.css';

// The demo strip switches scenarios, so it only belongs on demo data, never on a real server.
const SHOW_DEMO = import.meta.env.VITE_DEMO !== '0' && !isLive();

const STEP_NAMES: Record<WelcomeStep, string> = {
  org: 'Organisation', connect: 'Connect', workloads: 'Workloads', models: 'Models', budget: 'Budget', results: 'First results',
};
const CLOUD_STEPS: WelcomeStep[] = ['org', 'connect', 'workloads', 'models', 'budget', 'results'];
const SELF_HOSTED_STEPS: WelcomeStep[] = ['connect', 'workloads', 'models', 'budget', 'results'];

/** "Step 2 of 6: Connect" (Cloud) or "Step 1 of 5: Connect" (self-hosted). */
function stepLine(step: WelcomeStep, cloud: boolean): string {
  const steps = cloud ? CLOUD_STEPS : SELF_HOSTED_STEPS;
  const i = steps.indexOf(step);
  return i === -1 ? STEP_NAMES[step] : `Step ${i + 1} of ${steps.length}: ${STEP_NAMES[step]}`;
}

export type StubLine = 'sign-in' | 'billing';
const STUB_TEXT: Record<StubLine, string> = {
  'sign-in': 'Sign-in is simulated in this build. No email is sent.',
  billing: 'Billing is not connected in this build.',
};

export function OnboardingShell({ step, stub, children }: { step?: WelcomeStep; stub?: StubLine; children: ReactNode }) {
  const session = useSession();
  const cloud = session.data?.deployment.mode !== 'self_hosted';

  if (!cloud) {
    return (
      <AppShell>
        <div className={css.inApp}>
          {step && <p className={css.step}>{stepLine(step, false)}</p>}
          {children}
          {stub && <p className={css.stub}>{STUB_TEXT[stub]}</p>}
        </div>
      </AppShell>
    );
  }

  return (
    <div className={css.shell}>
      <a className="skip-link" href="#main">Skip to content</a>
      {SHOW_DEMO && <DemoBar />}
      <header className={css.head}>
        <Link to={toHome()} className={css.brand} aria-label="ModelSure" dangerouslySetInnerHTML={{ __html: wordmark }} />
        {step && <p className={css.step} aria-live="polite">{stepLine(step, true)}</p>}
      </header>
      <main id="main" className={css.main} tabIndex={-1}>
        <ScenarioGate>
          <div className={css.column}>
            {children}
            {stub && <p className={css.stub}>{STUB_TEXT[stub]}</p>}
          </div>
        </ScenarioGate>
      </main>
    </div>
  );
}
