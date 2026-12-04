// Step 4 (docs/13 §2.3): first "How do you call models today?" (gateway, cloud account or direct keys), then the
// models to compare, each marked with how it is reached, and which AI judge will be used. Open-weight models run
// on whatever endpoint the person connected; there is no default host. A missing third provider never blocks.
import { useId, useMemo, useState, type FormEvent } from 'react';
import type { Contender, Model, ModelSuggestion } from '@fixtures/types';
import { useSession } from '../../data/context';
import { useData } from '../../data/useData';
import { useSuggestions } from '../../data/hooks';
import { Button } from '../../components/Button';
import { ErrorLine, EmptyState } from '../../components/EmptyState';
import { SkeletonRows } from '../../components/SkeletonRows';
import { Term } from '../../components/Term';
import { listJoin } from '../../lib/format';
import { errorText, type StepProps } from './types';
import css from './onboarding.module.css';

type Access = 'gateway' | 'cloud' | 'direct';
type CloudId = 'aws' | 'gcp' | 'azure';
interface Field { id: string; label: string; placeholder: string; secret?: boolean }

const ACCESS: { id: Access; title: string; line: string }[] = [
  { id: 'gateway', title: 'My existing gateway', line: 'LiteLLM proxy, OpenRouter, Cloudflare or Vercel AI Gateway, Bifrost or Kong. Every model it reaches is ready.' },
  { id: 'cloud', title: 'My cloud account', line: 'AWS Bedrock, Google Vertex AI or Azure AI Foundry, with a role you grant. Calls count toward your cloud contract.' },
  { id: 'direct', title: 'Direct provider keys', line: 'OpenAI, Anthropic, Google, or an open-weight host such as Fireworks, Together, Baseten, DeepInfra or your own vLLM server.' },
];
const GATEWAYS = ['LiteLLM proxy', 'OpenRouter', 'Cloudflare AI Gateway', 'Vercel AI Gateway', 'Bifrost', 'Kong AI Gateway'];
const GATEWAY_FIELDS: Field[] = [
  { id: 'url', label: 'Gateway URL', placeholder: 'https://litellm.internal.example/v1' },
  { id: 'key', label: 'Virtual key or API key', placeholder: 'sk-…', secret: true },
];
const CLOUDS: { id: CloudId; name: string; fields: Field[]; reaches: (m: Model) => boolean }[] = [
  { id: 'aws', name: 'AWS Bedrock', reaches: (m) => m.provider === 'anthropic' || m.open_weight, fields: [
    { id: 'role', label: 'Role to assume (invoke only)', placeholder: 'arn:aws:iam::123456789012:role/modelsure-invoke' },
    { id: 'region', label: 'Region', placeholder: 'us-east-1' },
  ] },
  { id: 'gcp', name: 'Google Vertex AI', reaches: (m) => m.provider === 'google' || m.provider === 'anthropic' || m.open_weight, fields: [
    { id: 'project', label: 'Project ID', placeholder: 'acme-ml-prod' },
    { id: 'region', label: 'Region', placeholder: 'europe-west4' },
    { id: 'sa', label: 'Service account (Workload Identity)', placeholder: 'modelsure@acme-ml-prod.iam.gserviceaccount.com' },
  ] },
  { id: 'azure', name: 'Azure AI Foundry', reaches: (m) => m.provider === 'openai' || m.open_weight, fields: [
    { id: 'endpoint', label: 'Foundry endpoint', placeholder: 'https://acme.services.ai.azure.com' },
    { id: 'client', label: 'Managed identity client ID', placeholder: '00000000-0000-0000-0000-000000000000' },
  ] },
];
/** Hosts for open-weight models with direct keys, by region (docs/13 §2.3). Never a single default host. */
const HOSTS_US_EU = ['Fireworks', 'Together', 'Baseten', 'DeepInfra', 'OpenRouter', 'Your own vLLM or SGLang server'];
const HOSTS_INDIA = ['E2E Networks', 'Yotta', 'Vertex AI Mumbai', 'Bedrock Mumbai', 'OpenRouter', 'Your own vLLM or SGLang server'];

const GROUPS: { id: ModelSuggestion['group']; title: string }[] = [
  { id: 'cheaper', title: 'Cheaper' },
  { id: 'newer', title: 'Newer' },
  { id: 'open_weight', title: 'Open-weight' },
];
const article = (w: string) => (/^[AEIOU]/.test(w) ? 'an' : 'a');
const PROVIDER: Record<Contender['provider'], string> = {
  openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google', alibaba: 'open-weight host', openrouter: 'OpenRouter', fireworks: 'Fireworks',
  together: 'Together', baseten: 'Baseten', self_hosted: 'your own server', aws_bedrock: 'AWS Bedrock', gcp_vertex: 'Google Vertex AI', azure_foundry: 'Azure AI Foundry',
};
const FRONTIER = new Set<Contender['provider']>(['openai', 'anthropic', 'google']);
/** The model family a judge must differ from: the maker for closed models, the family for open-weight ones. */
const familyOf = (m: Model) => (m.open_weight ? ({ gemma: 'google', 'gpt-oss': 'openai' } as Record<string, string>)[m.family] ?? m.family : m.provider);

function Fields({ fields, values, set }: { fields: Field[]; values: Record<string, string>; set: (v: Record<string, string>) => void }) {
  return (
    <>
      {fields.map((f) => (
        <label key={f.id} className="field">
          <span className="field-label">{f.label}</span>
          <input className="input" type={f.secret ? 'password' : 'text'} autoComplete="off" placeholder={f.placeholder}
            value={values[f.id] ?? ''} onChange={(e) => set({ ...values, [f.id]: e.target.value })} />
        </label>
      ))}
    </>
  );
}

function AddKey({ provider, hosts, onSaved }: { provider: string; hosts: string[] | null; onSaved: (name: string) => void }) {
  const [open, setOpen] = useState(false);
  const [host, setHost] = useState(hosts?.[0] ?? provider);
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  if (!open) return <Button size={28} onClick={() => setOpen(true)}>{hosts ? 'Choose where it runs' : 'Add key'}</Button>;
  const name = hosts ? host : provider;
  const url = /own/.test(name);
  return (
    <form className={css.addKey} onSubmit={(e) => {
      e.preventDefault();
      if (url ? !/^https?:\/\//.test(value.trim()) : value.trim().length < 8) {
        setError(url ? 'Enter the server\'s OpenAI-compatible URL, starting with https://.' : `Paste the whole ${name} key; it is longer than 8 characters.`);
        return;
      }
      onSaved(name);
    }}>
      {hosts && (
        <label className="field">
          <span className="field-label">Host</span>
          <select className="input" value={host} onChange={(e) => setHost(e.target.value)}>{hosts.map((h) => <option key={h}>{h}</option>)}</select>
        </label>
      )}
      <label className="field">
        <span className="field-label">{url ? 'Server URL' : `${name} key`}</span>
        <input id={id} className="input" type={url ? 'url' : 'password'} autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)}
          placeholder={url ? 'https://vllm.internal.example/v1' : undefined} aria-invalid={!!error} aria-describedby={`${id}-h`} />
        <span className="field-hint" id={`${id}-h`}>{error ?? 'Stored encrypted. Used only for testing calls, billed by your provider. Not kept in this build.'}</span>
      </label>
      <Button type="submit" size={32}>Save</Button>
      <Button variant="ghost" size={32} onClick={() => setOpen(false)}>Cancel</Button>
    </form>
  );
}

export function ModelsStep({ o, go }: StepProps) {
  const session = useSession();
  const sugg = useSuggestions(o.workloads_found.map((w) => w.workload_id));
  const data = useData(async (ds) => {
    const [models, workloads, contenders] = await Promise.all([ds.getModels(), ds.getWorkloads(), ds.getContenders()]);
    return { models, workloads, contenders };
  }, []);
  const [phase, setPhase] = useState<'how' | 'models'>('how');
  const [access, setAccess] = useState<Access | null>(null);
  const [gateway, setGateway] = useState(GATEWAYS[0]!);
  const [cloud, setCloud] = useState<CloudId>('aws');
  const [values, setValues] = useState<Record<string, string>>({});
  const [chosen, setChosen] = useState<Set<string> | null>(null);
  const [keys, setKeys] = useState<Set<string>>(new Set());          // providers with a key added here
  const [hosts, setHosts] = useState<Map<string, string>>(new Map()); // open-weight model id → host
  const [trialJudge, setTrialJudge] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const list = useMemo(() => sugg.data ?? [], [sugg.data]);
  const models = useMemo(() => data.data?.models ?? [], [data.data]);
  const byId = useMemo(() => new Map(models.map((m) => [m.id, m])), [models]);
  const picked = chosen ?? new Set(o.chosen_model_ids.length ? o.chosen_model_ids : list.filter((s) => s.preselected).map((s) => s.model_id));
  const india = /ap-south|india|mumbai/i.test(session.data?.deployment.region ?? '');
  const providerKeys = useMemo(() => new Set<string>([
    ...(session.data?.deployment.provider_keys ?? []).map((k) => k.provider),
    ...list.filter((s) => s.provider_key_present).map((s) => byId.get(s.model_id)?.provider ?? ''),
  ]), [session.data, list, byId]);

  /** How a model is reached, or null when it still needs a key or a host. */
  const reach = (id: string): string | null => {
    const m = byId.get(id);
    if (!m) return null;
    if (access === 'gateway') return 'Ready, uses your gateway';
    if (access === 'cloud' && CLOUDS.find((c) => c.id === cloud)!.reaches(m)) return 'cloud';
    if (m.open_weight) {
      if (hosts.has(id)) return `Ready, runs on ${hosts.get(id)}`;
      // An open-weight model listed on a host the person already has a key for (e.g. OpenRouter) runs there.
      return m.provider !== 'alibaba' && !FRONTIER.has(m.provider) && providerKeys.has(m.provider) ? `Ready, runs on ${PROVIDER[m.provider]}` : null;
    }
    return providerKeys.has(m.provider) || keys.has(m.provider) ? `Ready, uses your ${PROVIDER[m.provider]} key` : null;
  };
  const reachable = (m: Model) => reach(m.id) !== null;

  // Which AI judge (docs/13 §2.3): an independent family already reachable, else an open-weight one, else the opt-in trial judge.
  const strict = (data.data?.workloads ?? []).some((w) => w.critical && o.workloads_found.some((f) => f.workload_id === w.id));
  const compared = new Set<string>();
  for (const w of data.data?.workloads ?? []) {
    if (!o.workloads_found.some((f) => f.workload_id === w.id)) continue;
    const cur = data.data!.contenders.find((c) => c.id === w.baseline_contender_id);
    const m = cur && byId.get(cur.model_id);
    if (m) compared.add(familyOf(m));
  }
  for (const id of picked) { const m = byId.get(id); if (m) compared.add(familyOf(m)); }
  const independent = models.filter((m) => !compared.has(familyOf(m)) && reachable(m));
  const byStrength = (a: Model, b: Model) => b.output_price_per_m - a.output_price_per_m;
  const tier1 = independent.filter((m) => !m.open_weight && FRONTIER.has(m.provider)).sort(byStrength)[0];
  const tier2 = independent.filter((m) => m.open_weight).sort(byStrength)[0];
  const judge = tier1 ?? tier2 ?? null;

  const missing = list.filter((s) => picked.has(s.model_id) && reach(s.model_id) === null);
  const toggle = (id: string, on: boolean) => {
    const n = new Set(picked);
    if (on) n.add(id); else n.delete(id);
    setChosen(n);
    setError(null);
  };

  const fields = access === 'gateway' ? GATEWAY_FIELDS : access === 'cloud' ? CLOUDS.find((c) => c.id === cloud)!.fields : [];
  const checkAccess = (e: FormEvent) => {
    e.preventDefault();
    const empty = fields.find((f) => !(values[f.id] ?? '').trim());
    if (empty) { setError(`Enter the ${empty.label.toLowerCase()}.`); return; }
    setError(null);
    setPhase('models');
  };

  const next = async () => {
    if (!picked.size) { setError('Choose at least one model.'); return; }
    if (missing.length) {
      setError(`${listJoin(missing.map((s) => {
        const m = byId.get(s.model_id);
        return m?.open_weight ? `choose where ${s.model_id} runs` : `add ${article(PROVIDER[m?.provider ?? 'openai'])} ${PROVIDER[m?.provider ?? 'openai']} key for ${s.model_id}`;
      }))}, or clear ${missing.length === 1 ? 'it' : 'them'}.`.replace(/^./, (x) => x.toUpperCase()));
      return;
    }
    setBusy(true);
    try {
      await go('budget', { chosen_model_ids: list.filter((s) => picked.has(s.model_id)).map((s) => s.model_id) });
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  if (phase === 'how') {
    return (
      <>
        <h1 className={css.h1}>How do you call models today?</h1>
        <p className={css.lede}>ModelSure runs its tests the same way, so you do not need new provider accounts.</p>
        <form className={css.body} onSubmit={checkAccess} noValidate>
          <fieldset className={css.options}>
            <legend className="visually-hidden">How you call models</legend>
            {ACCESS.map((a) => (
              <label key={a.id} className={css.option} data-on={access === a.id || undefined}>
                <input type="radio" name="access" checked={access === a.id} onChange={() => { setAccess(a.id); setError(null); }} />
                <span className={css.optionTitle}>{a.title}</span>
                <span className={css.optionLine}>{a.line}</span>
              </label>
            ))}
          </fieldset>
          {(access === 'gateway' || access === 'cloud') && (
            <div className={`${css.form} ${css.accessFields}`}>
              <label className="field">
                <span className="field-label">{access === 'gateway' ? 'Gateway' : 'Cloud'}</span>
                {access === 'gateway' ? (
                  <select className="input" value={gateway} onChange={(e) => setGateway(e.target.value)}>{GATEWAYS.map((g) => <option key={g}>{g}</option>)}</select>
                ) : (
                  <select className="input" value={cloud} onChange={(e) => { setCloud(e.target.value as CloudId); setValues({}); }}>
                    {CLOUDS.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                )}
              </label>
              <Fields fields={fields} values={values} set={setValues} />
              <span className="field-hint">{access === 'gateway' ? 'ModelSure lists the models your gateway reaches.' : 'Read and invoke only. ModelSure lists the models enabled in that region.'} Stored encrypted; not kept in this build.</span>
            </div>
          )}
          {error && <p className={css.error} role="alert">{error}</p>}
          <div className={css.footer}>
            <Button variant="primary" size={40} type="submit" disabled={!access}>{access === 'direct' ? 'Choose models' : 'Check access'}</Button>
            {!access && <span className={css.footerNote}>Pick one. You can add more later in Settings.</span>}
          </div>
        </form>
      </>
    );
  }

  const via = access === 'gateway' ? `your ${gateway}` : access === 'cloud' ? `your ${CLOUDS.find((c) => c.id === cloud)!.name} account` : 'your provider keys';
  return (
    <>
      <h1 className={css.h1}>Choose models to compare with your current model</h1>
      <p className={css.lede}>
        Each one is tested on the same requests as your current model, through {via}.{' '}
        <button type="button" className={css.linkButton} onClick={() => setPhase('how')}>Change</button>
      </p>
      <div className={css.body}>
        {(sugg.status === 'loading' || data.status === 'loading') && <SkeletonRows rows={4} />}
        {sugg.status === 'error' && <ErrorLine>{sugg.error?.message}</ErrorLine>}
        {data.status === 'error' && <ErrorLine>{data.error?.message}</ErrorLine>}
        {sugg.status === 'success' && !list.length && <EmptyState>No suggestions for these workloads yet. Add models later in Compare.</EmptyState>}
        {data.status === 'success' && GROUPS.map((g) => {
          const items = list.filter((s) => s.group === g.id);
          if (!items.length) return null;
          return (
            <fieldset key={g.id} className={css.group}>
              <legend className={css.groupTitle}>{g.title}</legend>
              {items.map((s) => {
                const m = byId.get(s.model_id);
                const r = reach(s.model_id);
                const p = m ? PROVIDER[m.provider] : 'provider';
                return (
                  <div key={s.model_id} className={css.choice}>
                    <input type="checkbox" id={`m-${s.model_id}`} checked={picked.has(s.model_id)} onChange={(e) => toggle(s.model_id, e.target.checked)}
                      aria-describedby={`m-${s.model_id}-r`} />
                    <label htmlFor={`m-${s.model_id}`} className={css.choiceName}>{s.model_id}</label>
                    <span className={css.choiceReason} id={`m-${s.model_id}-r`}>{s.reason}</span>
                    {r === 'cloud' ? <span className={css.ready}>Ready, uses your <Term id="cloud_commitment" /></span>
                      : r ? <span className={css.ready}>{r}</span>
                        : (
                          <span className={css.choiceKey}>
                            {m?.open_weight ? 'Runs on a host you choose.' : `Key needed: add ${article(p)} ${p} key.`}
                            <AddKey provider={p} hosts={m?.open_weight ? (india ? HOSTS_INDIA : HOSTS_US_EU) : null}
                              onSaved={(name) => (m?.open_weight ? setHosts((h) => new Map(h).set(s.model_id, name)) : setKeys((k) => new Set(k).add(m!.provider)))} />
                          </span>
                        )}
                  </div>
                );
              })}
            </fieldset>
          );
        })}
        {data.status === 'success' && sugg.status === 'success' && (
          <div className={css.judge}>
            <p className={css.groupTitle}><Term id="ai_judge" /></p>
            {judge ? (
              <p className={css.judgeLine}>
                <span className="mono">{judge.id}</span>, through {via}. {judge.open_weight
                  ? 'An open-weight model from a family you are not comparing, so it does not favour either side.'
                  : 'A third provider, so it does not favour either side.'}
              </p>
            ) : (
              <>
                <p className={css.judgeLine}>None of the models you reach is from a third family. The first test still runs; add one later in Settings to get answers checked by an AI judge.</p>
                <label className="check">
                  <input type="checkbox" checked={trialJudge && !strict} disabled={strict} onChange={(e) => setTrialJudge(e.target.checked)} />
                  <span>Use ModelSure's zero-retention judge for this trial</span>
                </label>
                <p className="note">{strict ? 'Not available on strict workloads: their requests stay on your own endpoints.' : 'Off unless you turn it on. Paid from the $5 trial credit; nothing it sees is kept.'}</p>
              </>
            )}
          </div>
        )}
      </div>
      {error && <p className={css.error} role="alert">{error}</p>}
      <div className={css.footer}>
        <Button variant="primary" size={40} onClick={next} disabled={busy || sugg.status !== 'success'}>Continue</Button>
        <span className={css.footerNote}>{picked.size ? `${picked.size} chosen` : 'Choose at least one model.'}</span>
      </div>
    </>
  );
}
