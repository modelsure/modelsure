// /welcome/:step (docs/12 §5). Loads the onboarding, keeps its saved step in line with the URL (so a deep link
// or Back lands where it says), and renders the step. Every step has loading, empty and error states.
import { useCallback, useEffect, useState } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router';
import type { OnboardingState } from '@fixtures/types';
import { useDataSource, useSession } from '../../data/context';
import { useOnboarding } from '../../data/hooks';
import type { OnboardingPatch } from '../../data/DataSource';
import { OnboardingShell } from '../../components/OnboardingShell';
import { Button } from '../../components/Button';
import { ErrorLine } from '../../components/EmptyState';
import { SkeletonRows } from '../../components/SkeletonRows';
import { toHome, toWelcome, type WelcomeStep } from '../../lib/href';
import { useTitle } from '../../lib/useTitle';
import { OrgStep } from './OrgStep';
import { ConnectStep } from './ConnectStep';
import { WorkloadsStep } from './WorkloadsStep';
import { ModelsStep } from './ModelsStep';
import { BudgetStep } from './BudgetStep';
import { ResultsStep } from './ResultsStep';
import type { StepProps } from './types';
import css from './onboarding.module.css';

const STEPS: WelcomeStep[] = ['org', 'connect', 'workloads', 'models', 'budget', 'results'];
const isStep = (v: string | undefined): v is WelcomeStep => !!v && (STEPS as string[]).includes(v);
const TITLES: Record<WelcomeStep, string> = {
  org: 'Name your organisation', connect: 'Connect your traffic', workloads: 'Workloads found', models: 'Choose models',
  budget: 'Testing budget and sampling', results: 'First results',
};

/** `/welcome`: the open step, or Home when setup is done. */
export function WelcomeIndex() {
  const o = useOnboarding();
  if (o.status === 'loading') return <OnboardingShell><SkeletonRows rows={3} /></OnboardingShell>;
  if (o.status === 'error') return <OnboardingShell><ErrorLine>{o.error?.message}</ErrorLine></OnboardingShell>;
  const step = o.data?.step;
  return <Navigate to={step && step !== 'done' ? toWelcome(step) : toHome()} replace />;
}

export function WelcomeScreen() {
  const { step: raw } = useParams();
  const step = isStep(raw) ? raw : null;
  useTitle(step ? TITLES[step] : 'Setup');
  const session = useSession();
  const ds = useDataSource();
  const navigate = useNavigate();
  // Connect polls for arriving requests once a second.
  const o = useOnboarding(step === 'connect' ? 1000 : 0);
  const { reload } = o;
  const [syncError, setSyncError] = useState<string | null>(null);
  const saved = o.data?.step;
  const cloud = session.data?.deployment.mode !== 'self_hosted';

  useEffect(() => {
    if (!step || !saved || saved === step || saved === 'done') return;
    let live = true;
    ds.saveOnboarding({ step }).then(() => { if (live) reload(); }, (e: unknown) => { if (live) setSyncError(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, [ds, step, saved, reload]);

  /** Save, then move to `next`. Throws the data source's message for the step to show. */
  const go = useCallback(async (next: WelcomeStep | 'done', patch: OnboardingPatch = {}) => {
    await ds.saveOnboarding({ ...patch, step: next });
    navigate(next === 'done' ? toHome() : toWelcome(next));
  }, [ds, navigate]);

  if (!step) return <Navigate to={toHome()} replace />;
  // Self-hosted has one organisation: setup starts at Connect.
  if (!cloud && step === 'org') return <Navigate to={toWelcome('connect')} replace />;

  if (o.status === 'error' || syncError) {
    return <OnboardingShell step={step}><ErrorLine>{syncError ?? o.error?.message}</ErrorLine></OnboardingShell>;
  }
  if (o.data === undefined || (o.data && o.data.step !== step)) {
    return <OnboardingShell step={step}><SkeletonRows rows={4} label="Loading this step" /></OnboardingShell>;
  }
  if (o.data === null) {
    return (
      <OnboardingShell step={step}>
        <h1 className={css.h1}>Setup is finished</h1>
        <p className={css.lede}>This organisation is connected and has results. Home shows where each workload stands.</p>
        <div className={css.footer}><Button variant="primary" size={40} href={toHome()}>Open Home</Button></div>
      </OnboardingShell>
    );
  }

  const props: StepProps = { o: o.data as OnboardingState, reload, go, cloud };
  return (
    <OnboardingShell step={step} stub={step === 'org' ? 'sign-in' : undefined}>
      {step === 'org' && <OrgStep {...props} />}
      {step === 'connect' && <ConnectStep {...props} />}
      {step === 'workloads' && <WorkloadsStep {...props} />}
      {step === 'models' && <ModelsStep {...props} />}
      {step === 'budget' && <BudgetStep {...props} />}
      {step === 'results' && <ResultsStep {...props} />}
    </OnboardingShell>
  );
}
