import { useEffect, useRef, useState, type DependencyList } from 'react';
import type { DataSource } from './DataSource';
import { useDataSource } from './context';

export type DataStatus = 'loading' | 'success' | 'error';
export interface DataResult<T> {
  status: DataStatus;
  /** Last successful value. Kept while a new request for changed deps is loading, so content updates in place. */
  data: T | undefined;
  error: Error | undefined;
}

/**
 * The only data hook screens use. `fn` receives the current DataSource; the source is an implicit dependency.
 *   const snap = useData((ds) => ds.getSnapshot(at), [at]);
 */
export function useData<T>(fn: (ds: DataSource) => Promise<T>, deps: DependencyList): DataResult<T> {
  const ds = useDataSource();
  const [state, setState] = useState<DataResult<T>>({ status: 'loading', data: undefined, error: undefined });
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const lastDs = useRef(ds);

  useEffect(() => {
    let live = true;
    // A different data source (scenario or demo state changed) must not show the old scenario's data.
    const keep = lastDs.current === ds;
    lastDs.current = ds;
    setState((s) => ({ status: 'loading', data: keep ? s.data : undefined, error: undefined }));
    fnRef.current(ds).then(
      (data) => { if (live) setState({ status: 'success', data, error: undefined }); },
      (e: unknown) => { if (live) setState({ status: 'error', data: undefined, error: e instanceof Error ? e : new Error(String(e)) }); },
    );
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ds, ...deps]);

  return state;
}
