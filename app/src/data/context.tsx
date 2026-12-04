// The provider and its hooks belong together; Fast Refresh reloads this file in full, which is fine for a context.
/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import type { DeploymentMode, Role } from '@fixtures/types';
import type { DataSource, DemoState, ScenarioId, Session } from './DataSource';
import { DEFAULT_SCENARIO, FixtureDataSource, isScenarioAvailable, isScenarioId } from './FixtureDataSource';
import { HttpDataSource } from './HttpDataSource';
import { isLive } from './runtimeConfig';
import { useData, type DataResult } from './useData';
import { normaliseRole } from '../lib/roles';

const DataContext = createContext<DataSource | null>(null);
const ScenarioContext = createContext<{ id: ScenarioId; available: boolean } | null>(null);
const SessionContext = createContext<DataResult<Session> | null>(null);

const DEMO_STATES: DemoState[] = ['normal', 'loading', 'empty', 'error'];
const asDemoState = (v: string | null): DemoState => (DEMO_STATES as string[]).includes(v ?? '') ? (v as DemoState) : 'normal';
const asMode = (v: string | null): DeploymentMode | undefined => (v === 'cloud' || v === 'self_hosted' ? v : undefined);
const asRole = (v: string | null): Role | undefined => (v ? normaliseRole(v) : undefined);

let http: HttpDataSource | null = null;
const fixtures = new Map<string, FixtureDataSource>();

/**
 * The data source for the current URL. `scenario`, `state` and the demo-only overrides `mode`, `as` and `step`
 * are read here and nowhere else.
 */
export function dataSourceFor(
  scenario: string | null, state: string | null, mode: string | null = null, as: string | null = null, step: string | null = null,
): DataSource {
  if (isLive()) return (http ??= new HttpDataSource());
  const id = isScenarioId(scenario) ? scenario : DEFAULT_SCENARIO;
  const st = asDemoState(state);
  const m = asMode(mode);
  const r = asRole(as);
  const key = `${id}|${st}|${m ?? ''}|${r ?? ''}`;
  let ds = fixtures.get(key);
  if (!ds) { ds = new FixtureDataSource(id, { state: st, mode: m, as: r }); fixtures.set(key, ds); }
  // Demo `?step=` (docs/12 §5): puts the onboarding at that step. Not part of the key: one session per scenario.
  ds.setDemoStep(step);
  return ds;
}

export function DataProvider({ children }: { children: ReactNode }) {
  const [params] = useSearchParams();
  const scenario = params.get('scenario');
  const state = params.get('state');
  const mode = params.get('mode');
  const as = params.get('as');
  const step = params.get('step');
  const ds = useMemo(() => dataSourceFor(scenario, state, mode, as, step), [scenario, state, mode, as, step]);
  const sc = useMemo(() => {
    const id = isScenarioId(scenario) ? scenario : DEFAULT_SCENARIO;
    return { id, available: isLive() || isScenarioAvailable(id) };
  }, [scenario]);
  return (
    <DataContext.Provider value={ds}>
      <ScenarioContext.Provider value={sc}>
        <SessionProvider>{children}</SessionProvider>
      </ScenarioContext.Provider>
    </DataContext.Provider>
  );
}

/** One getSession() per data source, shared by the nav, the reviewer guard and every screen. */
function SessionProvider({ children }: { children: ReactNode }) {
  const res = useData((ds) => ds.getSession(), []);
  return <SessionContext.Provider value={res}>{children}</SessionContext.Provider>;
}

export function useDataSource(): DataSource {
  const ds = useContext(DataContext);
  if (!ds) throw new Error('useDataSource must be used inside <DataProvider>.');
  return ds;
}

/** The deployment and the member looking at the app: `{ status, data: { deployment, member } }`. */
export function useSession(): DataResult<Session> {
  const s = useContext(SessionContext);
  if (!s) throw new Error('useSession must be used inside <DataProvider>.');
  return s;
}

/** Which demo scenario is loaded, and whether its fixture file is in this build. */
export function useScenario(): { id: ScenarioId; available: boolean } {
  const s = useContext(ScenarioContext);
  if (!s) throw new Error('useScenario must be used inside <DataProvider>.');
  return s;
}
