import { useMemo, useState } from 'react';
import type { ActivityEntry, Deployment, SignOff } from '@fixtures/types';
import type { DataSource } from '../../data/DataSource';
import { useDataSource } from '../../data/context';
import { useReloadable } from '../../data/hooks';
import { downloadValidationRecord } from '../../lib/validationRecord';
import { fmtDate, plural } from '../../lib/format';
import { Button } from '../../components/Button';
import { EmptyState, ErrorLine } from '../../components/EmptyState';
import { SkeletonRows } from '../../components/SkeletonRows';
import { fmtDateTime } from '../../lib/format';

/** The actions the audit list keeps (spec §3.3): sign-offs, members, keys, budget, capture, curation. */
const AUDITED = /^(signoff\.|member\.|key\.|budget\.|capture\.|case\.curated|run\.held|rubric\.|review\.assigned)/;

function auditEntries(activity: ActivityEntry[]): ActivityEntry[] {
  return activity.filter((a) => AUDITED.test(a.action)).map((a, i) => ({ a, i }))
    .sort((x, y) => y.a.at.localeCompare(x.a.at) || y.i - x.i).map((x) => x.a);
}

/** Settings · Audit: append-only, newest first. Export JSONL in Cloud and with the Enterprise licence. */
export function AuditSection({ deployment, version = 0 }: { deployment: Deployment; version?: number }) {
  // `version` changes when another section writes: the list refetches in place.
  const res = useReloadable((ds) => ds.getActivity(), [version]);
  const rows = useMemo(() => auditEntries(res.data ?? []), [res.data]);
  const canExport = deployment.mode === 'cloud' || deployment.license === 'enterprise';
  const decisions = useReloadable((ds) => ds.listSignOffs().catch(() => [] as SignOff[]), [version]);
  const ds = useDataSource();
  const [recErr, setRecErr] = useState<string | null>(null);
  const downloadRecord = (so: SignOff) => {
    setRecErr(null);
    recordFor(ds, so).catch((e: unknown) => setRecErr(e instanceof Error ? e.message : 'The validation record could not be made.'));
  };

  const exportJsonl = () => {
    const blob = new Blob([rows.map((r) => JSON.stringify(r)).join('\n') + '\n'], { type: 'application/x-ndjson' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'modelsure-audit.jsonl';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="section settings-sec" id="audit" aria-labelledby="au-title">
      <div className="section-head">
        <h2 className="section-title" id="au-title">Audit</h2>
        <Button onClick={exportJsonl} disabled={!canExport || !rows.length} aria-describedby="au-note">Export JSONL</Button>
      </div>
      <p className="settings-lede" id="au-note">
        Append-only: recorded decisions, members, keys, testing budget, sampling and corrections, newest first.
        {canExport ? ' The export holds every entry below.' : ' Export needs the Enterprise licence.'}
      </p>
      {!!decisions.data?.length && (
        <ul className="audit-records" aria-label="Validation records">
          {decisions.data.map((so) => (
            <li key={so.id}>
              <span>Decision by <span className="mono">{so.approver}</span> on {fmtDate(so.recorded_at)} · {plural(so.moves.length, 'workload')}</span>
              <button type="button" className="link-btn" onClick={() => downloadRecord(so)}>Download validation record</button>
            </li>
          ))}
        </ul>
      )}
      {recErr && <ErrorLine>{recErr}</ErrorLine>}
      {res.status === 'error' ? <ErrorLine>{res.error?.message}</ErrorLine>
        : !res.data ? <SkeletonRows rows={4} rowH={32} label="Loading the audit list" />
          : !rows.length ? <EmptyState>Nothing recorded yet. Recorded decisions, invites, and changes to keys, testing budget, sampling and corrections appear here.</EmptyState>
            : (
              <div className="tbl-wrap">
                <table className="tbl audit-tbl">
                  <caption className="visually-hidden">Audit entries, newest first</caption>
                  <thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">Action</th><th scope="col">What</th></tr></thead>
                  <tbody>
                    {rows.map((r, i) => (
                      <tr key={`${r.at}-${r.action}-${i}`}>
                        <td className="mono nw">{fmtDateTime(r.at)}</td>
                        <td className="mono">{r.actor}</td>
                        <td className="mono nw">{r.action}</td>
                        <td>{r.summary}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
    </section>
  );
}

/** Loads what the record cites, then saves it. The results it was recorded on, else the latest. */
async function recordFor(ds: DataSource, so: SignOff): Promise<void> {
  const [workloads, contenders, overview] = await Promise.all([ds.getWorkloads(), ds.getContenders(), ds.getOverview()]);
  const snapshot = await ds.getSnapshot(so.snapshot_id).catch(() => ds.getSnapshot());
  const benchIds = new Set(so.moves.map((m) => snapshot.runs.find((r) => r.id === m.run_id)?.bench_id
    ?? workloads.find((w) => w.id === m.workload_id)?.current_bench_id).filter((x): x is string => !!x));
  const benches = await Promise.all([...benchIds].map((id) => ds.getBench(id)));
  await downloadValidationRecord({ signOff: so, snapshot, benches, workloads, contenders, generatedAt: overview.as_of });
}
