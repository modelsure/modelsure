// What a sign-off covers (v2 spec §3.3, §3.4): the moves of one plan, each with its verdict. A decision covers
// switch cells, or the least bad option when the baseline retires; anything else is refused with SIGNOFF_REFUSED.
import type { Run, SignOff, Snapshot, Verdict, Workload } from '@fixtures/types';
import { planAssignments, type Plan } from './plans';
import { retireTag } from './verdict';
import { plural } from './format';

export interface SignOffMove {
  workload_id: string; from_contender_id: string; to_contender_id: string;
  run: Run | null; verdict: Verdict; least_bad: boolean;
}

/** The moves of `plan` in `snapshot`. `benchWorkload` maps bench id → workload id. */
export function signOffMoves(plan: Plan, snapshot: Snapshot, workloads: Workload[], benchWorkload: Map<string, string>): SignOffMove[] {
  const rankings = new Map(snapshot.rankings.map((r) => [r.workload_id, r]));
  return planAssignments(plan, snapshot, workloads).filter((a) => a.moved).map((a) => {
    const w = workloads.find((x) => x.id === a.workloadId)!;
    const rowRuns = snapshot.runs.filter((r) => benchWorkload.get(r.bench_id) === w.id);
    const run = rowRuns.find((r) => r.contender_id === a.contenderId) ?? null;
    const verdict: Verdict = run?.verdict ?? 'not_enough_evidence';
    const rk = rankings.get(w.id);
    const retiring = !!(w.baseline_retires_on ?? rk?.baseline_retires_on);
    const least_bad = retiring && rk?.best_contender_id === a.contenderId
      && retireTag(verdict, rowRuns.map((r) => r.verdict)) === 'closest option';
    return { workload_id: w.id, from_contender_id: w.baseline_contender_id, to_contender_id: a.contenderId, run, verdict, least_bad };
  });
}

/** Moves a decision cannot cover. */
export function blockedMoves(moves: SignOffMove[]): SignOffMove[] {
  return moves.filter((m) => m.verdict !== 'switch' && !m.least_bad);
}

/** The exact refusal text (§3.3 Matrix · Cost, Error). */
export function signOffRefusal(blocked: number): string {
  return `This plan moves ${plural(blocked, 'workload')} whose answer is not switch. A decision covers switch results, or the closest option when your current model retires.`;
}

export const WHAT_IF_REFUSAL = 'A what-if plan cannot be recorded as a decision. Select the plan that moves only proven switches.';
export const NO_MOVES_REFUSAL = 'This plan moves no workload. There is no decision to record.';

/** Why `plan` cannot be signed off, or null when it can. */
export function signOffProblem(plan: Plan, moves: SignOffMove[]): string | null {
  const blocked = blockedMoves(moves).length;
  if (blocked) return signOffRefusal(blocked);
  if (plan.kind === 'what_if') return WHAT_IF_REFUSAL;
  if (!moves.length) return NO_MOVES_REFUSAL;
  return null;
}

/** Latest sign-off per workload, from a newest-first list: what the Verdicts row shows. */
export function latestSignOffByWorkload(signOffs: SignOff[]): Map<string, { signOff: SignOff; to: string }> {
  const out = new Map<string, { signOff: SignOff; to: string }>();
  for (const s of signOffs) for (const m of s.moves) if (!out.has(m.workload_id)) out.set(m.workload_id, { signOff: s, to: m.to_contender_id });
  return out;
}

/** First 8 hex characters of the diff hash, as shown on screen. */
export const shortHash = (sha: string) => sha.slice(0, 8);

/** SHA-256 of a text, hex. Web Crypto (browser and Node 18+). */
export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
