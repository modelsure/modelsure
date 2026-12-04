// Settings → Usage and billing, Cloud only (docs/12 §5, docs/13 §1.4). Plans come from ./plans; billing is a stub
// until the provider is chosen.
import { useAccount } from '../../data/hooks';
import { Button } from '../../components/Button';
import { ErrorLine } from '../../components/EmptyState';
import { SkeletonRows } from '../../components/SkeletonRows';
import { fmtCount, fmtDollars, fmtMonth } from '../../lib/format';
import { PLANS, planById, type Plan } from './plans';

const money = (usd: number) => (usd < 10 ? `$${usd.toFixed(2)}` : fmtDollars(usd));

export function BillingSection() {
  const account = useAccount();
  if (account.status === 'success' && !account.data) return null; // self-hosted: no billing
  const u = account.data?.usage;
  // AccountStub carries no plan yet (billing.plan is null until billing is connected): then no plan is marked.
  const tier = (account.data?.billing as { plan?: Plan['id'] | null } | undefined)?.plan ?? null;
  const current = tier ? planById(tier) : null;
  return (
    <section className="section settings-sec" id="billing" aria-labelledby="bill-title">
      <h2 className="section-title" id="bill-title">Usage and billing</h2>
      {account.status === 'loading' && <SkeletonRows rows={4} rowH={32} />}
      {account.status === 'error' && <ErrorLine>{account.error?.message}</ErrorLine>}
      {u && (
        <>
          <p className="settings-lede">This month{u.month ? `, ${fmtMonth(u.month)}` : ''}:</p>
          <dl className="settings-dl">
            <dt>Workloads watched</dt><dd><span className="num">{fmtCount(u.workloads_watched)}</span>{current && current.workloads !== null && <span className="subtle"> of {current.workloads} on {current.name}</span>}</dd>
            <dt>Requests captured</dt><dd className="num">{fmtCount(u.requests_captured)}</dd>
            <dt>Members</dt><dd><span className="num">{fmtCount(u.members)}</span>{current && current.members !== null && <span className="subtle"> of {current.members} on {current.name}</span>}</dd>
            <dt>Testing spend on your keys</dt><dd><span className="num">{money(u.testing_usd)}</span> <span className="subtle">billed by your provider, not by ModelSure</span></dd>
            <dt>Plan</dt><dd>{current ? current.name : 'Not chosen yet'}</dd>
          </dl>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 'var(--space-3)', maxWidth: 860 }}>
            {PLANS.map((p) => <PlanCard key={p.id} p={p} current={p.id === current?.id} />)}
          </div>
          <p className="settings-lede">Model calls are billed by your provider, never by ModelSure.</p>
          <p className="note">Billing is not connected in this build.</p>
        </>
      )}
    </section>
  );
}

function PlanCard({ p, current }: { p: Plan; current: boolean }) {
  const facts = [
    p.workloads === null ? 'Workloads: as agreed' : `Up to ${p.workloads} workloads watched`,
    p.members === null ? 'Members: as agreed' : `${p.members} ${p.members === 1 ? 'member' : 'members'}${p.outsideReviewers ? `, plus up to ${p.outsideReviewers} outside reviewers` : ''}`,
    p.retentionDays === null ? 'Retention: as agreed' : `${p.retentionDays} days of retention`,
    ...p.features,
  ];
  return (
    <div style={{ border: `1px solid ${current ? 'var(--accent)' : 'var(--border)'}`, borderRadius: 'var(--radius-2)', padding: 'var(--space-4)', display: 'grid', gap: 'var(--space-2)', alignContent: 'start' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 'var(--space-2)' }}>
        <b>{p.name}</b>{current && <span className="note">Your plan</span>}
      </div>
      <span className="num" style={{ fontSize: 'var(--text-sm)' }}>{p.price}</span>
      <ul style={{ margin: 0, paddingLeft: '1.1em', fontSize: 'var(--text-sm)', color: 'var(--fg-muted)', display: 'grid', gap: 2 }}>
        {facts.map((f) => <li key={f}>{f}</li>)}
      </ul>
      {!current && <div><Button size={28} disabled>{p.id === 'enterprise' ? 'Talk to us' : `Move to ${p.name}`}</Button></div>}
    </div>
  );
}
