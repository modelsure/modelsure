import { useEffect, useId, useMemo, useState } from 'react';
import type { CloudCommit, EvalBudget, Workload } from '@fixtures/types';
import { useDataSource } from '../../data/context';
import { useBudget } from '../../data/hooks';
import { BudgetLine } from '../../components/BudgetLine';
import { Term } from '../../components/Term';
import { Button } from '../../components/Button';
import { EmptyState, ErrorLine } from '../../components/EmptyState';
import { SkeletonRows } from '../../components/SkeletonRows';
import { allocate, parseUsd } from '../../lib/budget';
import { fmtDollars, fmtMonth } from '../../lib/format';

const AMOUNT_FIX = 'Enter a monthly amount in dollars, for example 600.';

/** Settings · Testing budget (docs/12 §2.1): cap what testing calls spend. Numbers and text only; no gauge. */
export function BudgetSection({ workloads, editable, onSaved }: { workloads: Workload[]; editable: boolean; onSaved?: (b: EvalBudget) => void }) {
  const res = useBudget();
  return (
    <section className="section settings-sec" id="budget" aria-labelledby="bg-title">
      <h2 className="section-title" id="bg-title">Testing budget</h2>
      {res.status === 'error' ? <ErrorLine>{res.error?.message}</ErrorLine>
        : !res.data ? <SkeletonRows rows={4} rowH={32} label="Loading the testing budget" />
          : <BudgetForm key={res.data.month + String(res.data.monthly_usd)} budget={res.data} workloads={workloads} editable={editable}
              onSaved={(b) => { onSaved?.(b); res.reload(); }} />}
      <CloudTerms editable={editable} />
    </section>
  );
}

interface Row { id: string; share: number; pinned: boolean; amount: string }

function BudgetForm({ budget, workloads, editable, onSaved }: { budget: EvalBudget; workloads: Workload[]; editable: boolean; onSaved: (b: EvalBudget) => void }) {
  const ds = useDataSource();
  const amountId = useId();
  const hintId = useId();
  const [monthly, setMonthly] = useState(budget.monthly_usd === null ? '' : String(budget.monthly_usd));
  const [allocation, setAllocation] = useState(budget.allocation);
  const [earlyStop, setEarlyStop] = useState(budget.early_stop);
  const byW = useMemo(() => new Map(budget.workloads.map((w) => [w.workload_id, w])), [budget]);
  const [rows, setRows] = useState<Row[]>(() => workloads.map((w) => ({
    id: w.id, share: w.share_of_spend_pct, pinned: byW.get(w.id)?.pinned ?? false, amount: String(byW.get(w.id)?.allocated_usd ?? 0),
  })));
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => { setSaved(false); }, [monthly, allocation, earlyStop, rows]);

  const parsed = parseUsd(monthly);
  const invalid = Number.isNaN(parsed);
  const manual = allocation === 'manual';
  const pins = new Map(rows.filter((r) => r.pinned || manual).map((r) => [r.id, parseUsd(r.amount) ?? 0]));
  const preview = allocate(invalid ? null : parsed, workloads, pins);
  const month = fmtMonth(budget.month);

  const save = async () => {
    setTouched(true);
    if (invalid || [...pins.values()].some(Number.isNaN)) return;
    setSaving(true);
    setError(null);
    try {
      const b = await ds.saveBudget({
        monthly_usd: parsed, allocation, early_stop: earlyStop,
        workloads: rows.map((r) => ({ workload_id: r.id, allocated_usd: preview.get(r.id) ?? 0, spent_usd: byW.get(r.id)?.spent_usd ?? 0, pinned: r.pinned })),
      });
      setSaved(true);
      onSaved(b);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const setRow = (id: string, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  return (
    <>
      <BudgetLine budget={budget} link={false} />
      {budget.monthly_usd === null && <EmptyState>No monthly budget. Runs over {fmtDollars(budget.max_run_usd)} ask first.</EmptyState>}
      {!editable && <p className="settings-lede">An admin changes the budget. You can read it here.</p>}

      <div className="budget-fields">
        <div className="field">
          <label className="field-label" htmlFor={amountId}>Monthly budget (USD)</label>
          <input id={amountId} className="input num budget-amount" inputMode="decimal" autoComplete="off" value={monthly} disabled={!editable}
            onChange={(e) => setMonthly(e.target.value)} onBlur={() => setTouched(true)}
            aria-invalid={touched && invalid ? 'true' : undefined} aria-describedby={hintId} placeholder="none" />
          <span className="field-hint" id={hintId}>{touched && invalid ? AMOUNT_FIX : `Model calls for runs ${month ? `in ${month}` : 'this month'}, Watch and scheduled runs included. Empty: no monthly budget.`}</span>
        </div>
        <fieldset className="field budget-alloc" disabled={!editable}>
          <legend className="field-label">Allocation</legend>
          <label className="check"><input type="radio" name="alloc" checked={!manual} onChange={() => setAllocation('share_of_spend')} /> By share of spend</label>
          <label className="check"><input type="radio" name="alloc" checked={manual} onChange={() => setAllocation('manual')} /> Manual</label>
        </fieldset>
      </div>

      <div className="tbl-wrap">
        <table className="tbl budget-tbl">
          <caption className="visually-hidden">Budget per workload{month ? ` for ${month}` : ''}</caption>
          <thead>
            <tr>
              <th scope="col">Workload</th><th scope="col" className="num">Share of spend</th><th scope="col" className="num">Allocated</th>
              <th scope="col" className="num">Spent this month</th><th scope="col">Pinned</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const edit = editable && (manual || r.pinned);
              const bad = touched && Number.isNaN(parseUsd(r.amount));
              return (
                <tr key={r.id}>
                  <td className="mono">{r.id}</td>
                  <td className="num">{r.share}%</td>
                  <td className="num">
                    {edit ? (
                      <input className="input num budget-pin" inputMode="decimal" aria-label={`Allocated to ${r.id}, USD`} value={r.amount}
                        aria-invalid={bad ? 'true' : undefined} onChange={(e) => setRow(r.id, { amount: e.target.value })} />
                    ) : (invalid || parsed === null) && !r.pinned ? <span className="subtle">none</span> : fmtDollars(preview.get(r.id) ?? 0)}
                  </td>
                  <td className="num">{fmtDollars(byW.get(r.id)?.spent_usd ?? 0)}</td>
                  <td>
                    <label className="check">
                      <input type="checkbox" aria-label={`Pin ${r.id}`} checked={r.pinned} disabled={!editable || manual}
                        onChange={(e) => setRow(r.id, { pinned: e.target.checked, amount: String(preview.get(r.id) ?? 0) })} />
                    </label>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <p className="settings-lede">When the budget is used up, Watch and scheduled test runs wait for budget until next month or until you raise it. Manual runs ask first.</p>
      <label className="check settings-check">
        <input type="checkbox" checked={earlyStop} disabled={!editable} onChange={(e) => setEarlyStop(e.target.checked)} />
        <span>Stop a test run early when its answer can no longer change</span>
      </label>
      <p className="settings-lede">Saved by early stopping this month: <span className="num" style={{ color: 'var(--fg)' }}>{fmtDollars(budget.saved_by_early_stop_usd)}</span>. A run over <span className="num">{fmtDollars(budget.max_run_usd)}</span> asks first (<code>budget.max_run_usd</code>).</p>

      {editable && (
        <div className="settings-actions">
          <Button variant="primary" onClick={save} disabled={saving}>{saving ? 'Saving' : 'Save'}</Button>
          <span className="note" role="status">{saved ? `Saved. ${parsed === null ? 'No monthly budget.' : `${fmtDollars(parsed)} for ${month}.`}` : ''}</span>
        </div>
      )}
      {touched && invalid && <ErrorLine>{AMOUNT_FIX}</ErrorLine>}
      {error && <ErrorLine>{error}</ErrorLine>}
    </>
  );
}

const COMMITS: { id: CloudCommit; label: string }[] = [
  { id: 'aws_edp', label: 'AWS (EDP)' },
  { id: 'azure_macc', label: 'Azure (MACC)' },
  { id: 'gcp_cud', label: 'Google Cloud (CUD)' },
  { id: 'none', label: 'None' },
];
const DISCOUNT_PROVIDERS = ['OpenAI', 'Anthropic', 'Google', 'AWS Bedrock', 'Google Vertex AI', 'Azure AI Foundry', 'OpenRouter', 'Fireworks', 'Together'];

/**
 * docs/13 §4.4: which cloud contracts model spend counts toward, and discounts negotiated per provider. Monthly
 * cost if you move uses them (`cost.cloud_commits`, `cost.provider_discounts_pct`). Not saved in this build.
 */
function CloudTerms({ editable }: { editable: boolean }) {
  const [commits, setCommits] = useState<Set<CloudCommit>>(new Set(['none']));
  const [rows, setRows] = useState<{ provider: string; pct: string }[]>([]);
  const toggle = (id: CloudCommit, on: boolean) => {
    const n = new Set(commits);
    if (id === 'none') { setCommits(new Set(on ? ['none'] : [])); return; }
    n.delete('none');
    if (on) n.add(id); else n.delete(id);
    setCommits(n.size ? n : new Set(['none']));
  };
  const free = DISCOUNT_PROVIDERS.filter((p) => !rows.some((r) => r.provider === p));
  return (
    <div style={{ display: 'grid', gap: 'var(--space-3)', marginTop: 'var(--space-4)' }}>
      <fieldset className="field" disabled={!editable} style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="field-label"><Term id="cloud_commitment">Cloud commitments</Term></legend>
        <span style={{ display: 'flex', gap: 'var(--space-5)', flexWrap: 'wrap', marginTop: 'var(--space-1)' }}>
          {COMMITS.map((c) => (
            <label key={c.id} className="check settings-check">
              <input type="checkbox" checked={commits.has(c.id)} onChange={(e) => toggle(c.id, e.target.checked)} /> {c.label}
            </label>
          ))}
        </span>
        <span className="field-hint">Cost plans can stay inside the contracts you already pay toward. <code>cost.cloud_commits</code></span>
      </fieldset>
      <div className="field">
        <span className="field-label">Negotiated discounts</span>
        {rows.map((r, i) => {
          const n = Number(r.pct);
          const bad = r.pct.trim() !== '' && (!Number.isFinite(n) || n < 0 || n >= 100);
          return (
            <span key={r.provider} style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
              <span style={{ width: 160, fontSize: 'var(--text-sm)' }}>{r.provider}</span>
              <input className="input num" inputMode="decimal" style={{ width: 72 }} aria-label={`Discount with ${r.provider}, percent`} value={r.pct} disabled={!editable}
                aria-invalid={bad ? 'true' : undefined} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, pct: e.target.value } : x)))} />
              <span className="subtle">% off list price</span>
              {editable && <Button size={28} variant="ghost" onClick={() => setRows(rows.filter((_, j) => j !== i))}>Remove</Button>}
            </span>
          );
        })}
        {editable && free.length > 0 && (
          <span>
            <select className="input" aria-label="Add a discount for" value="" style={{ width: 200, height: 28 }}
              onChange={(e) => e.target.value && setRows([...rows, { provider: e.target.value, pct: '' }])}>
              <option value="">Add a discount…</option>
              {free.map((p) => <option key={p}>{p}</option>)}
            </select>
          </span>
        )}
        <span className="field-hint">{rows.length ? 'Monthly cost if you move uses these prices.' : 'None: list prices are used.'} Not saved in this build. <code>cost.provider_discounts_pct</code></span>
      </div>
    </div>
  );
}
