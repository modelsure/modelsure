// Workloads that make or take media (journey 09): ModelSure compares text answers only, so it never offers to test
// them rather than return a confident answer about a video it cannot see.
import type { Workload } from '@fixtures/types';

type Media = Exclude<NonNullable<Workload['modality']>, 'text'>;

const WHAT: Record<Media, string> = {
  image: 'makes images',
  video: 'makes videos',
  audio: 'makes audio',
  mixed: 'takes images or audio as input',
};

/** The sentence shown in place of a test action, or null for a text workload (no `modality` means text). */
export function notTestable(w: Pick<Workload, 'modality'>): string | null {
  const m = w.modality;
  return m && m !== 'text' ? `Not supported yet: ModelSure tests text answers only, and this workload ${WHAT[m]}.` : null;
}
