// Step 1 (Cloud): name the organisation and pick where its data lives (docs/13 §1.4). Prefilled from the email
// domain; the person is its admin. The region is not part of the data contract's createOrg yet; it is kept on this screen.
import { useId, useState, type FormEvent } from 'react';
import { useDataSource } from '../../data/context';
import { orgNameFromEmail } from '../../data/onboarding';
import { Button } from '../../components/Button';
import { errorText, type StepProps } from './types';
import css from './onboarding.module.css';

export function OrgStep({ o, go }: StepProps) {
  const ds = useDataSource();
  const [name, setName] = useState(o.org_name || orgNameFromEmail(o.email));
  const [region, setRegion] = useState<'us' | 'eu'>('us');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const hint = useId();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await ds.createOrg({ name });
      await go('connect', { org_name: name });
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <>
      <h1 className={css.h1}>Name your organisation</h1>
      <p className={css.lede}>Your team's workloads, benchmarks and decisions live in it. You can invite members later.</p>
      <form className={`${css.form} ${css.body}`} onSubmit={submit} noValidate>
        <label className="field">
          <span className="field-label">Organisation name</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} autoComplete="organization"
            aria-invalid={!!error} aria-describedby={hint} />
          <span className="field-hint" id={hint} role={error ? 'alert' : undefined}>{error ?? 'Your team or company, as your colleagues know it.'}</span>
        </label>
        <fieldset className={css.region}>
          <legend className="field-label">Where your data lives</legend>
          <label className="check"><input type="radio" name="region" checked={region === 'us'} onChange={() => setRegion('us')} /> United States <span className="mono subtle">us-east-1</span></label>
          <label className="check"><input type="radio" name="region" checked={region === 'eu'} onChange={() => setRegion('eu')} /> European Union, Frankfurt <span className="mono subtle">eu-central-1</span></label>
          <span className="field-hint">Fixed once the organisation is created. Teams in India self-host ModelSure in their own account today.</span>
        </fieldset>
        <ul className={css.facts}>
          <li>You are its admin.</li>
        </ul>
        <div><Button variant="primary" size={40} type="submit" disabled={busy}>Create organisation</Button></div>
      </form>
    </>
  );
}
