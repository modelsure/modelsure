// Named hooks over the v2 DataSource methods (spec §4.2). Each returns the useData result plus `reload()`, which
// refetches in place (the last value stays on screen while the new one loads). For writes, call the method on
// useDataSource() and then reload().
import { useCallback, useEffect, useState } from 'react';
import type {
  AccountStub, Dashboard, ModelSuggestion, OnboardingState, Preferences,
  Agreement, CaptureSettings, CurationAction, EvalBudget, LiveState, Member, ReviewAssignment, Rubric, RunEstimate, SignOff,
} from '@fixtures/types';
import type { DataSource } from './DataSource';
import { useData, type DataResult } from './useData';

export type Reloadable<T> = DataResult<T> & { reload: () => void };

/** useData with a reload counter. */
export function useReloadable<T>(fn: (ds: DataSource) => Promise<T>, deps: React.DependencyList): Reloadable<T> {
  const [tick, setTick] = useState(0);
  const res = useData(fn, [...deps, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { ...res, reload };
}

export const useMembers = (): Reloadable<Member[]> => useReloadable((ds) => ds.getMembers(), []);
export const useCapture = (): Reloadable<CaptureSettings> => useReloadable((ds) => ds.getCapture(), []);
export const useBudget = (): Reloadable<EvalBudget> => useReloadable((ds) => ds.getBudget(), []);
export const useSignOffs = (): Reloadable<SignOff[]> => useReloadable((ds) => ds.listSignOffs(), []);

/** Live state; refetches every `refreshMs` (default 60 s) and replaces values in place. null: no continuous source. */
export function useLive(refreshMs = 60_000): Reloadable<LiveState | null> {
  const res = useReloadable((ds) => ds.getLive(), []);
  const { reload } = res;
  useEffect(() => {
    if (!refreshMs) return;
    const t = setInterval(reload, refreshMs);
    return () => clearInterval(t);
  }, [reload, refreshMs]);
  return res;
}

export const useRubric = (workloadId: string | undefined): Reloadable<Rubric | null> =>
  useReloadable((ds) => (workloadId ? ds.getRubric(workloadId) : Promise.resolve(null)), [workloadId]);

/** Assignments, all or one reviewer's. */
export const useAssignments = (reviewer?: string): Reloadable<ReviewAssignment[]> =>
  useReloadable((ds) => ds.listAssignments(reviewer ? { reviewer } : undefined), [reviewer]);

export const useAgreement = (benchId: string | undefined): Reloadable<Agreement | null> =>
  useReloadable((ds) => (benchId ? ds.getAgreement(benchId) : Promise.resolve(null)), [benchId]);

export const useCuration = (benchId: string | undefined): Reloadable<CurationAction[]> =>
  useReloadable((ds) => (benchId ? ds.listCuration(benchId) : Promise.resolve([])), [benchId]);

/** Estimate for benches × contenders; ids are compared by value. */
export function useEstimate(benchIds: string[], contenderIds: string[]): Reloadable<RunEstimate> {
  const b = benchIds.join(',');
  const c = contenderIds.join(',');
  return useReloadable((ds) => ds.estimateRun({ benchIds: b ? b.split(',') : [], contenderIds: c ? c.split(',') : [] }), [b, c]);
}

// ---- v3 (docs/12 §7.2)

/** The Cloud account; null in self-hosted. */
export const useAccount = (): Reloadable<AccountStub | null> => useReloadable((ds) => ds.getAccount(), []);

/** Home's data; null before first results. */
export const useDashboard = (): Reloadable<Dashboard | null> => useReloadable((ds) => ds.getDashboard(), []);

/** Onboarding; null when done or not applicable. Polls every `pollMs` while given (Connect waits for requests). */
export function useOnboarding(pollMs = 0): Reloadable<OnboardingState | null> {
  const res = useReloadable((ds) => ds.getOnboarding(), []);
  const { reload } = res;
  useEffect(() => {
    if (!pollMs) return;
    const t = setInterval(reload, pollMs);
    return () => clearInterval(t);
  }, [reload, pollMs]);
  return res;
}

/** Models to suggest for these workloads; ids compared by value. */
export function useSuggestions(workloadIds: string[]): Reloadable<ModelSuggestion[]> {
  const w = workloadIds.join(',');
  return useReloadable((ds) => ds.suggestModels({ workloadIds: w ? w.split(',') : [] }), [w]);
}

export const usePreferences = (): Reloadable<Preferences> => useReloadable((ds) => ds.getPreferences(), []);
