import type { OnboardingState } from '@fixtures/types';
import type { OnboardingPatch } from '../../data/DataSource';
import type { WelcomeStep } from '../../lib/href';

export interface StepProps {
  o: OnboardingState;
  reload: () => void;
  /** Saves the patch with the next step, then navigates there. Rejects with the data source's message. */
  go: (next: WelcomeStep | 'done', patch?: OnboardingPatch) => Promise<void>;
  /** Cloud (true) or self-hosted. */
  cloud: boolean;
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
