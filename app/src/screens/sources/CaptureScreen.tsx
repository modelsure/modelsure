import { useEffect, useId, useMemo, useState } from 'react';
import { Link } from 'react-router';
import type { CaptureSettings } from '@fixtures/types';
import { useDataSource, useSession } from '../../data/context';
import { useCapture } from '../../data/hooks';
import { useData } from '../../data/useData';
import { Button } from '../../components/Button';
import { EmptyState, ErrorLine } from '../../components/EmptyState';
import { SkeletonRows } from '../../components/SkeletonRows';
import { Term } from '../../components/Term';
import { fmtCount, plural } from '../../lib/format';
import { toConnect } from '../../lib/href';
import { canEdit } from '../../lib/roles';
import { useTitle } from '../../lib/useTitle';
import { bodiesPerDay, captureEffect, dailyCap, fmtCountChange, keepSentence, parseCount, parseRate, rateText } from './captureModel';
import { SourcesHead } from './SourcesNav';
import './sources.css';

const RATE_FIX = 'Enter a share between 0 and 100%.';
const DAILY_FIX = 'Enter the daily capture cap as a whole number of requests, for example 200.';
const DAYS_FIX = 'Enter retention as a whole number of days from 0 to 90, for example 14.';
const CAP_FIX = 'Enter the cap as a whole number of requests, for example 500000, or leave it empty for no cap.';

/** `/sources/capture`, shown as Traffic · Sampling: what is kept in full, per workload, with the effect of a change before it is saved. */
export default function CaptureScreen() {
  useTitle('Sampling · Traffic');
  const session = useSession();
  const editable = !!session.data && canEdit(session.data.member.role);
  const cap = useCapture();
  const sources = useData((ds) => ds.getSources(), []);
  const liveSources = sources.data?.filter((s) => s.kind !== 'file') ?? [];

  let body;
  if (cap.status === 'error') body = <ErrorLine>{cap.error?.message}</ErrorLine>;
  else if (sources.status === 'error') body = <ErrorLine>{sources.error?.message}</ErrorLine>;
  else if (!cap.data || !sources.data) body = <div className="section"><SkeletonRows rows={6} rowH={40} label="Loading sampling settings" /></div>;
  else if (!liveSources.length || !cap.data.workloads.length) {
    body = (
      <EmptyState>
        Sampling applies to requests from a callback or an exporter. {sources.data.length ? 'Imported files are kept whole.' : ''}{' '}
        <Link to={toConnect()}>Connect production traffic</Link> to sample it here.
      </EmptyState>
    );
  } else body = <CaptureForm saved={cap.data} editable={editable} onSaved={cap.reload} />;

  return (
    <div className="page capture-page">
      <SourcesHead title="Sampling" current={2} question="How many requests are kept in full for testing?"
        meta={cap.data && cap.data.workloads.length && liveSources.length ? <>up to a daily cap per workload kept in full; the rest counted only<span className="sep">·</span>{plural(cap.data.workloads.length, 'workload')}</> : 'What is kept in full, per workload'} />
      {body}
    </div>
  );
}

interface Row { id: string; rate: string; paused: boolean; perDay: number }

function CaptureForm({ saved, editable, onSaved }: { saved: CaptureSettings; editable: boolean; onSaved: () => void }) {
  const ds = useDataSource();
  const ids = { def: useId(), cap: useId(), days: useId(), daily: useId() };
  const [def, setDef] = useState(rateText(saved.default_sample_rate));
  const [capText, setCapText] = useState(saved.max_stored_bodies === null ? '' : String(saved.max_stored_bodies));
  const [days, setDays] = useState(String(saved.retention_days));
  const [daily, setDaily] = useState(String(dailyCap(saved)));
  const [edge, setEdge] = useState(saved.edge_sampling ?? true);
  const [redact, setRedact] = useState(saved.redact);
  const [rows, setRows] = useState<Row[]>(() => saved.workloads.map((w) => ({ id: w.workload_id, rate: rateText(w.sample_rate), paused: w.paused, perDay: w.records_per_day })));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  useEffect(() => { setDone(false); setError(null); }, [def, daily, edge, capText, days, redact, rows]);

  const defRate = parseRate(def);
  const capN = parseCount(capText);
  const dayN = Number(days);
  const dailyN = parseCount(daily);
  const badDaily = dailyN === null || Number.isNaN(dailyN);
  const badDays = !days.trim() || !Number.isInteger(dayN) || dayN < 0 || dayN > 90;
  const badRows = rows.filter((r) => Number.isNaN(parseRate(r.rate))).map((r) => r.id);
  const problem = Number.isNaN(defRate) || badRows.length ? RATE_FIX : badDaily ? DAILY_FIX : Number.isNaN(capN) ? CAP_FIX : badDays ? DAYS_FIX : null;

  const next: CaptureSettings | null = useMemo(() => (problem ? null : {
    ...saved, default_sample_rate: defRate, max_stored_bodies: capN, retention_days: dayN, redact,
    // Written only when stored before or changed, so an untouched form stays unchanged on scenarios without them.
    ...(saved.max_bodies_per_workload_per_day !== undefined || dailyN !== dailyCap(saved) ? { max_bodies_per_workload_per_day: dailyN ?? undefined } : {}),
    ...(saved.edge_sampling !== undefined || edge !== true ? { edge_sampling: edge } : {}),
    workloads: rows.map((r) => ({ workload_id: r.id, sample_rate: parseRate(r.rate), paused: r.paused, records_per_day: r.perDay })),
  }), [problem, saved, defRate, dailyN, edge, capN, dayN, redact, rows]);
  const effect = next ? captureEffect(saved, next) : null;
  const savedById = new Map(saved.workloads.map((w) => [w.workload_id, w]));

  const setRow = (id: string, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const save = async () => {
    if (!next) return;
    setSaving(true);
    try {
      await ds.saveCapture(next);
      setDone(true);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <section className="section" aria-labelledby="cap-org">
        <h2 className="section-title" id="cap-org">Organisation defaults</h2>
        <div className="cap-defaults">
          <div className="field">
            <label className="field-label" htmlFor={ids.daily}><Term id="daily_capture_cap">Daily capture cap</Term></label>
            <input id={ids.daily} className="input num" inputMode="numeric" value={daily} disabled={!editable} onChange={(e) => setDaily(e.target.value)}
              aria-invalid={badDaily ? 'true' : undefined} />
            <span className="field-hint">Per workload, however busy the day. <code>ingest.max_bodies_per_workload_per_day</code></span>
          </div>
          <div className="field">
            <label className="field-label" htmlFor={ids.def}>Maximum share (%)</label>
            <input id={ids.def} className="input num" inputMode="decimal" value={def} disabled={!editable} onChange={(e) => setDef(e.target.value)}
              aria-invalid={Number.isNaN(defRate) ? 'true' : undefined} />
            <span className="field-hint">Of a workload's traffic; the default for new workloads. <code>ingest.body_sample_rate</code></span>
          </div>
          <div className="field">
            <label className="field-label" htmlFor={ids.cap}>Most requests kept in full</label>
            <input id={ids.cap} className="input num" inputMode="numeric" value={capText} disabled={!editable} onChange={(e) => setCapText(e.target.value)}
              aria-invalid={Number.isNaN(capN) ? 'true' : undefined} placeholder="no cap" />
            <span className="field-hint"><span className="num">{fmtCount(saved.stored_bodies)}</span>{saved.max_stored_bodies !== null && <> of <span className="num">{fmtCount(saved.max_stored_bodies)}</span></>} stored now</span>
          </div>
          <div className="field">
            <label className="field-label" htmlFor={ids.days}>Retention (days)</label>
            <input id={ids.days} className="input num" inputMode="numeric" value={days} disabled={!editable} onChange={(e) => setDays(e.target.value)}
              aria-invalid={badDays ? 'true' : undefined} />
            <span className="field-hint">For requests kept in full that are not in a benchmark. 0 keeps nothing outside frozen benchmarks.</span>
          </div>
          <div className="field">
            <span className="field-label">Redaction</span>
            <label className="check settings-check"><input type="checkbox" checked={redact} disabled={!editable} onChange={(e) => setRedact(e.target.checked)} /> Mask personal data in requests kept in full</label>
            <span className="field-hint">Secrets are always masked.</span>
          </div>
          <div className="field">
            <span className="field-label">Trim before sending</span>
            <label className="check settings-check"><input type="checkbox" checked={edge} disabled={!editable} onChange={(e) => setEdge(e.target.checked)} /> Drop prompts and answers of requests not kept, on your side</label>
            <span className="field-hint">Only counts, tokens and timings leave your network for those. <code>ingest.edge_sampling</code></span>
          </div>
        </div>
      </section>

      <section className="section" aria-labelledby="cap-wl">
        <div className="section-head">
          <h2 className="section-title" id="cap-wl">Per workload</h2>
          <span className="note">Paused stops keeping requests in full; they are still counted.</span>
        </div>
        <div className="tbl-wrap">
          <table className="tbl cap-tbl">
            <thead>
              <tr>
                <th scope="col">Workload</th>
                <th scope="col" className="num">Maximum share (%)</th>
                <th scope="col">Paused</th>
                <th scope="col" className="num">Requests / day</th>
                <th scope="col" className="num">Kept in full / day</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const rate = parseRate(r.rate);
                const capNow = badDaily ? dailyCap(saved) : dailyN!;
                const now = Number.isNaN(rate) ? null : bodiesPerDay({ records_per_day: r.perDay, sample_rate: rate, paused: r.paused }, capNow);
                const was = bodiesPerDay(savedById.get(r.id)!, dailyCap(saved));
                return (
                  <tr key={r.id}>
                    <td className="mono">{r.id}</td>
                    <td className="num">
                      <input className="input num cap-rate" inputMode="decimal" aria-label={`Maximum share for ${r.id}, percent`} value={r.rate} disabled={!editable}
                        aria-invalid={Number.isNaN(rate) ? 'true' : undefined} onChange={(e) => setRow(r.id, { rate: e.target.value })} />
                    </td>
                    <td><label className="check"><input type="checkbox" aria-label={`Pause ${r.id}`} checked={r.paused} disabled={!editable} onChange={(e) => setRow(r.id, { paused: e.target.checked })} /></label></td>
                    <td className="num">{fmtCount(r.perDay)}</td>
                    <td className="num">
                      {now === null ? <span className="subtle">—</span> : fmtCount(now)}
                      {now !== null && now !== was && <div className="cap-delta">{fmtCountChange(now - was)} from {fmtCount(was)}</div>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <div className="cap-effect" aria-live="polite">
        {effect ? (
          <>
            <p>{keepSentence(rows.reduce((n, r) => n + (r.paused ? 0 : r.perDay), 0), effect.perDayAfter)}</p>
            <p>
              <b>{effect.changed ? 'With these changes' : 'At these settings'}</b>: <span className="num">{fmtCount(effect.perDayAfter)}</span> requests kept in full a day
              {effect.perDayAfter !== effect.perDayBefore && <> (now <span className="num">{fmtCount(effect.perDayBefore)}</span>, {fmtCountChange(effect.perDayAfter - effect.perDayBefore)})</>}.
              {' '}With {plural(next!.retention_days, 'day')} of retention, about <span className="num">{fmtCount(effect.steadyAfter)}</span> are held at a time
              {next!.max_stored_bodies === null ? ', with no cap.' : effect.overCap
                ? <>: over the cap of <span className="num">{fmtCount(next!.max_stored_bodies)}</span>{effect.daysToCap !== null && <>, reached in about <span className="num">{effect.daysToCap}</span> days</>}. Then the oldest requests not in a benchmark are deleted first.</>
                : <>, under the cap of <span className="num">{fmtCount(next!.max_stored_bodies)}</span>.</>}
            </p>
            <p>Model-call cost does not change: sampling decides what is kept, and tests run on frozen benchmarks.</p>
          </>
        ) : <p>{problem}</p>}
      </div>
      <p className="cap-fixed" style={{ marginTop: 'var(--space-3)' }}>Changes apply to new requests. Benchmarks already frozen do not change.</p>

      {editable ? (
        <div className="settings-actions" style={{ marginTop: 'var(--space-4)' }}>
          <Button variant="primary" onClick={save} disabled={saving || !next || !effect?.changed}>{saving ? 'Saving' : 'Save'}</Button>
          <span className="note" role="status">{done ? 'Saved. New requests follow these settings.' : ''}</span>
        </div>
      ) : <p className="note" style={{ marginTop: 'var(--space-4)' }}>An editor changes sampling. You can read it here.</p>}
      {problem && <ErrorLine>{problem}</ErrorLine>}
      {error && <ErrorLine>{error}</ErrorLine>}
    </>
  );
}
