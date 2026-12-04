import type { CurationAction } from '@fixtures/types';

/** Corrections, in words (docs/12 §2.1: curation → corrections). */
export const CURATION_TEXT: Record<CurationAction['action'], string> = {
  approve: 'approve',
  remove: 'remove',
  baseline_wrong: "current model's answer is wrong",
};
