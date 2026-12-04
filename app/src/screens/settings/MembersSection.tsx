import { useCallback, useId, useState } from 'react';
import type { Deployment, Member, Role, Workload } from '@fixtures/types';
import { useDataSource } from '../../data/context';
import { useMembers } from '../../data/hooks';
import { Button } from '../../components/Button';
import { CodeBlock } from '../../components/CodeBlock';
import { Dialog } from '../../components/Dialog';
import { EmptyState, ErrorLine } from '../../components/EmptyState';
import { SkeletonRows } from '../../components/SkeletonRows';
import { fmtDate } from '../../lib/format';
import { ROLE_TEXT, ROLES } from '../../lib/roles';

/** Settings · Members (spec §3.2, §3.3). Self-hosted Community: review links only, no accounts. */
export function MembersSection({ deployment, me, workloads, editable, onChanged }: { deployment: Deployment; me: Member; workloads: Workload[]; editable: boolean; onChanged?: () => void }) {
  const res = useMembers();
  const [inviting, setInviting] = useState(false);
  const close = useCallback(() => setInviting(false), []);
  const linkOnly = deployment.mode === 'self_hosted' && deployment.license !== 'enterprise';
  const shown = (res.data ?? []).filter((m) => !linkOnly || m.access === 'review_link');
  const onlyMe = linkOnly ? shown.length === 0 : shown.filter((m) => m.handle !== me.handle).length === 0;

  return (
    <section className="section settings-sec" id="members" aria-labelledby="mb-title">
      <div className="section-head">
        <h2 className="section-title" id="mb-title">Members</h2>
        {editable && <Button onClick={() => setInviting(true)}>{linkOnly ? 'Invite reviewer' : 'Invite'}</Button>}
      </div>
      <p className="settings-lede">
        {linkOnly ? (
          <>Self-hosted Community has no accounts or roles: anyone who can open this app can use all of it. Reviewers get in with a review link, single-use, that expires after <code>review.link_ttl_days</code> (14 by default), and see only the review queue. SSO accounts and roles come with the Enterprise licence (<code>MODELSURE_LICENSE_KEY</code>).</>
        ) : (
          <>Roles: admin ({ROLE_TEXT.admin}), editor ({ROLE_TEXT.editor}), approver ({ROLE_TEXT.approver}), reviewer ({ROLE_TEXT.reviewer}), viewer ({ROLE_TEXT.viewer}).</>
        )}
      </p>
      {res.status === 'error' ? <ErrorLine>{res.error?.message}</ErrorLine>
        : !res.data ? <SkeletonRows rows={3} rowH={32} label="Loading members" />
          : onlyMe ? <EmptyState>Only you. Invite a reviewer to share the review queue.</EmptyState>
            : (
              <div className="tbl-wrap">
                <table className="tbl members-tbl">
                  <caption className="visually-hidden">Members and their access</caption>
                  <thead>
                    <tr><th scope="col">Name</th><th scope="col">Role</th><th scope="col">Access</th><th scope="col">Workloads</th><th scope="col">Joined</th><th scope="col">Invited by</th></tr>
                  </thead>
                  <tbody>
                    {shown.map((m) => (
                      <tr key={m.handle}>
                        <td>
                          <div>{m.name}{m.handle === me.handle && <span className="subtle"> · you</span>}</div>
                          <div className="mono subtle">{m.handle}{m.email ? ` · ${m.email}` : ''}</div>
                        </td>
                        <td>{m.role}</td>
                        <td>{m.access === 'account' ? 'account' : 'review link'}</td>
                        <td className="mono">{m.workload_ids ? m.workload_ids.join(', ') : <span className="subtle">all</span>}{m.languages.length ? <div className="subtle">{m.languages.join(', ')}</div> : null}</td>
                        <td className="mono">{m.joined_at ? fmtDate(m.joined_at) : <span className="subtle">invited {fmtDate(m.invited_at)}, not joined</span>}</td>
                        <td className="mono">{m.invited_by}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
      <InviteDialog open={inviting} onClose={close} linkOnly={linkOnly} workloads={workloads} onInvited={() => { res.reload(); onChanged?.(); }} />
    </section>
  );
}

function InviteDialog({ open, onClose, linkOnly, workloads, onInvited }: { open: boolean; onClose: () => void; linkOnly: boolean; workloads: Workload[]; onInvited: () => void }) {
  const ds = useDataSource();
  const emailId = useId();
  const roleId = useId();
  const langId = useId();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('reviewer');
  const [scope, setScope] = useState<string[]>([]);
  const [langs, setLangs] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);

  const reset = () => { setEmail(''); setRole('reviewer'); setScope([]); setLangs(''); setError(null); setLink(null); setSentTo(null); setBusy(false); };
  const done = () => { reset(); onClose(); };
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await ds.invite({
        email: linkOnly ? null : email, role: linkOnly ? 'reviewer' : role,
        workloadIds: (linkOnly || role === 'reviewer') && scope.length ? scope : null,
        languages: langs.split(',').map((x) => x.trim()).filter(Boolean),
      });
      setLink(r.reviewLink);
      setSentTo(r.member.email ?? r.member.handle);
      onInvited();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const reviewer = linkOnly || role === 'reviewer';

  return (
    <Dialog open={open} onClose={done} title={linkOnly ? 'Invite a reviewer' : 'Invite a member'}
      actions={sentTo ? undefined : <Button variant="primary" size={28} onClick={send} disabled={busy}>{linkOnly ? 'Create review link' : 'Send invite'}</Button>}>
      {sentTo ? (
        link ? (
          <>
            <p>Review link for <span className="mono">{sentTo}</span>. It is shown once, works once, and expires after 14 days. Send it yourself.</p>
            <CodeBlock title="review link" code={link} />
          </>
        ) : <p>Invite sent to <span className="mono">{sentTo}</span>. They appear as not joined until they open the sign-in link.</p>
      ) : (
        <>
          {!linkOnly && (
            <div className="field">
              <label className="field-label" htmlFor={emailId}>Email</label>
              <input id={emailId} className="input" type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
          )}
          {!linkOnly && (
            <div className="field">
              <label className="field-label" htmlFor={roleId}>Role</label>
              <select id={roleId} className="select" value={role} onChange={(e) => setRole(e.target.value as Role)}>
                {ROLES.map((r) => <option key={r} value={r}>{r}: {ROLE_TEXT[r]}</option>)}
              </select>
            </div>
          )}
          {reviewer && (
            <fieldset className="field invite-scope">
              <legend className="field-label">Workloads to review</legend>
              <span className="field-hint">None ticked: every workload. Reviewers never see model names, likely ranges or answers.</span>
              {workloads.map((w) => (
                <label className="check mono" key={w.id}>
                  <input type="checkbox" checked={scope.includes(w.id)}
                    onChange={(e) => setScope((s) => (e.target.checked ? [...s, w.id] : s.filter((x) => x !== w.id)))} />
                  {w.id}
                </label>
              ))}
            </fieldset>
          )}
          {reviewer && (
            <div className="field">
              <label className="field-label" htmlFor={langId}>Languages (optional)</label>
              <input id={langId} className="input" value={langs} placeholder="hi-Latn" onChange={(e) => setLangs(e.target.value)} />
              <span className="field-hint">Language tags, comma separated, for example hi-Latn.</span>
            </div>
          )}
          {error && <ErrorLine>{error}</ErrorLine>}
        </>
      )}
    </Dialog>
  );
}
