import { useCallback, useEffect, useMemo, useState, type ComponentType } from 'react';
import { Link, useLocation } from 'react-router';
import type { Contender, DetailLevel, Deployment, EvalBudget, Member, Source, Watch, Workload } from '@fixtures/types';
import type { Capabilities, DataSource } from '../../data/DataSource';
import { useSession } from '../../data/context';
import { useData } from '../../data/useData';
import { Button } from '../../components/Button';
import { CodeBlock } from '../../components/CodeBlock';
import { Dialog } from '../../components/Dialog';
import { ErrorLine } from '../../components/EmptyState';
import { modeLabelText } from '../../lib/mode';
import { SkeletonRows } from '../../components/SkeletonRows';
import { Term } from '../../components/Term';
import { useDetail } from '../../lib/detail';
import { fmtDate } from '../../lib/format';
import { getTheme, setTheme, type ThemeChoice } from '../../lib/theme';
import { canAdmin } from '../../lib/roles';
import { toWatch } from '../../lib/href';
import { useTitle } from '../../lib/useTitle';
import { AuditSection } from './AuditSection';
import { BudgetSection } from './BudgetSection';
import { MembersSection } from './MembersSection';
import { regionLabel } from '../../cloud/config';
import { channelParts, endpointKey, endpointsOf, renderYaml, type Endpoint } from './yaml';
import './settings.css';
import '../../styles/traffic-plain.css';

// Organisation and Usage and billing are package C's (docs/12 §5). They are mounted when their files exist, so this
// screen builds before and after C adds them. Each may export its component by name or as default.
type Section = ComponentType<{ deployment: Deployment; me: Member }>;
const cSections = import.meta.glob<Record<string, Section>>('./{OrganisationSection,BillingSection}.tsx', { eager: true });
const pickSection = (file: string, name: string): Section | null => {
  const m = cSections[file];
  return m ? (m[name] ?? m.default ?? null) : null;
};
const OrganisationSection = pickSection('./OrganisationSection.tsx', 'OrganisationSection');
const BillingSection = pickSection('./BillingSection.tsx', 'BillingSection');

interface SettingsData {
  org: string;
  deployment: string;
  contenders: Contender[];
  workloads: Workload[];
  watches: Watch[];
  sources: Source[];
  budget: EvalBudget | null;
  margins: { normal: number | null; critical: number | null };
  caps: Capabilities;
}

async function loadSettings(ds: DataSource): Promise<SettingsData> {
  const [overview, contenders, workloads, watches, snapshot, sources, budget] = await Promise.all([
    ds.getOverview(), ds.getContenders(), ds.getWorkloads(), ds.getWatches(), ds.getSnapshot(), ds.getSources(), ds.getBudget().catch(() => null),
  ]);
  const critical = new Set(workloads.filter((w) => w.critical).map((w) => w.current_bench_id));
  const pick = (crit: boolean) => snapshot.runs.find((r) => critical.has(r.bench_id) === crit)?.margin_pts ?? null;
  return {
    org: overview.org.name, deployment: overview.org.deployment, contenders, workloads, watches, sources, budget,
    margins: { normal: pick(false), critical: pick(true) }, caps: ds.capabilities(),
  };
}

type SectionId = 'endpoints' | 'budget' | 'members' | 'notifications' | 'feed' | 'display' | 'audit' | 'account' | 'data' | 'appearance'
  | 'organisation' | 'billing' | 'config';
/** docs/12 §4: the order of Settings. `cloud`: label in Cloud; `cloudOnly`: hidden self-hosted; `when`: shown only if mounted. */
const SECTIONS: { id: SectionId; label: string; cloud?: string; cloudOnly?: boolean; when?: boolean }[] = [
  { id: 'endpoints', label: 'Endpoints', cloud: 'Provider keys' },
  { id: 'budget', label: 'Testing budget' },
  { id: 'members', label: 'Members' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'feed', label: 'Model feed' },
  { id: 'display', label: 'Display' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'account', label: 'Account', cloudOnly: true },
  { id: 'data', label: 'Data' },
  { id: 'organisation', label: 'Organisation', cloudOnly: true, when: !!OrganisationSection },
  { id: 'billing', label: 'Usage and billing', cloudOnly: true, when: !!BillingSection },
  { id: 'audit', label: 'Audit' },
  { id: 'config', label: 'modelsure.yaml' },
];

export default function SettingsScreen() {
  useTitle('Settings');
  const res = useData((ds) => loadSettings(ds), []);
  const session = useSession();
  const head = (actions?: React.ReactNode, meta?: React.ReactNode) => (
    <header className="page-head">
      <div>
        <h1 className="page-title">Settings</h1>
        <p className="page-question">Where ModelSure sends test calls, what it may spend, who can see results, and how results are shown.</p>
        <p className="page-meta">{meta ?? 'Keys, testing budget, members, notifications, model feed, display and audit'}</p>
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  );
  const err = res.error ?? session.error;
  if (err) return <div className="page">{head()}<ErrorLine>{err.message}</ErrorLine></div>;
  if (!res.data || !session.data) return <div className="page">{head()}<div className="section"><SkeletonRows rows={6} rowH={40} label="Loading settings" /></div></div>;
  return <Settings data={res.data} deployment={session.data.deployment} me={session.data.member} head={head} />;
}

function Settings({ data, deployment, me, head }: {
  data: SettingsData; deployment: Deployment; me: Member;
  head: (a?: React.ReactNode, m?: React.ReactNode) => React.ReactNode;
}) {
  const { hash } = useLocation();
  const [feed, setFeed] = useState(true);
  const [theme, setChoice] = useState<ThemeChoice>(() => getTheme());
  const [budget, setBudget] = useState<EvalBudget | null>(data.budget);
  const [version, setVersion] = useState(0);
  const bump = useCallback(() => setVersion((v) => v + 1), []);
  const cloud = deployment.mode === 'cloud';
  const admin = canAdmin(me.role);
  const eps = useMemo(() => endpointsOf(data.contenders), [data.contenders]);
  const yaml = useMemo(() => renderYaml({
    contenders: data.contenders, workloads: data.workloads, watches: data.watches, feedEnabled: feed, margins: data.margins,
    budget: budget ?? undefined,
  }), [data, feed, budget]);
  const dirty = !feed;

  // Sections are deep-linkable (#budget …); scroll there once the data is in.
  useEffect(() => {
    if (!hash) return;
    document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' });
  }, [hash]);

  const pickTheme = (t: ThemeChoice) => { setTheme(t); setChoice(t); };

  return (
    <div className="page settings-page">
      {head(
        cloud ? undefined : <Button disabled={!data.caps.saveSettings || !dirty} aria-describedby="save-note">Save modelsure.yaml</Button>,
        <>{modeLabelText(deployment, data.org)}<span className="sep">·</span>{cloud ? deployment.app_url.replace(/^https?:\/\//, '') : data.deployment}<span className="sep">·</span>signed in as <span className="mono">{me.handle}</span> ({me.role})</>,
      )}
      <p className="note" id="save-note">
        {cloud
          ? 'ModelSure Cloud keeps these settings for your organisation. Testing budget, members and display save here; the rest is read by the CLI after modelsure login.'
          : data.caps.saveSettings
            ? 'Changes are written to modelsure.yaml.'
            : 'Testing budget, members and display save here. The rest of this page reads modelsure.yaml and does not write it: change a setting, copy the file at the end of the page, and restart modelsure serve.'}
      </p>

      <nav className="settings-toc" aria-label="Settings sections">
        {SECTIONS.filter((x) => (cloud || !x.cloudOnly) && x.when !== false).map((x) => <a key={x.id} href={`#${x.id}`}>{cloud && x.cloud ? x.cloud : x.label}</a>)}
      </nav>

      <Endpoints deployment={deployment} eps={eps} editable={admin} />

      <BudgetSection workloads={data.workloads} editable={admin} onSaved={(b) => { setBudget(b); bump(); }} />

      <MembersSection deployment={deployment} me={me} workloads={data.workloads} editable={admin} onChanged={bump} />

      <section className="section settings-sec" id="notifications" aria-labelledby="nt-title">
        <h2 className="section-title" id="nt-title">Notifications</h2>
        {data.watches.length === 0 ? (
          <p className="settings-lede">No Watch rules, so nothing is sent. <Link to={toWatch()}>Add a rule in Compare · Watch</Link>.</p>
        ) : (
          <>
            <p className="settings-lede">Each Watch rule posts its result to these channels. Rules themselves live in <Link to={toWatch()}>Compare · Watch</Link>. One message is also sent when the <Term id="testing_budget" /> is used up.</p>
            <ul className="watch-defs">
              {data.watches.map((w) => (
                <li key={w.id}>
                  <div className="wd-name">{w.name}</div>
                  <div className="subtle">on {w.triggers.join(', ')} · {w.scope_bench_ids.length === 1 ? '1 benchmark' : `${w.scope_bench_ids.length} benchmarks`}{w.provider_filter.length ? ` · ${w.provider_filter.join(', ')} models` : ''}</div>
                  <ul className="wd-ch">
                    {w.channels.map((ch) => {
                      const p = channelParts(ch);
                      return <li key={ch}><span className="wd-kind">{p.kind}</span> <span className="mono">{p.target}</span></li>;
                    })}
                  </ul>
                </li>
              ))}
            </ul>
          </>
        )}
        <MessageDetail />
      </section>

      <section className="section settings-sec" id="feed" aria-labelledby="fd-title">
        <h2 className="section-title" id="fd-title">Model feed</h2>
        <label className="check settings-check">
          <input type="checkbox" checked={feed} onChange={(e) => setFeed(e.target.checked)} />
          <span>Read the public model feed every 6 hours</span>
        </label>
        <p className="settings-lede">
          {feed
            ? <>The feed lists model releases, price changes and retirements. {cloud ? 'It sends nothing about your data.' : 'It is the only outbound call ModelSure makes, and it sends nothing about your data.'} Feed address: <span className="mono">modelsure.dev/feed/v1/models.json</span>.</>
            : 'Feed off. Watch runs on schedule only: releases, price changes and retirements are not detected, and Coming up in Compare · Watch stays empty.'}
        </p>
      </section>

      <DisplaySection cloud={cloud} />

      <section className="section settings-sec" id="appearance" aria-labelledby="ap-title">
        <h2 className="section-title" id="ap-title">Appearance</h2>
        <fieldset className="seg theme-seg">
          <legend className="visually-hidden">Appearance</legend>
          {(['system', 'light', 'dark'] as const).map((t) => (
            <label key={t} className={theme === t ? 'is-on' : undefined}>
              <input type="radio" name="theme" value={t} checked={theme === t} onChange={() => pickTheme(t)} />
              {t === 'system' ? 'System' : t === 'light' ? 'Light' : 'Dark'}
            </label>
          ))}
        </fieldset>
        <p className="settings-lede">Stored in this browser only.</p>
      </section>

      {cloud && <Account deployment={deployment} me={me} />}

      <DataSection deployment={deployment} sources={data.sources} editable={admin} />

      {cloud && OrganisationSection && <OrganisationSection deployment={deployment} me={me} />}
      {cloud && BillingSection && <BillingSection deployment={deployment} me={me} />}

      <AuditSection deployment={deployment} version={version} />

      <section className="section settings-sec" id="config" aria-labelledby="cf-title">
        <h2 className="section-title" id="cf-title">modelsure.yaml</h2>
        <p className="settings-lede">
          {cloud
            ? 'The same configuration as a self-hosted modelsure.yaml. Keep it to move your benchmarks between Cloud and self-hosted; the benchmark format is the same.'
            : <>The configuration behind this page{dirty ? ', with your change' : ''}. Every key can be overridden by an environment variable.</>}
        </p>
        <CodeBlock title="modelsure.yaml" code={yaml} />
      </section>
    </div>
  );
}

// ---------------------------------------------------------------- endpoints

function Endpoints({ deployment, eps, editable }: { deployment: Deployment; eps: Endpoint[]; editable: boolean }) {
  const cloud = deployment.mode === 'cloud';
  const [adding, setAdding] = useState(false);
  const close = useCallback(() => setAdding(false), []);
  const keyOf = (name: string) => deployment.provider_keys.find((k) => k.endpoint === name);
  return (
    <section className="section settings-sec" id="endpoints" aria-labelledby="ep-title">
      <div className="section-head">
        <h2 className="section-title" id="ep-title">{cloud ? 'Provider keys' : 'Endpoints'}</h2>
        {cloud && editable && <Button onClick={() => setAdding(true)}>Add key</Button>}
      </div>
      <p className="settings-lede">
        {cloud
          ? 'Where ModelSure sends test calls for your current model, the models you compare and the AI judge, on your provider keys. Keys are stored encrypted, write-only after saving, and shown as their last 4 characters. They are used only for tests you or your Watch start.'
          : 'Where ModelSure sends test calls for your current model, the models you compare and the AI judge. Keys stay in your environment; modelsure.yaml names the variable only. Read-only here: change the file below.'}
      </p>
      <div className="tbl-wrap">
        <table className="tbl ep-tbl">
          <thead>
            <tr>
              <th scope="col">Endpoint</th><th scope="col">Kind</th>
              {cloud ? <><th scope="col">Key</th><th scope="col">Added</th></> : <><th scope="col">Name in modelsure.yaml</th><th scope="col">Key from</th></>}
              <th scope="col">Called for</th>
            </tr>
          </thead>
          <tbody>
            {eps.map((e) => {
              const k = keyOf(e.name);
              return (
                <tr key={`${e.kind}|${e.name}`}>
                  <td className="mono">{e.name}</td>
                  <td className="mono">{e.kind}</td>
                  {cloud ? (
                    <>
                      <td className="mono">{k?.last4 ? `…${k.last4}` : <span className="subtle">no key</span>}</td>
                      <td className="mono">{k ? <>{fmtDate(k.added_at)} · {k.added_by}</> : ''}</td>
                    </>
                  ) : (
                    <>
                      <td className="mono">{endpointKey(e)}</td>
                      <td className="mono">{k?.env_var ?? (e.kind === 'vertex' || e.kind === 'bedrock-converse' ? <span className="subtle">provider credential chain</span> : <span className="subtle">not set</span>)}</td>
                    </>
                  )}
                  <td>
                    <ul className="ep-list">
                      {e.contenders.map((c) => (
                        <li key={c.id}><span className="mono">{c.id}</span>{c.role === 'baseline' && <span className="subtle"> · current model</span>}</li>
                      ))}
                    </ul>
                  </td>
                </tr>
              );
            })}
            {deployment.provider_keys.filter((k) => !eps.some((e) => e.name === k.endpoint)).map((k) => (
              <tr key={k.id}>
                <td className="mono">{k.endpoint}</td>
                <td className="mono">{k.provider}</td>
                {cloud ? (
                  <><td className="mono">{k.last4 ? `…${k.last4}` : ''}</td><td className="mono">{fmtDate(k.added_at)} · {k.added_by}</td></>
                ) : (
                  <><td className="mono subtle">—</td><td className="mono">{k.env_var ?? <span className="subtle">provider credential chain</span>}</td></>
                )}
                <td className="subtle">no model in this comparison</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {cloud && <AddKeyDialog open={adding} onClose={close} />}
    </section>
  );
}

function AddKeyDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [target, setTarget] = useState('');
  return (
    <Dialog open={open} onClose={onClose} title="Add a provider key"
      actions={<Button variant="primary" size={28} disabled aria-describedby="ak-note">Save key</Button>}>
      <div className="field">
        <label className="field-label" htmlFor="ak-target">Provider or gateway URL</label>
        <input id="ak-target" className="input" value={target} onChange={(e) => setTarget(e.target.value)} placeholder="api.openai.com or https://litellm.example.internal" />
      </div>
      <div className="field">
        <label className="field-label" htmlFor="ak-key">Key</label>
        <input id="ak-key" className="input" type="password" autoComplete="off" />
        <span className="field-hint">Stored encrypted and never shown again; the list shows its last 4 characters.</span>
      </div>
      <p className="note" id="ak-note">This demo does not store keys, so Save key is off.</p>
    </Dialog>
  );
}

// ---------------------------------------------------------------- account, data

function Account({ deployment, me }: { deployment: Deployment; me: Member }) {
  return (
    <section className="section settings-sec" id="account" aria-labelledby="ac-title">
      <h2 className="section-title" id="ac-title">Account</h2>
      <dl className="settings-dl">
        <dt>Signed in as</dt><dd>{me.name} <span className="mono subtle">{me.handle}{me.email ? ` · ${me.email}` : ''}</span></dd>
        <dt>Role</dt><dd>{me.role}</dd>
        <dt>Sign-in</dt><dd>Email sign-in link</dd>
        <dt>Region</dt><dd>{deployment.region ? regionLabel(deployment.region) : 'To be confirmed'}</dd>
      </dl>
      <div><Button disabled aria-describedby="ac-note">Sign out</Button></div>
      <p className="note" id="ac-note">Signing out is off in this demo.</p>
    </section>
  );
}

function DataSection({ deployment, sources, editable }: { deployment: Deployment; sources: Source[]; editable: boolean }) {
  const cloud = deployment.mode === 'cloud';
  return (
    <section className="section settings-sec" id="data" aria-labelledby="dt-title">
      <h2 className="section-title" id="dt-title">Data</h2>
      {cloud ? (
        <>
          <p className="settings-lede">Delete a source and everything derived from it (requests, benchmarks, test runs, reviews), or the whole organisation. Deletion cannot be undone.</p>
          {sources.length > 0 && (
            <ul className="data-list">
              {sources.map((x) => (
                <li key={x.id}><span className="mono">{x.id}</span> <span className="subtle">{x.name}</span>
                  <Button size={28} disabled aria-describedby="dt-note">Delete source</Button></li>
              ))}
            </ul>
          )}
          <p className="note" id="dt-note">{editable ? 'Deletion is off in this demo.' : 'An admin deletes data.'}</p>
        </>
      ) : (
        <>
          <p className="settings-lede">Delete a source and everything derived from it from the command line. Requests kept in full that are not in a benchmark are kept for <code>privacy.retention_days</code> (30 by default).</p>
          <CodeBlock title="terminal" code={`$ modelsure purge --source ${sources[0]?.id ?? '<source-id>'}`} />
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- display (docs/12 §2.2)

const DETAIL_CHOICES: { level: DetailLevel; label: string; note: string }[] = [
  { level: 'simple', label: 'Simple', note: 'plain sentences, numbers one click away' },
  { level: 'detailed', label: 'Detailed', note: 'ranges, allowed drop and test cases on every result' },
];

/** Show results: Simple · Detailed. The same setting as the Compare header toggle and the account menu. */
function DisplaySection({ cloud }: { cloud: boolean }) {
  const { level, setLevel } = useDetail();
  return (
    <section className="section settings-sec" id="display" aria-labelledby="dp-title">
      <h2 className="section-title" id="dp-title">Display</h2>
      <fieldset className="display-choices">
        <legend className="field-label">Show results</legend>
        {DETAIL_CHOICES.map((c) => (
          <label key={c.level} className="display-choice" aria-label={`${c.label} (${c.note})`}>
            <input type="radio" name="detail" value={c.level} checked={level === c.level} onChange={() => setLevel(c.level)} />
            <span><b>{c.label}</b> <span className="note">({c.note})</span></span>
          </label>
        ))}
      </fieldset>
      <p className="settings-lede">
        {cloud ? 'Saved on your account, for you only.' : 'Stored in this browser.'} The answer words and what a result is based on do not change;
        only how much is shown at once. The terminal prints Simple unless <code>--detail</code>.
      </p>
    </section>
  );
}

/** Slack and pull-request messages: Simple or Detailed (docs/12 §2.2.1). A Watch rule sets it with notify.detail. */
function MessageDetail() {
  const [detail, setDetail] = useState<DetailLevel>('simple');
  return (
    <div className="field" style={{ marginTop: 'var(--space-4)' }}>
      <fieldset className="seg theme-seg">
        <legend className="field-label">Message detail</legend>
        {(['simple', 'detailed'] as const).map((d) => (
          <label key={d} className={detail === d ? 'is-on' : undefined}>
            <input type="radio" name="msg-detail" value={d} checked={detail === d} onChange={() => setDetail(d)} />
            {d === 'simple' ? 'Simple' : 'Detailed'}
          </label>
        ))}
      </fieldset>
      <span className="field-hint">For Slack and pull-request messages. A Watch rule can set its own with <code>notify.detail</code>. Not saved in this build.</span>
    </div>
  );
}
