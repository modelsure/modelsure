// Step 2: connect traffic (docs/13 §2.2). One question first: where are your model calls today? Then one connector,
// then one form or snippet. Continue unlocks at 100 requests, or once history is imported; a preview opens at 15.
import { Fragment, useEffect, useId, useState, type FormEvent } from 'react';
import { useDataSource, useSession } from '../../data/context';
import { CLOUD_INGEST_URL } from '../../data/derive';
import { FIRST_REQUESTS_NEEDED, requestsSoFar } from '../../data/onboarding';
import { Button } from '../../components/Button';
import { CodeBlock } from '../../components/CodeBlock';
import { ProgressLine } from '../../components/ProgressLine';
import { NO_REQUESTS_HINT_MIN } from '../../cloud/config';
import { fmtCount } from '../../lib/format';
import {
  LANES, PREVIEW_AT, connector, connectorsIn, laneFor, pingSnippet, snippetFor, subQuestion,
  type Connector, type ConnectorId, type Lane, type SubChoice,
} from './snippets';
import { errorText, type StepProps } from './types';
import css from './onboarding.module.css';

/** `a `code` b` → text with <code>. */
function Inline({ text }: { text: string }) {
  return <>{text.split('`').map((p, i) => (i % 2 ? <code key={i}>{p}</code> : <Fragment key={i}>{p}</Fragment>))}</>;
}

const hhmm = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
};

export function ConnectStep({ o, reload, go }: StepProps) {
  const ds = useDataSource();
  const session = useSession();
  const [lane, setLane] = useState<Lane | null>(() => laneFor(o.connect.via));
  const [picked, setPicked] = useState<ConnectorId | null>(null);
  const [freshKey, setFreshKey] = useState<string | null>(null);
  const [keyAt, setKeyAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [importedFrom, setImportedFrom] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const endpoint = session.data?.deployment.ingest_url ?? CLOUD_INGEST_URL;
  const n = requestsSoFar(o);
  const fileRead = o.connect.via === 'file' && n > 0;
  const ready = n >= FIRST_REQUESTS_NEEDED || fileRead;
  const hasKey = !!freshKey || !!o.connect.key_last4;
  const c = picked ? connector(picked) : null;

  useEffect(() => {
    if (keyAt === null || ready) return;
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, [keyAt, ready]);
  const quiet = keyAt !== null && !o.connect.first_request_at && now - keyAt >= NO_REQUESTS_HINT_MIN * 60_000;

  const realImport = !!ds.capabilities().importFile;

  const pickLane = (l: Lane) => { setLane(l); setPicked(null); setError(null); };
  const pickConnector = (x: Connector) => {
    setPicked(x.id);
    setError(null);
    if (x.via !== 'file') ds.saveOnboarding({ via: x.via }).catch(() => { /* Continue saves again */ });
  };

  const createKey = async () => {
    setBusy(true);
    setError(null);
    try {
      const k = await ds.createIngestKey();
      setFreshKey(k.key);
      setKeyAt(Date.now());
      setNow(Date.now());
      reload();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  /** Imports and uploads read the history at once (fixture: every request arrives). */
  const importFrom = async (name: string, file?: File) => {
    setBusy(true);
    setError(null);
    setProblems([]);
    try {
      if (file && realImport) {
        const r = await ds.importTraffic(file);
        setProblems(r.problems);
        if (!r.accepted && !r.duplicates) {
          throw new Error(`No requests could be read from ${r.file}. Check that each line is one request in JSON.`);
        }
      }
      await ds.saveOnboarding({ via: 'file' });
      setImportedFrom(name);
      reload();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const next = async () => {
    setBusy(true);
    try {
      await go('workloads', { via: fileRead ? 'file' : c && c.via !== 'file' ? c.via : (o.connect.via !== 'file' && o.connect.via) || 'litellm' });
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  const live = !!c && c.shape === 'snippet';
  return (
    <>
      <h1 className={css.h1}>Connect your traffic</h1>
      <p className={css.lede}>ModelSure reads a copy of your model calls. It is not in your request path.</p>
      <div className={css.body}>
        <fieldset className={css.lanes}>
          <legend className={css.question}>Where are your model calls today?</legend>
          {LANES.map((l) => (
            <label key={l.id} className={css.lane} data-on={lane === l.id || undefined}>
              <input type="radio" name="lane" className="visually-hidden" checked={lane === l.id} onChange={() => pickLane(l.id)} />
              <span className={css.laneTitle}>{l.title}</span>
              <span className={css.badge}>{l.badge}</span>
              <span className={css.laneLine}>{l.line}</span>
            </label>
          ))}
        </fieldset>

        {lane && (
          <fieldset className={css.connectors}>
            <legend className={css.question}>Which one?</legend>
            {connectorsIn(lane).map((x) => (
              <label key={x.id} className={css.connectorRow}>
                <input type="radio" name="connector" checked={picked === x.id} onChange={() => pickConnector(x)} />
                <span className={css.connectorName}>{x.name}</span>
                {picked === x.id && <span className={css.connectorLine}>{x.line}</span>}
              </label>
            ))}
          </fieldset>
        )}

        {c && (
          <div className={css.panel}>
            {c.shape === 'form' && <ImportForm c={c} busy={busy} done={fileRead} onImport={() => importFrom(c.name)} />}
            {c.shape === 'upload' && (
              <label className={`field ${css.file}`}>
                <span className="field-label">File</span>
                <input type="file" accept=".jsonl,.json,.ndjson" disabled={busy} onChange={(e) => { const f = e.target.files?.[0]; if (f) void importFrom(f.name, f); }} />
                <span className="field-hint">
                  {realImport
                    ? 'JSON or JSON Lines, one request per line. Secrets are masked before anything is saved.'
                    : "In the demo the file stays on your computer; the demo's requests stand in for it."}
                </span>
              </label>
            )}
            {live && <LiveSnippet id={c.id} endpoint={endpoint} freshKey={freshKey} keyLast4={o.connect.key_last4} busy={busy} onCreate={createKey} />}
          </div>
        )}

        {error && <p className={css.error} role="alert">{error}</p>}
        {problems.length > 0 && (
          <div className={css.hint}>
            <p>Some lines were skipped:</p>
            <ul>{problems.map((line, i) => <li key={i}>{line}</li>)}</ul>
          </div>
        )}

        {(fileRead || (live && hasKey)) && (
          <div className={css.status} aria-live="polite">
            {fileRead ? (
              <p className={css.statusLine}>Imported {fmtCount(n)} requests{importedFrom ? ` from ${importedFrom}` : ''}.</p>
            ) : o.connect.first_request_at ? (
              <>
                <p className={css.statusLine}>
                  First request at {hhmm(o.connect.first_request_at)} UTC · {ready
                    ? `${fmtCount(n)} requests in: enough to find workloads.`
                    : `workloads appear after ${FIRST_REQUESTS_NEEDED} requests: ${fmtCount(n)} of ${FIRST_REQUESTS_NEEDED}`}
                </p>
                {!ready && <div className={css.statusProgress}><ProgressLine done={n} total={FIRST_REQUESTS_NEEDED} label="Requests received" /></div>}
                {!ready && n >= PREVIEW_AT && <Preview n={n} ids={o.workloads_found.map((w) => w.workload_id)} />}
              </>
            ) : (
              <>
                <p className={css.statusLine}><span className={css.wait}>Waiting for the first request</span></p>
                {quiet && <p className={css.hint}>No requests yet. Check the endpoint and the key, or send the test request above.</p>}
              </>
            )}
            {!ready && <Notify email={o.email} />}
          </div>
        )}
      </div>
      <div className={css.footer}>
        {/* One primary per view: Continue becomes primary once it can be used. */}
        <Button variant={ready ? 'primary' : 'secondary'} size={40} onClick={next} disabled={!ready || busy}>Continue</Button>
        {!ready && <span className={css.footerNote}>{c?.lane === 'import' ? 'Continue once the history is read.' : `Continue once ${FIRST_REQUESTS_NEEDED} requests are in.`}</span>}
      </div>
    </>
  );
}

function ImportForm({ c, busy, done, onImport }: { c: Connector; busy: boolean; done: boolean; onImport: () => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const empty = c.fields?.find((f) => !f.options && !(values[f.id] ?? '').trim());
    if (empty) { setError(`Enter the ${empty.label.toLowerCase()}.`); return; }
    setError(null);
    onImport();
  };
  return (
    <form className={css.form} onSubmit={submit} noValidate key={c.id}>
      {c.fields?.map((f) => (
        <label key={f.id} className="field">
          <span className="field-label">{f.label}</span>
          {f.options ? (
            <select className="input" value={values[f.id] ?? f.options[0]} onChange={(e) => setValues({ ...values, [f.id]: e.target.value })}>
              {f.options.map((x) => <option key={x}>{x}</option>)}
            </select>
          ) : (
            <input className="input" type={f.secret ? 'password' : 'text'} autoComplete="off" placeholder={f.placeholder}
              value={values[f.id] ?? ''} onChange={(e) => setValues({ ...values, [f.id]: e.target.value })} />
          )}
        </label>
      ))}
      <span className="field-hint" id={`${id}-h`} role={error ? 'alert' : undefined}>{error ?? 'Read access only. Stored encrypted; not kept in this build.'}</span>
      <div><Button variant={done ? 'secondary' : 'primary'} size={40} type="submit" disabled={busy}>{done ? 'Import again' : 'Import history'}</Button></div>
    </form>
  );
}

function LiveSnippet({ id, endpoint, freshKey, keyLast4, busy, onCreate }: {
  id: ConnectorId; endpoint: string; freshKey: string | null; keyLast4: string | null; busy: boolean; onCreate: () => void;
}) {
  const [sub, setSub] = useState<SubChoice>('no');
  const [pinged, setPinged] = useState(false);
  const question = subQuestion(id);
  const shown = freshKey ?? '<your connection key>';
  const snip = snippetFor(id, endpoint, shown, sub);
  const ping = pingSnippet(endpoint, shown);
  return (
    <>
      <div className={css.key}>
        {freshKey ? (
          <><span>Connection key, shown once:</span> <span className={css.keyValue}>{freshKey}</span></>
        ) : keyLast4 ? (
          <><span>Your connection key ends in <span className="mono">…{keyLast4}</span>. Lost it?</span>
            <Button size={28} onClick={onCreate} disabled={busy}>Create a new key</Button></>
        ) : (
          <Button variant="primary" size={40} onClick={onCreate} disabled={busy}>Create a connection key</Button>
        )}
      </div>
      {(freshKey || keyLast4) && (
        <>
          {question && (
            <fieldset className={css.sub}>
              <legend>{question}</legend>
              <label className="check"><input type="radio" name={`sub-${id}`} checked={sub === 'yes'} onChange={() => setSub('yes')} /> Yes</label>
              <label className="check"><input type="radio" name={`sub-${id}`} checked={sub === 'no'} onChange={() => setSub('no')} /> No</label>
            </fieldset>
          )}
          <ol className={css.steps}>{snip.before.map((s) => <li key={s}><Inline text={s} /></li>)}</ol>
          <CodeBlock title={snip.title} code={snip.code} />
          {snip.after.length > 0 && <p className={css.after}>{snip.after.map((s) => <Inline key={s} text={s} />)}</p>}
          <details className={css.disclosure}>
            <summary>Test the connection right now</summary>
            <p className={css.after}>Sends one test request named <code>modelsure-ping</code>. It is not counted as traffic.</p>
            <CodeBlock title={ping.title} code={ping.code} />
            <p className={css.pingRow}>
              <Button size={28} onClick={() => setPinged(true)}>Check for the test request</Button>
              {pinged && <span role="status">Connected · 2 s ago</span>}
            </p>
          </details>
        </>
      )}
    </>
  );
}

function Preview({ n, ids }: { n: number; ids: string[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={css.preview}>
      <Button size={28} onClick={() => setOpen(!open)} aria-expanded={open}>Preview workloads ({fmtCount(n)} of {FIRST_REQUESTS_NEEDED})</Button>
      {open && (
        <>
          <p className={css.hint}>Preview only. Answers need at least {FIRST_REQUESTS_NEEDED} requests per workload.</p>
          <ul className={css.previewList}>{ids.map((w) => <li key={w} className="mono">{w}</li>)}</ul>
        </>
      )}
    </div>
  );
}

function Notify({ email }: { email: string }) {
  const [open, setOpen] = useState(false);
  const [how, setHow] = useState<'email' | 'slack'>('email');
  const [to, setTo] = useState(email);
  const [channel, setChannel] = useState('');
  const [done, setDone] = useState<string | null>(null);
  if (done) return <p className={css.hint} role="status">{done} Nothing is sent in this build.</p>;
  if (!open) return <p className={css.notifyRow}><Button variant="ghost" size={28} onClick={() => setOpen(true)}>Notify me when {FIRST_REQUESTS_NEEDED} requests arrive</Button></p>;
  const target = how === 'email' ? to.trim() : channel.trim();
  return (
    <form className={css.notify} onSubmit={(e) => {
      e.preventDefault();
      if (!target) return;
      setDone(how === 'email'
        ? `We will email ${target} when ${FIRST_REQUESTS_NEEDED} requests are in, with a link back to this step.`
        : `We will post in ${target} when ${FIRST_REQUESTS_NEEDED} requests are in, with a link back to this step.`);
    }}>
      <span className="check"><input type="radio" id="n-email" name="notify" checked={how === 'email'} onChange={() => setHow('email')} /><label htmlFor="n-email">Email</label></span>
      <span className="check"><input type="radio" id="n-slack" name="notify" checked={how === 'slack'} onChange={() => setHow('slack')} /><label htmlFor="n-slack">Slack</label></span>
      {how === 'email'
        ? <input className="input" type="email" aria-label="Email address" value={to} onChange={(e) => setTo(e.target.value)} placeholder="dev@company.com" />
        : <input className="input" aria-label="Slack channel" value={channel} onChange={(e) => setChannel(e.target.value)} placeholder="#ml-alerts" />}
      <Button size={28} type="submit" disabled={!target}>Notify me</Button>
    </form>
  );
}
