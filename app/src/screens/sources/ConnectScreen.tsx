import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import type { Deployment, Source } from '@fixtures/types';
import type { DataSource } from '../../data/DataSource';
import { useDataSource, useSession } from '../../data/context';
import { useReloadable } from '../../data/hooks';
import { Button } from '../../components/Button';
import { CodeBlock } from '../../components/CodeBlock';
import { CopyButton } from '../../components/CopyButton';
import { ErrorLine } from '../../components/EmptyState';
import { SegmentedControl } from '../../components/SegmentedControl';
import { Collapsible } from '../../components/case';
import { fmtCount, plural } from '../../lib/format';
import { toConnect } from '../../lib/href';
import { canEdit } from '../../lib/roles';
import { useTitle } from '../../lib/useTitle';
import {
  FILE_SNIPPET, KEY_PLACEHOLDER, LIVE_VIAS, SUB_QUESTION, asVia, codeRuns, connectStatus, defaultVia, ingestBase, liveSnippet, maskKey,
  type ConnectStatus, type LiveVia, type SubChoice,
} from './connectModel';
import { WAYS_IN, wayInUrl } from './sourcesModel';
import { SourcesHead } from './SourcesNav';
import './sources.css';

const NO_RECORDS_FIX = 'No requests yet. Check the endpoint and the key in the snippet, and that the sender was restarted.';
const WAIT_LIMIT_MS = 10 * 60_000;
const POLL_MS = 10_000;

interface ConnectData { asOf: string; sources: Source[]; bySource: Map<string, number> }

async function loadConnect(ds: DataSource): Promise<ConnectData> {
  const [overview, sources, workloads] = await Promise.all([ds.getOverview(), ds.getSources(), ds.getWorkloads()]);
  const bySource = new Map<string, number>();
  for (const w of workloads) bySource.set(w.source_id, (bySource.get(w.source_id) ?? 0) + 1);
  return { asOf: overview.as_of, sources, bySource };
}

/** The key shown once, per page load: leaving the page and coming back shows it masked. */
let createdKey: { key: string; at: number; seen: boolean } | null = null;

/** `/sources/connect?via=file|litellm|otel|sdk`: get the first requests in (spec §3.3), Traffic · Connect. */
export default function ConnectScreen() {
  useTitle('Connect · Sources');
  const [params] = useSearchParams();
  const asked = asVia(params.get('via'));
  const session = useSession();
  const res = useReloadable((ds) => loadConnect(ds), []);
  const d = res.data;
  const deployment = session.data?.deployment;
  const editor = !!session.data && canEdit(session.data.member.role);
  const via: LiveVia = asked && asked !== 'file' ? asked : d ? defaultVia(d.sources) : 'litellm';
  const live = d ? connectStatus(via, d.sources, d.bySource, d.asOf) : null;

  // While a live way in waits for its first record, look again every 10 s.
  const { reload } = res;
  const waiting = live?.state === 'waiting';
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(reload, POLL_MS);
    return () => clearInterval(t);
  }, [waiting, reload]);

  const fileRef = useRef<HTMLElement>(null);
  useEffect(() => { if (asked === 'file') fileRef.current?.scrollIntoView({ block: 'nearest' }); }, [asked]);

  const meta = deployment ? (
    <>
      {deployment.mode === 'cloud' ? 'ModelSure Cloud' : `Self-hosted ${deployment.version}`}<span className="sep">·</span>
      receives traffic on <span className="mono">{ingestBase(deployment.ingest_url)}</span><span className="sep">·</span>not in your request path
    </>
  )
    : 'Get the first requests in';

  return (
    <div className="page connect-page">
      <SourcesHead title="Connect" question="How does ModelSure get a copy of your model calls?" current={3} meta={meta} />
      {!deployment ? (
        session.status === 'error' ? <ErrorLine>{session.error?.message}</ErrorLine> : <p className="connect-status" role="status">Loading</p>
      ) : (
        <div className="connect-grid">
          <section ref={fileRef} className={`connect-block${asked === 'file' ? ' is-asked' : ''}`} aria-labelledby="try-title">
            <h2 className="section-title" id="try-title">Try with a file</h2>
            <p className="connect-lede">A JSONL export. First results in about ten minutes.</p>
            <FileBlock deployment={deployment} status={d ? connectStatus('file', d.sources, d.bySource, d.asOf) : null} error={res.status === 'error'} onImported={res.reload} />
          </section>

          <section className="connect-block" aria-labelledby="prod-title">
            <h2 className="section-title" id="prod-title">Connect production traffic</h2>
            <p className="connect-lede">One callback. Benchmarks keep up with your traffic.</p>
            <SegmentedControl label="Way in" current={LIVE_VIAS.findIndex((v) => v.id === via)}
              items={LIVE_VIAS.map((v) => ({ label: v.label, href: toConnect(v.id) }))} />
            <LiveBlock key={via} via={via} deployment={deployment} editor={editor} status={live} error={res.status === 'error'} loading={!d && res.status !== 'error'} />
          </section>
        </div>
      )}

      {deployment && deployment.mode !== 'cloud' && <OtherWays />}
    </div>
  );
}

function Steps({ items }: { items: ReactNode[] }) {
  return <ol className="connect-steps">{items.map((x, i) => <li key={i}>{x}</li>)}</ol>;
}

function Ticks({ text }: { text: string }) {
  return <>{codeRuns(text).map((r, i) => (r.code ? <code key={i}>{r.text}</code> : <span key={i}>{r.text}</span>))}</>;
}

function StatusLine({ status, error, loading, waitedTooLong, file = false }: { status: ConnectStatus | null; error: boolean; loading: boolean; waitedTooLong?: boolean; file?: boolean }) {
  if (error && file) return null;
  if (error || waitedTooLong) return <ErrorLine>{NO_RECORDS_FIX}</ErrorLine>;
  if (loading || !status) return <p className="connect-status" role="status">Loading</p>;
  return (
    <p className={`connect-status is-${status.state}`} role="status" aria-live="polite">
      {!file && <span className="connect-state">{status.state}</span>}
      <span>{status.line}</span>
    </p>
  );
}

function LiveBlock({ via, deployment, editor, status, error, loading }: {
  via: LiveVia; deployment: Deployment; editor: boolean; status: ConnectStatus | null; error: boolean; loading: boolean;
}) {
  const ds = useDataSource();
  const cloud = deployment.mode === 'cloud';
  const base = ingestBase(deployment.ingest_url);
  const [key, setKey] = useState(() => createdKey);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!key || status?.state !== 'waiting') return;
    const t = setInterval(() => setNow(Date.now()), POLL_MS);
    return () => clearInterval(t);
  }, [key, status?.state]);
  // The full key is shown once; after leaving the page it reads masked.
  useEffect(() => () => { if (createdKey) createdKey.seen = true; }, []);
  const showKey = key && !key.seen ? key.key : null;
  const [sub, setSub] = useState<SubChoice>('no');
  const question = SUB_QUESTION[via];
  const snippet = liveSnippet(via, deployment, showKey, sub);
  const create = () => {
    setKeyError(null);
    ds.createIngestKey().then(
      (k) => { createdKey = { key: k.key, at: Date.now(), seen: false }; setKey({ ...createdKey }); },
      (e: unknown) => setKeyError(e instanceof Error ? e.message : String(e)),
    );
  };
  const waitedTooLong = !!key && status?.state === 'waiting' && now - key.at > WAIT_LIMIT_MS;
  const needsKey = cloud && !key;

  return (
    <div className="connect-body">
      <dl className="connect-facts">
        <div>
          <dt>Endpoint</dt>
          <dd><code className="connect-url">{base}</code><CopyButton text={base} /></dd>
        </div>
        <div>
          <dt>Connection key</dt>
          <dd>
            {key ? (
              showKey ? (
                <span className="connect-key">
                  <code>{showKey}</code><CopyButton text={showKey} />
                  <span className="note">Shown once. Put it in your secret store now; it is in the snippet below.</span>
                </span>
              ) : <span><code>{maskKey(key.key)}</code> <span className="note">created; shown once. Create another to see a full key.</span></span>
            ) : editor ? (
              <span className="connect-key"><Button variant={cloud ? 'primary' : 'secondary'} onClick={create}>Create connection key</Button><span className="note">The key is shown once.</span></span>
            ) : <span className="note">An editor creates the connection key.</span>}
            {key && !showKey && editor && <Button size={28} variant="ghost" onClick={create}>Create another</Button>}
            {!cloud && !key && <span className="note">Not needed on the machine ModelSure runs on.</span>}
            {keyError && <ErrorLine>{keyError}</ErrorLine>}
          </dd>
        </div>
      </dl>

      {question && (
        <fieldset className="connect-sub">
          <legend className="field-label">{question}</legend>
          <label className="check"><input type="radio" name={`sub-${via}`} checked={sub === 'yes'} onChange={() => setSub('yes')} /> Yes</label>
          <label className="check"><input type="radio" name={`sub-${via}`} checked={sub === 'no'} onChange={() => setSub('no')} /> No</label>
        </fieldset>
      )}
      <Steps items={[
        ...snippet.before.map((t) => <Ticks key={t} text={t} />),
        <div key="snippet" className="connect-snippet">
          <span>Set these in the {snippet.title}:</span>
          <CodeBlock title={snippet.title} code={snippet.code} />
          {needsKey && <span className="note">The snippet has <code>{KEY_PLACEHOLDER}</code> until you create a key.</span>}
        </div>,
        ...snippet.after.map((t) => <Ticks key={t} text={t} />),
      ]} />
      {!needsKey && (
        <div className="connect-copy">
          <CopyButton text={snippet.code} label="Copy snippet" variant="primary" size={32} />
        </div>
      )}
      <StatusLine status={status} error={error} loading={loading} waitedTooLong={waitedTooLong} />
      {status?.state === 'connected' && status.source && (
        <p className="note">
          <span className="mono">{status.source.name}</span> · {fmtCount(status.source.bodies_captured)} kept in full
          {status.source.content_capture === 'sampled' ? `, sampled at ${Math.round(status.source.sample_rate * 100)}%` : ''}.
        </p>
      )}
    </div>
  );
}

function FileBlock({ deployment, status, error, onImported }: { deployment: Deployment; status: ConnectStatus | null; error: boolean; onImported: () => void }) {
  const ds = useDataSource();
  const cloud = deployment.mode === 'cloud';
  const real = !!ds.capabilities().importFile;
  const [picked, setPicked] = useState<string | null>(null);
  const onFile = async (f: File | undefined) => {
    if (!f) return;
    if (real) {
      try {
        const r = await ds.importTraffic(f);
        setPicked(r.accepted
          ? `Imported ${plural(r.accepted, 'request')} from ${r.file}.`
          : `No requests could be read from ${r.file}. Check that each line is one request in JSON.`);
        onImported();
      } catch (e) {
        setPicked(e instanceof Error ? e.message : String(e));
      }
      return;
    }
    const lines = (await f.text()).split('\n').filter((l) => l.trim());
    let ok = 0;
    for (const l of lines) { try { JSON.parse(l); ok++; } catch { /* counted as not JSON */ } }
    setPicked(ok === lines.length
      ? `${f.name}: ${fmtCount(ok)} requests, each a JSON object. In the demo the file stays on your computer.`
      : `${f.name}: ${fmtCount(lines.length - ok)} of ${fmtCount(lines.length)} lines are not JSON. Export one JSON object per line.`);
  };
  return (
    <div className="connect-body">
      <Steps items={[
        <>Export your calls as JSONL: one request and its answer per line, as OpenAI, LiteLLM or ModelSure records.</>,
        cloud ? (
          <span key="upload">Upload it. Workloads are found from 100 requests, and the first benchmark is built from the file.</span>
        ) : (
          <div key="snippet" className="connect-snippet">
            <span>Import it where ModelSure runs. Workloads are found from 100 requests, and the first benchmark is built from the file.</span>
            <CodeBlock title={FILE_SNIPPET.title} code={FILE_SNIPPET.code} />
          </div>
        ),
      ]} />
      {(cloud || real) && (
        <div className="connect-upload">
          <label className="btn btn-secondary">
            Upload JSONL
            <input type="file" accept=".jsonl,.json,application/jsonl" className="visually-hidden" onChange={(e) => void onFile(e.target.files?.[0])} />
          </label>
          {picked && <p className="note" role="status">{picked}</p>}
        </div>
      )}
      <StatusLine status={status} error={error} loading={!status && !error} file />
      <p className="note">To keep results current, connect production traffic next.</p>
    </div>
  );
}

function OtherWays() {
  return (
    <section className="section connect-other" aria-label="Other ways in">
      <Collapsible title="Other ways in" meta={<span>{WAYS_IN.length} more imports, from a terminal where ModelSure runs</span>}>
        <ul className="ways-list">
          {WAYS_IN.map((w) => (
            <li key={w.id}>
              <div className="ways-head">
                <span className="ways-name">{w.name}</span>
                <a href={wayInUrl(w)} target="_blank" rel="noreferrer">Docs</a>
              </div>
              <CodeBlock title={w.title} code={w.code} />
            </li>
          ))}
        </ul>
      </Collapsible>
    </section>
  );
}
