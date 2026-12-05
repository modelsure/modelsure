import { useEffect, useMemo, useState } from 'react';
import type { Contender } from '@fixtures/types';
import { Button } from '../../components/Button';
import { Dialog } from '../../components/Dialog';
import { CodeBlock } from '../../components/CodeBlock';
import { ErrorLine } from '../../components/EmptyState';
import { SkeletonRows } from '../../components/SkeletonRows';
import { useDataSource } from '../../data/context';
import type { RunProgress } from '../../data/DataSource';
import { useReloadable } from '../../data/hooks';
import { useData } from '../../data/useData';
import { fmtCount, fmtDate, fmtPrice } from '../../lib/format';
import { notTestable } from '../../lib/modality';

/**
 * Adds a model to compare. Lists models from the model feed that are not compared yet. Against `modelsure serve`
 * (runs capability on) "Add and test" adds them and tests every current benchmark of a text workload; otherwise it
 * shows the `modelsure run <workload> --model …` commands to run from a terminal.
 */
export function AddContenderDialog({ open, onClose, contenders, onChanged }: {
  open: boolean;
  onClose: () => void;
  contenders: Contender[];
  /** Called after every attempt to add (it may have half worked) and when runs finish, so the screen reloads. */
  onChanged?: () => void;
}) {
  const ds = useDataSource();
  const models = useReloadable((ds) => (open ? ds.getModels() : Promise.resolve(null)), [open]);
  const caps = useData((ds) => Promise.resolve(ds.capabilities()), []);
  const [picked, setPicked] = useState<string[]>([]);
  const present = useMemo(() => new Set(contenders.map((c) => c.model_id)), [contenders]);
  const list = (models.data ?? []).filter((m) => !present.has(m.id))
    .sort((a, b) => (b.released_on ?? '').localeCompare(a.released_on ?? '') || a.id.localeCompare(b.id));

  const canRun = ds.kind === 'http' && !!caps.data?.runs;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runs, setRuns] = useState<RunProgress[] | null>(null);

  const addAndTest = async () => {
    setBusy(true);
    setError(null);
    const added: Contender[] = [];
    try {
      for (const id of picked) added.push(await ds.addContender({ modelId: id }));
      const workloads = (await ds.getWorkloads()).filter((w) => !notTestable(w));
      const benchIds = [...new Set(workloads.map((w) => w.current_bench_id).filter(Boolean))];
      if (!benchIds.length) throw new Error('The models are added, but no text workload has a benchmark to test them on yet. Finish setup on Home first.');
      const started = await ds.startRun({ benchIds, contenderIds: added.map((c) => c.id) });
      setRuns(started.runs);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      // Show what is true now, even after a failure: models that were added leave the list and the screen reloads.
      setPicked((p) => p.filter((id) => !added.some((c) => c.model_id === id)));
      models.reload();
      onChanged?.();
      setBusy(false);
    }
  };

  // Follow the runs until none is queued or running.
  const pending = runs?.some((r) => r.state === 'queued' || r.state === 'running') ?? false;
  useEffect(() => {
    if (!pending || !runs) return;
    const ids = runs.map((r) => r.id);
    const t = setInterval(() => {
      ds.listRuns({ ids }).then((next) => {
        setRuns(next);
        if (!next.some((r) => r.state === 'queued' || r.state === 'running')) onChanged?.();
      }).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
    }, 2000);
    return () => clearInterval(t);
  }, [pending, runs, ds, onChanged]);

  const close = () => { setRuns(null); setError(null); onClose(); };

  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const cmd = [
    '# Once per workload and model. A run that would go over the testing budget waits; --allow-over-budget starts it anyway.',
    ...(picked.length ? picked : ['<model>']).map((id) => `$ modelsure run <workload> --model ${id}`),
  ].join('\n');

  return (
    <Dialog
      open={open}
      onClose={close}
      title="Add a model"
      actions={canRun ? (
        <Button variant="primary" size={32} onClick={addAndTest} disabled={busy || picked.length === 0 || pending}>
          {busy ? 'Adding…' : picked.length > 1 ? `Add ${picked.length} models and test` : 'Add and test'}
        </Button>
      ) : undefined}
    >
      <p className="muted">
        Every workload's benchmark is tested on the new model once, and the results are kept.
        {canRun ? ' Runs over the testing budget wait for your approval in Settings.' : ' Start the run from your terminal; Compare shows the results when it finishes.'}
      </p>
      {error && <ErrorLine>{error}</ErrorLine>}
      {runs && <RunList runs={runs} />}
      {models.status === 'error' && <ErrorLine>{models.error?.message}</ErrorLine>}
      {models.status === 'loading' && !models.data && <SkeletonRows rows={5} rowH={32} label="Loading models" />}
      {models.data && (
        list.length === 0 ? <p className="muted">Every model in the feed is already compared.</p> : (
          <fieldset style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
            <legend className="section-title" style={{ marginBottom: 'var(--space-2)' }}>Models in the feed, not compared yet</legend>
            <div className="tbl-wrap">
              <table className="tbl tbl-dense">
                <thead>
                  <tr>
                    <th scope="col">Model</th>
                    <th scope="col">Provider</th>
                    <th scope="col" className="num">In / out per 1M</th>
                    <th scope="col" className="num">Context</th>
                    <th scope="col">Released</th>
                    <th scope="col">Retires</th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((m) => (
                    <tr key={m.id}>
                      <td>
                        <label className="check mono">
                          <input type="checkbox" checked={picked.includes(m.id)} onChange={() => toggle(m.id)} />
                          {m.id}
                        </label>
                      </td>
                      <td>{m.provider}{m.open_weight ? ' · open weight' : ''}</td>
                      <td className="num">{fmtPrice(m.input_price_per_m)} / {fmtPrice(m.output_price_per_m)}{m.price_source === 'illustrative' ? ' *' : ''}</td>
                      <td className="num">{fmtCount(m.context_tokens)}</td>
                      <td className="num" style={{ textAlign: 'left' }}>{m.released_on ? fmtDate(m.released_on) : '·'}</td>
                      <td className="num" style={{ textAlign: 'left' }}>{m.retires_on ? fmtDate(m.retires_on) : '·'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="note" style={{ marginTop: 'var(--space-2)' }}>* Illustrative price, not yet verified against the provider's price page.</p>
          </fieldset>
        )
      )}
      {!canRun && <CodeBlock title="terminal" code={cmd} />}
    </Dialog>
  );
}

const STATE_TEXT: Record<RunProgress['state'], string> = {
  queued: 'Waiting', running: 'Testing', done: 'Done', held: 'Held: over the testing budget', failed: 'Failed',
};

function RunList({ runs }: { runs: RunProgress[] }) {
  if (!runs.length) return <p className="muted">Nothing new to test: these models were already compared on every benchmark.</p>;
  return (
    <ul className="note" aria-live="polite" style={{ margin: 0, paddingLeft: 'var(--space-4)' }}>
      {runs.map((r) => (
        <li key={r.id}>
          <span className="mono">{r.contender_id}</span> on <span className="mono">{r.bench_id}</span>: {STATE_TEXT[r.state]}
          {r.state === 'running' && r.total > 0 ? ` (${fmtCount(r.done)} of ${fmtCount(r.total)} cases)` : ''}
          {r.error ? `. ${r.error}` : ''}
        </li>
      ))}
    </ul>
  );
}
