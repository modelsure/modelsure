// Review: pure helpers for the queue, rubrics, agreement and curation (v2 spec §3.3–3.4).
import type { ActivityEntry, Bench, CurationAction, Label, ReviewAssignment, Rubric } from '@fixtures/types';
import { wilson } from '../../lib/proportion';

/** What a stored label says, for editors. Reviewers never see which side was the contender. */
export const HUMAN_WORD: Record<Label['human'], string> = { contender: 'model better', baseline: 'current model better', tie: 'tie' };

/** The labels one case carries on a bench: the first review (calibrates) and any second review (agreement only). */
export function caseReview(bench: Pick<Bench, 'labels'>, caseId: string): { first: Label | null; second: Label | null } {
  const ls = bench.labels.filter((l) => l.case_id === caseId);
  return { first: ls.find((l) => !l.second_review) ?? null, second: ls.find((l) => l.second_review) ?? null };
}

/**
 * Judge–human agreement over first labels only, with its 95% Wilson interval in percent. Second reviews never
 * calibrate (spec §3.4), so they are left out here too.
 */
export function judgeAgreement(labels: Label[]): { agreed: number; n: number; pct: number; low: number; high: number } | null {
  const first = labels.filter((l) => !l.second_review);
  if (!first.length) return null;
  const agreed = first.filter((l) => l.human === l.judge).length;
  return { agreed, n: first.length, ...wilson(agreed, first.length) };
}

/** Criterion ids → their questions, in rubric order; unknown ids are kept as the id. */
export function criteriaText(ids: string[] | undefined, rubric: Pick<Rubric, 'criteria'> | null): string[] {
  if (!ids?.length) return [];
  const q = new Map((rubric?.criteria ?? []).map((c) => [c.id, c.question]));
  return ids.map((id) => q.get(id) ?? id);
}

/** Assignments for one person, open first, then by due date (none last). */
export function sortAssignments(list: ReviewAssignment[]): ReviewAssignment[] {
  return [...list].sort((a, b) =>
    (a.status === b.status ? 0 : a.status === 'open' ? -1 : 1)
    || (a.due_on ?? '9999').localeCompare(b.due_on ?? '9999')
    || a.id.localeCompare(b.id));
}

/** The assignment "Open next" goes to: the first open one with cases left. */
export function nextAssignment(list: ReviewAssignment[]): ReviewAssignment | null {
  return sortAssignments(list).find((a) => a.status === 'open' && a.done < a.case_ids.length) ?? null;
}

/** `20%` → 0.2. Empty or out of range is NaN. */
export function parseShare(text: string): number {
  const t = text.trim().replace(/%$/, '').trim();
  if (!t) return NaN;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n / 100 : NaN;
}

export interface RubricDraft { guidance: string; criteria: { id: string; question: string; from_check_id: string | null }[]; share: string }

export const MAX_CRITERIA = 9;

/** The first problem with a draft, written as the fix; null when it can be saved. */
export function rubricProblem(d: RubricDraft): string | null {
  if (!d.guidance.trim()) return 'Write the guidance: what a reviewer should look for, in a few sentences.';
  if (d.criteria.length > MAX_CRITERIA) return `Keep ${MAX_CRITERIA} criteria or fewer: reviewers tick them with the keys 1 to 9.`;
  const blank = d.criteria.findIndex((c) => !c.question.trim());
  if (blank !== -1) return `Write criterion ${blank + 1} as a yes or no question, or remove it.`;
  if (Number.isNaN(parseShare(d.share))) return 'Enter a double-review share between 0 and 100%, for example 20.';
  return null;
}

/** A short stable id for a new criterion from its question: `States the rate` → `states-the-rate`. */
export function criterionId(question: string, taken: string[]): string {
  const base = question.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').split('-').slice(0, 4).join('-') || 'criterion';
  let id = base;
  for (let i = 2; taken.includes(id); i++) id = `${base}-${i}`;
  return id;
}

/** Rubric versions for a workload, newest first, from the audit trail (`rubric.updated`). */
export function rubricHistory(activity: ActivityEntry[], workloadId: string): ActivityEntry[] {
  return activity
    .filter((a) => a.action === 'rubric.updated' && (a.refs.includes(workloadId) || a.summary.includes(workloadId)))
    .sort((a, b) => b.at.localeCompare(a.at));
}

/** Curation actions on one case, oldest first. */
export function curationFor(actions: CurationAction[], caseId: string): CurationAction[] {
  return actions.filter((a) => a.case_id === caseId).sort((a, b) => a.at.localeCompare(b.at));
}
