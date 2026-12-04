// What each role may do (v2 spec §3.2). Screens ask these; they never compare role names themselves.
import type { Member, Role } from '@fixtures/types';

export const ROLES: Role[] = ['admin', 'editor', 'approver', 'reviewer', 'viewer'];

export const ROLE_TEXT: Record<Role, string> = {
  admin: 'everything',
  editor: 'traffic sources, test runs, review guidelines, corrections',
  approver: 'editor, plus recording decisions',
  reviewer: 'review queue and assigned sessions only',
  viewer: 'read',
};

/** The old role name `labeller` reads as reviewer. */
export function normaliseRole(r: string): Role {
  if (r === 'labeller') return 'reviewer';
  return (ROLES as string[]).includes(r) ? (r as Role) : 'viewer';
}

/** Sources, runs, rubrics, curation, assigning cases, inviting reviewers. */
export const canEdit = (r: Role) => r === 'admin' || r === 'editor' || r === 'approver';
/** Record a decision (sign-off). */
export const canSignOff = (r: Role) => r === 'admin' || r === 'approver';
/** Budget, members, keys. */
export const canAdmin = (r: Role) => r === 'admin';
/** A reviewer sees Review only: no Matrix, Cost, interval, verdict or contender names. */
export const isReviewer = (r: Role) => r === 'reviewer';

/** The handle to name in "An approver records this decision: lead.meera.": an approver, else an admin. */
export function approverOf(members: Member[]): Member | undefined {
  return members.find((m) => m.role === 'approver') ?? members.find((m) => m.role === 'admin');
}
