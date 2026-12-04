// Settings → Organisation, Cloud only (docs/12 §5, docs/13 §1.4, §5.3): name (editable by an admin), id, created,
// where the data lives and how ModelSure runs, retention, staff access, Leave organisation. Delete organisation lives
// in Data. Renaming, staff access and leaving are front-end stubs in this build; retention saves with sampling.
import { useEffect, useId, useState } from 'react';
import type { CaptureSettings } from '@fixtures/types';
import { useDataSource, useSession } from '../../data/context';
import { useAccount, useCapture } from '../../data/hooks';
import { useData } from '../../data/useData';
import { Button } from '../../components/Button';
import { Dialog } from '../../components/Dialog';
import { ErrorLine } from '../../components/EmptyState';
import { SkeletonRows } from '../../components/SkeletonRows';
import { fmtDate } from '../../lib/format';
import { RETENTION } from './plans';

const REGION: Record<string, string> = { us: 'United States (us-east-1)', eu: 'European Union, Frankfurt (eu-central-1)', 'us-east-1': 'United States (us-east-1)', 'eu-central-1': 'European Union, Frankfurt (eu-central-1)' };
const MODES: { id: string; name: string; line: string }[] = [
  { id: 'cloud', name: 'ModelSure Cloud', line: 'Hosted by ModelSure in the region above.' },
  { id: 'hybrid_vpc', name: 'In-VPC worker with the hosted app', line: 'A worker in your cloud keeps prompts and answers in your account; the hosted app stores only counts and results.' },
  { id: 'self_hosted', name: 'Self-hosted', line: 'Everything runs in your account.' },
];

export function OrganisationSection() {
  const account = useAccount();
  const session = useSession();
  const activity = useData((ds) => ds.getActivity(), []);
  const org = account.data?.orgs.find((o) => o.id === account.data?.current_org_id);
  const [name, setName] = useState('');
  const [saved, setSaved] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const nameId = useId();
  useEffect(() => { if (org) setName(org.name); }, [org]);

  if (account.status === 'success' && !account.data) return null; // self-hosted: one install, no organisations
  const created = activity.data?.map((a) => a.at).sort()[0];
  const admin = org?.role === 'admin';

  return (
    <section className="section settings-sec" id="organisation" aria-labelledby="org-title">
      <h2 className="section-title" id="org-title">Organisation</h2>
      {account.status === 'loading' && <SkeletonRows rows={3} rowH={32} />}
      {account.status === 'error' && <ErrorLine>{account.error?.message}</ErrorLine>}
      {org && (
        <>
          <form className="settings-actions" onSubmit={(e) => { e.preventDefault(); setSaved(name.trim() ? 'Renaming is not saved in this build.' : 'Enter a name, for example Halden Payments.'); }}>
            <label className="field">
              <span className="field-label">Name</span>
              <input className="input" value={name} onChange={(e) => { setName(e.target.value); setSaved(null); }} disabled={!admin}
                aria-describedby={`${nameId}-h`} style={{ width: 280 }} />
              <span className="field-hint" id={`${nameId}-h`}>{saved ?? (admin ? 'Shown to every member.' : 'An admin can rename it.')}</span>
            </label>
            {admin && <Button type="submit" disabled={name.trim() === org.name}>Save name</Button>}
          </form>
          <dl className="settings-dl">
            <dt>Id</dt><dd className="mono">{org.id}</dd>
            <dt>Created</dt><dd className="mono">{created ? fmtDate(created) : 'Not recorded'}</dd>
            <dt>Your role</dt><dd>{org.role}</dd>
            <dt>Where your data lives</dt><dd>{session.data?.deployment.region ? REGION[session.data.deployment.region] ?? session.data.deployment.region : 'Chosen when the organisation was created'}</dd>
            <dt>How ModelSure runs</dt>
            <dd>
              {MODES.map((m) => {
                const on = (session.data?.deployment.mode ?? 'cloud') === m.id;
                return (
                  <div key={m.id} style={{ color: on ? 'var(--fg)' : 'var(--fg-muted)' }}>
                    {m.name}{on ? ' · this organisation' : m.id === 'hybrid_vpc' ? ' · coming' : ''}
                    {(on || m.id === 'hybrid_vpc') && <span className="subtle">. {m.line}</span>}
                  </div>
                );
              })}
            </dd>
          </dl>
          <Retention editable={admin} />
          <StaffAccess editable={admin} />
          <div><Button onClick={() => setLeaving(true)}>Leave organisation</Button></div>
          <Dialog open={leaving} onClose={() => setLeaving(false)} title={`Leave ${org.name}?`}
            actions={<>
              <Button onClick={() => setLeaving(false)}>Stay</Button>
              <Button disabled aria-describedby="org-leave-note">Leave organisation</Button>
            </>}>
            <p className="settings-lede">You lose access to its workloads, results and reviews. An admin can invite you again.</p>
            <p className="note" id="org-leave-note">Leaving is not available in this build.</p>
          </Dialog>
        </>
      )}
    </section>
  );
}

function Retention({ editable }: { editable: boolean }) {
  const ds = useDataSource();
  const cap = useCapture();
  const id = useId();
  const [days, setDays] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  if (!cap.data) return null;
  const value = days ?? String(cap.data.retention_days ?? RETENTION.defaultDays);
  const n = Number(value);
  const bad = !value.trim() || !Number.isInteger(n) || n < RETENTION.minDays || n > RETENTION.maxDays;
  const save = async () => {
    if (bad || !cap.data) return;
    const next: CaptureSettings = { ...cap.data, retention_days: n };
    try {
      await ds.saveCapture(next);
      setNote('Saved.');
      cap.reload();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <div className="settings-actions" style={{ alignItems: 'flex-end' }}>
      <label className="field">
        <span className="field-label">Keep requests for</span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
          <input id={id} className="input num" inputMode="numeric" style={{ width: 72 }} value={value} disabled={!editable}
            aria-invalid={bad ? 'true' : undefined} aria-describedby={`${id}-h`} onChange={(e) => { setDays(e.target.value); setNote(null); }} />
          <span className="subtle">days</span>
        </span>
        <span className="field-hint" id={`${id}-h`}>
          {bad ? `Enter a whole number from ${RETENTION.minDays} to ${RETENTION.maxDays}.`
            : n === 0 ? 'Nothing is kept outside frozen benchmarks.'
              : `Requests kept in full are deleted after ${n} days unless a benchmark uses them. 0 keeps nothing outside frozen benchmarks. Default ${RETENTION.defaultDays}.`}
        </span>
      </label>
      {editable && <Button onClick={save} disabled={bad || n === cap.data.retention_days}>Save</Button>}
      {note && <span className="note" role="status">{note}</span>}
    </div>
  );
}

const STAFF_WINDOWS = [{ id: '24h', label: '24 hours' }, { id: '72h', label: '3 days' }, { id: '7d', label: '7 days' }];

function StaffAccess({ editable }: { editable: boolean }) {
  const [on, setOn] = useState(false);
  const [span, setSpan] = useState(STAFF_WINDOWS[0]!.id);
  const label = STAFF_WINDOWS.find((w) => w.id === span)!.label;
  return (
    <div style={{ display: 'grid', gap: 'var(--space-2)' }}>
      <label className="check settings-check">
        <input type="checkbox" checked={on} disabled={!editable} onChange={(e) => setOn(e.target.checked)} />
        <span>Let ModelSure staff see this organisation's data, for support</span>
      </label>
      {on ? (
        <span className="settings-lede" style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
          For
          <select className="input" aria-label="How long staff access lasts" value={span} onChange={(e) => setSpan(e.target.value)} style={{ width: 120, height: 28 }}>
            {STAFF_WINDOWS.map((w) => <option key={w.id} value={w.id}>{w.label}</option>)}
          </select>
          then it turns off by itself. Each look is written to Activity. Not saved in this build.
        </span>
      ) : <span className="note">Off. Staff cannot see prompts, answers or results unless an admin turns this on for a set time.</span>}
      {on && <span className="note">Access ends after {label}.</span>}
    </div>
  );
}
