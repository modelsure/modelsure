// Step 5: the limits ModelSure works within (docs/13 §2.4, §9 row 5): a monthly testing budget, and what is kept
// in full: a daily capture cap per workload and a maximum share of traffic, whichever keeps fewer.
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useDataSource } from '../../data/context';
import { useData } from '../../data/useData';
import { Button } from '../../components/Button';
import { Term } from '../../components/Term';
import { fmtCount, fmtDollars } from '../../lib/format';
import { DEFAULT_DAILY_CAP, DEFAULT_MAX_SHARE, keepSentence, keptPerDay } from '../sources/captureModel';
import { errorText, type StepProps } from './types';
import css from './onboarding.module.css';

const parse = (s: string) => Number(s.replace(/[$,%\s]/g, ''));
/** Whole dollars, or cents under $10 so a $0.97 run does not read as "$1 (between $1 and $1)". */
const money = (usd: number) => (usd < 10 ? `$${usd.toFixed(2)}` : fmtDollars(usd));
/** docs/13 §9 row 5: the default monthly budget is the larger of $100 and four first runs. */
const defaultBudget = (firstRunUsd: number) => Math.max(100, Math.ceil(firstRunUsd * 4));

export function BudgetStep({ o, go, reload }: StepProps) {
  const ds = useDataSource();
  const workloads = useData((d) => d.getWorkloads(), []);
  const e = o.first_run.estimate;
  // A real server builds the first benchmarks in the background; the estimate is 0 until they are ready.
  const estimating = ds.kind === 'http' && e.usd === 0;
  const [usd, setUsd] = useState(String(defaultBudget(e.usd)));
  const [usdTouched, setUsdTouched] = useState(false);
  useEffect(() => {
    if (!estimating) return;
    const t = setInterval(reload, 3000);
    return () => clearInterval(t);
  }, [estimating, reload]);
  useEffect(() => {
    if (!usdTouched) setUsd(String(defaultBudget(e.usd)));
  }, [e.usd, usdTouched]);
  const [cap, setCap] = useState(String(DEFAULT_DAILY_CAP));
  const [share, setShare] = useState(String(DEFAULT_MAX_SHARE * 100));
  const [error, setError] = useState<{ field: 'usd' | 'cap' | 'share' | 'form'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const ids = { usd: useId(), cap: useId(), share: useId() };

  const perDay = (workloads.data ?? []).filter((w) => o.workloads_found.some((f) => f.workload_id === w.id)).map((w) => w.monthly_volume / 30);
  const c = parse(cap);
  const r = parse(share);
  const capOk = Number.isInteger(c) && c > 0;
  const shareOk = Number.isFinite(r) && r > 0 && r <= 100;
  const traffic = perDay.reduce((a, b) => a + b, 0);
  const kept = capOk && shareOk && traffic > 0 ? perDay.reduce((n, d) => n + keptPerDay(d, r / 100, c), 0) : null;

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    const m = parse(usd);
    if (!usd.trim() || !Number.isFinite(m) || m <= 0) { setError({ field: 'usd', text: 'Enter a monthly amount in dollars, for example 100.' }); return; }
    if (!capOk) { setError({ field: 'cap', text: 'Enter a whole number of requests, for example 200.' }); return; }
    if (!shareOk) { setError({ field: 'share', text: 'Enter a share between 1 and 100%, for example 5.' }); return; }
    setBusy(true);
    setError(null);
    try {
      await go('results', { monthlyUsd: m, sampleRate: r / 100 });
    } catch (err) {
      setError({ field: 'form', text: errorText(err) });
      setBusy(false);
    }
  };

  const hint = (f: 'usd' | 'cap' | 'share', text: string, id: string) => (
    <span className="field-hint" id={id} role={error?.field === f ? 'alert' : undefined}>{error?.field === f ? error.text : text}</span>
  );

  return (
    <>
      <h1 className={css.h1}>Set your testing budget and sampling</h1>
      <p className={css.lede}>Testing calls run on your provider keys and are billed by your provider. ModelSure never spends past this maximum.</p>
      <form className={css.body} onSubmit={submit} noValidate>
        <div className={css.form}>
          <label className="field">
            <span className="field-label">Monthly maximum for testing</span>
            <span className={css.inputUnit}>
              <span className={css.unit}>$</span>
              <input className="input" inputMode="decimal" value={usd} onChange={(ev) => { setUsd(ev.target.value); setUsdTouched(true); }}
                aria-invalid={error?.field === 'usd'} aria-describedby={ids.usd} />
              <span className={css.unit}>a month</span>
            </span>
            {hint('usd', 'Runs that would go past it wait until next month or until you raise it.', ids.usd)}
          </label>
        </div>

        <h2 className={css.subhead}>What is kept in full for testing</h2>
        <div className={css.pair}>
          <label className="field">
            <span className="field-label"><Term id="daily_capture_cap">Daily capture cap</Term></span>
            <span className={css.inputUnit}>
              <input className="input" inputMode="numeric" value={cap} onChange={(ev) => setCap(ev.target.value)}
                aria-invalid={error?.field === 'cap'} aria-describedby={ids.cap} />
              <span className={css.unit}>requests per workload a day</span>
            </span>
            {hint('cap', 'However busy the day.', ids.cap)}
          </label>
          <label className="field">
            <span className="field-label">Maximum share</span>
            <span className={css.inputUnit}>
              <span className={css.unit}>at most</span>
              <input className="input" inputMode="decimal" value={share} onChange={(ev) => setShare(ev.target.value)}
                aria-invalid={error?.field === 'share'} aria-describedby={ids.share} />
              <span className={css.unit}>% of traffic</span>
            </span>
            {hint('share', 'On quiet workloads.', ids.share)}
          </label>
        </div>
        <p className={css.keep} aria-live="polite">
          {kept !== null ? keepSentence(traffic, kept) : 'The rest are counted, not stored.'}
        </p>
        <p className={css.fixed}>With <code>modelsure.init()</code> or the Collector, requests that are not kept are trimmed to counts and timings before they leave your side.</p>

        <p className={css.estimate} aria-live="polite">
          {estimating
            ? <span className={css.wait}>Building the first benchmarks to estimate the first run</span>
            : <>First run: <strong>about {money(e.usd)}</strong> (between {money(e.usd_low)} and {money(e.usd_high)}), about {e.minutes === 1 ? '1 minute' : `${fmtCount(e.minutes)} minutes`}.</>}
        </p>
        {error?.field === 'form' && <p className={css.error} role="alert">{error.text}</p>}
        <div className={css.footer}>
          <Button variant="primary" size={40} type="submit" disabled={busy}>Start testing</Button>
        </div>
      </form>
    </>
  );
}
