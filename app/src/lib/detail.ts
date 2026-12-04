// Simple / Detailed (docs/12 §2.2). Every user starts on Simple. The choice is stored on the member when the data
// source keeps preferences (Cloud) and in the browser otherwise; the Settings → Display control, the Compare header
// toggle and the account menu all write the same value. Demo override: `?detail=1` (or `?detail=detailed`).
import { createContext, createElement, useCallback, useContext, useEffect, useSyncExternalStore, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import type { DetailLevel, Preferences } from '@fixtures/types';
import { useDataSource } from '../data/context';

const KEY = 'ms-detail';
const listeners = new Set<() => void>();
let current: DetailLevel = readStored();

function readStored(): DetailLevel {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(KEY) === 'detailed' ? 'detailed' : 'simple';
  } catch {
    return 'simple';
  }
}

function write(l: DetailLevel): void {
  if (l === current) return;
  current = l;
  try {
    if (l === 'simple') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, l);
  } catch { /* storage unavailable: keep for this page only */ }
  listeners.forEach((f) => f());
}

function subscribe(f: () => void): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}

/** Reads `?detail=`: `1`/`detailed` → detailed, `0`/`simple` → simple, otherwise no override. */
export function detailOverride(v: string | null): DetailLevel | null {
  if (v === '1' || v === 'detailed') return 'detailed';
  if (v === '0' || v === 'simple') return 'simple';
  return null;
}

/** The optional preference methods of the data source (docs/12 §7.2); absent until the source supports them. */
interface PreferenceSource { kind?: string; getPreferences?: () => Promise<Preferences>; savePreferences?: (p: Preferences) => Promise<Preferences> }
const loaded = new WeakSet<object>();

/** Forces a level for a subtree (the gallery shows Simple and Detailed side by side). Product screens do not use it. */
const ForcedLevel = createContext<DetailLevel | null>(null);
export function ForceDetail({ level, children }: { level: DetailLevel; children?: ReactNode }) {
  return createElement(ForcedLevel.Provider, { value: level }, children);
}

export function useDetail(): { level: DetailLevel; setLevel(l: DetailLevel): void } {
  const forced = useContext(ForcedLevel);
  const stored = useSyncExternalStore(subscribe, () => current, () => 'simple' as DetailLevel);
  const [params, setParams] = useSearchParams();
  const override = detailOverride(params.get('detail'));
  const ds = useDataSource() as unknown as PreferenceSource & object;

  // A served app (Cloud) keeps the choice on the member: read it once per source. Fixture sources hold preferences
  // only in memory, so in the demo the browser value stays the truth and is pushed to the source on change.
  useEffect(() => {
    if (ds.kind !== 'http' || loaded.has(ds) || typeof ds.getPreferences !== 'function') return;
    loaded.add(ds);
    ds.getPreferences().then((p) => { if (p?.detail) write(p.detail); }, () => { /* keep the browser value */ });
  }, [ds]);

  const hasOverride = override !== null;
  const setLevel = useCallback((l: DetailLevel) => {
    write(l);
    // A demo `?detail=` would otherwise win over the choice just made.
    if (hasOverride) setParams((p) => { const n = new URLSearchParams(p); n.delete('detail'); return n; }, { replace: true });
    if (typeof ds.savePreferences === 'function') ds.savePreferences({ detail: l }).catch(() => { /* browser value stands */ });
  }, [ds, hasOverride, setParams]);

  return { level: forced ?? override ?? stored, setLevel };
}

/** True in Detailed. */
export function useIsDetailed(): boolean {
  return useDetail().level === 'detailed';
}
